import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

import agent_notice
import agent_notice_setup_server as setup_module
from agent_notice import (
    _pid_alive,
    _pid_alive_windows,
    _quick_setup_state,
    claim_auto_setup,
    confirm_auto_setup,
    detect_local_setup_support,
    handle_command,
    register,
    release_auto_setup,
)
from agent_notice_migration import migration_summary, run_migration
from agent_notice_protocol import (
    SUPPORTED_API_VERSION,
    check_auth,
    parse_health,
    probe_health,
    send_test_notification,
)
from agent_notice_setup_server import (
    CAPABILITY_HEADER,
    CSRF_HEADER,
    PAIRING_STATES,
    SETUP_API_PATHS,
    SETUP_PROTOCOL_VERSION,
    SetupServer,
    SetupState,
    create_provision_intent,
    complete_provision,
    pair_device,
    is_private_ipv4,
)
from agent_notice_store import (
    MIGRATION_VERSION,
    PENDING_VERSION,
    REGISTRY_VERSION,
    TOKEN_ACTIONS,
    build_pending_record,
    clear_device_issue,
    commit_pending,
    describe_shared_config,
    file_lock,
    generate_token,
    handle_push_result,
    list_pending,
    load_active_device_config,
    inspect_env_override,
    normalize_device_id,
    read_device_issue,
    record_device_issue,
    read_registry,
    remove_pending,
    resolve_shared_paths,
    validate_token,
    write_pending,
    write_registry,
)

DEVICE_ID = "98:c3:77:f6:dd:a8"
DEVICE_ID_2 = "aa:bb:cc:dd:ee:01"
REPO_ROOT = Path(__file__).resolve().parents[2]


def temp_root():
    base = Path(os.environ.get("AGENT_NOTICE_TEST_TMP") or tempfile.gettempdir())
    path = base / f"agent-notice-shared-{uuid.uuid4().hex[:8]}"
    path.mkdir(parents=True, exist_ok=True)
    return path


def clean(path: Path):
    import shutil
    shutil.rmtree(path, ignore_errors=True)


def isolated_env(root: Path):
    return {
        **os.environ,
        "AGENT_NOTICE_CONFIG": str(root / ".ai-passport.json"),
        "AGENT_NOTICE_STATE_DIR": str(root / ".ai-passport"),
        "KIMI_CODE_HOME": str(root / "kimi"),
        "CLAUDE_CONFIG_DIR": str(root / "claude"),
        "CLAUDE_PLUGIN_DATA": str(root / "claude-data"),
        "CODEX_HOME": str(root / "codex"),
        "OPENCLAW_HOME": str(root / "openclaw"),
        "HERMES_HOME": str(root / "hermes"),
        "AGENT_NOTICE_HOME": str(root / "legacy-home"),
    }


class FakeDeviceHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        return

    def _send(self, status, payload=None):
        body = b"" if payload is None else json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        server = self.server
        server.calls.append({"method": "GET", "path": self.path, "token": self.headers.get("X-Passport-Token", "")})
        if self.path == "/api/v1/health":
            self._send(200, {
                "device": "AI Passport",
                "firmware": "0.4.6",
                "apiVersion": 2,
                "deviceId": server.device_id,
                "tokenRequired": not server.open_device,
                "tokenState": "none" if server.open_device else "set",
            })
        elif self.path == "/api/v1/auth":
            token = self.headers.get("X-Passport-Token", "")
            if server.open_device or token == server.expected_token:
                self._send(200, {})
            else:
                self._send(401, {})
        else:
            self._send(404, {})

    def do_POST(self):
        server = self.server
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        server.calls.append({"method": "POST", "path": self.path, "token": self.headers.get("X-Passport-Token", ""), "body": body})
        if self.path == "/api/v1/notify":
            self._send(server.notify_status, {})
        else:
            self._send(404, {})


class FakeDevice:
    def __init__(self, expected_token="device-token", device_id=DEVICE_ID, open_device=False, notify_status=202):
        self.expected_token = expected_token
        self.device_id = device_id
        self.open_device = open_device
        self.notify_status = notify_status
        self.calls = []
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), FakeDeviceHandler)
        self.server.expected_token = expected_token
        self.server.device_id = device_id
        self.server.open_device = open_device
        self.server.notify_status = notify_status
        self.server.calls = self.calls
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()

    def set_expected(self, token):
        self.expected_token = token
        self.server.expected_token = token


class ContractParityTest(unittest.TestCase):
    def test_python_contract_matches_shared_fixture(self):
        contract = json.loads((REPO_ROOT / "packages" / "conformance" / "setup-contract.json").read_text(encoding="utf-8"))
        self.assertEqual(SETUP_PROTOCOL_VERSION, contract["protocolVersion"])
        self.assertEqual(SUPPORTED_API_VERSION, contract["deviceApiVersion"])
        self.assertEqual(REGISTRY_VERSION, contract["registryVersion"])
        self.assertEqual(PENDING_VERSION, contract["pendingVersion"])
        self.assertEqual(MIGRATION_VERSION, contract["migrationVersion"])
        self.assertEqual(SETUP_API_PATHS, contract["apiPaths"])
        self.assertEqual(set(PAIRING_STATES), set(contract["pairingStates"]))
        self.assertEqual(list(TOKEN_ACTIONS), contract["tokenActions"])
        self.assertEqual(CAPABILITY_HEADER, contract["headers"]["capability"])
        self.assertEqual(CSRF_HEADER, contract["headers"]["csrf"])
        self.assertEqual(contract["capabilityFragmentParam"], "cap")


class StoreTest(unittest.TestCase):
    def test_device_id_and_token_validation(self):
        self.assertEqual(normalize_device_id("AA-BB-CC-DD-EE-01"), DEVICE_ID_2)
        self.assertEqual(normalize_device_id("aabbccddee01"), DEVICE_ID_2)
        self.assertEqual(normalize_device_id("00:00:00:00:00:00"), "")
        self.assertEqual(normalize_device_id("nope"), "")
        self.assertTrue(validate_token("")[0])
        self.assertTrue(validate_token("a" * 79)[0])
        self.assertFalse(validate_token("a" * 80)[0])
        self.assertTrue(validate_token("!" * 79)[0])
        self.assertTrue(validate_token("~" * 79)[0])
        self.assertFalse(validate_token("has space")[0])
        self.assertFalse(validate_token("has\ttab")[0])
        self.assertFalse(validate_token("del\x7f")[0])
        self.assertFalse(validate_token("令牌")[0])
        self.assertEqual(len(generate_token()), 43)

    def test_registry_roundtrip_and_env_binding(self):
        root = temp_root()
        try:
            env = isolated_env(root)
            paths = resolve_shared_paths(env)
            write_registry({
                "version": 1,
                "activeDeviceId": DEVICE_ID,
                "devices": {DEVICE_ID: {"deviceUrl": "http://10.0.0.5:8080", "token": "file-token"}},
            }, paths)
            result = read_registry(paths)
            self.assertEqual(result["status"], "ok")
            self.assertEqual(result["config"]["devices"][DEVICE_ID]["token"], "file-token")
            if os.name != "nt":
                self.assertEqual(os.stat(paths["config_file"]).st_mode & 0o777, 0o600)
            loaded = load_active_device_config(env, paths)
            self.assertEqual(loaded["token"], "file-token")
            url_only = {**env, "AGENT_NOTICE_DEVICE_URL": "http://10.0.0.9:8080"}
            self.assertIsNone(load_active_device_config(url_only, paths))
            token_only = {**env, "AGENT_NOTICE_TOKEN": "stray"}
            self.assertIsNone(load_active_device_config(token_only, paths))
            self.assertEqual(inspect_env_override({
                "AGENT_NOTICE_DEVICE_URL": "http://10.0.0.9:8080",
                "AGENT_NOTICE_TOKEN": "",
            })["mode"], "complete")
            self.assertEqual(inspect_env_override({"AGENT_NOTICE_DEVICE_URL": "http://10.0.0.9:8080"})["kind"], "url-only")
            self.assertEqual(inspect_env_override({"AGENT_NOTICE_TOKEN": "stray"})["kind"], "token-only")
            self.assertEqual(inspect_env_override({"AGENT_NOTICE_TOKEN": ""})["mode"], "none")
            summary = describe_shared_config(paths)
            self.assertTrue(summary["devices"][0]["hasToken"])
            self.assertNotIn("file-token", json.dumps(summary))
            override_summary = describe_shared_config(paths, {
                **env,
                "AGENT_NOTICE_DEVICE_URL": "http://10.0.0.9:8080",
                "AGENT_NOTICE_TOKEN": "env-secret-token",
            })
            self.assertEqual(override_summary["active"]["source"], "env")
            self.assertEqual(override_summary["override"]["mode"], "complete")
            self.assertNotIn("env-secret-token", json.dumps(override_summary))
        finally:
            clean(root)

    def test_pending_is_device_serialized_and_committed(self):
        root = temp_root()
        try:
            env = isolated_env(root)
            paths = resolve_shared_paths(env)
            record = build_pending_record(DEVICE_ID, "provision", token_action="generate", token="new-token",
                                          device_url="http://10.0.0.5:8080")
            with file_lock(paths["lock_file"]):
                write_pending(record, paths)
            with self.assertRaises(RuntimeError):
                with file_lock(paths["lock_file"]):
                    write_pending(build_pending_record(DEVICE_ID, "provision", token_action="generate", token="other"), paths)
            entries, errors = list_pending(paths)
            self.assertEqual(len(entries), 1)
            self.assertEqual(errors, [])

            def mutator(draft, pending):
                draft["devices"][DEVICE_ID] = {"deviceUrl": "http://10.0.0.5:8080", "token": "new-token"}
                draft["activeDeviceId"] = DEVICE_ID

            committed, _pending = commit_pending(record["txId"], mutator, paths)
            self.assertEqual(committed["devices"][DEVICE_ID]["token"], "new-token")
            self.assertEqual(list_pending(paths)[0], [])
            self.assertEqual(read_registry(paths)["config"]["activeDeviceId"], DEVICE_ID)
        finally:
            clean(root)

    def test_lock_release_never_deletes_another_owners_lock(self):
        root = temp_root()
        try:
            env = isolated_env(root)
            paths = resolve_shared_paths(env)
            other = {
                "version": 1, "pid": 123, "hostname": "other", "owner": "other",
                "nonce": "other-nonce",
                "acquiredAt": "2026-12-15T00:00:00.000Z",
                "expiresAt": 9_999_999_999_999,
            }
            with file_lock(paths["lock_file"]):
                paths["lock_file"].write_text(json.dumps(other), encoding="utf-8")
            self.assertEqual(json.loads(paths["lock_file"].read_text(encoding="utf-8"))["nonce"], "other-nonce")
            paths["lock_file"].unlink()
            Path(str(paths["lock_file"]) + ".reclaim").unlink(missing_ok=True)
        finally:
            clean(root)

    def test_401_issue_is_rate_limited_token_free_and_cleared_on_success(self):
        root = temp_root()
        try:
            env = isolated_env(root)
            paths = resolve_shared_paths(env)
            first = record_device_issue(
                "token-invalid", device_id=DEVICE_ID, device_url="http://10.0.0.5:8080",
                status=401, host="hermes", paths=paths, now_ms=1_000_000,
            )
            self.assertTrue(first["recorded"])
            self.assertEqual(read_device_issue(paths)["kind"], "token-invalid")
            self.assertNotIn("saved-token", json.dumps(read_device_issue(paths)))
            repeated = record_device_issue(
                "token-invalid", device_id=DEVICE_ID, device_url="http://10.0.0.5:8080",
                status=401, host="hermes", paths=paths, now_ms=1_000_100,
            )
            self.assertFalse(repeated["recorded"])
            handled = handle_push_result(
                {"deviceId": DEVICE_ID, "deviceUrl": "http://10.0.0.5:8080"},
                {"ok": False, "status": 401},
                host="hermes", paths=paths, now_ms=3_000_000, min_interval_ms=1_000,
            )
            self.assertTrue(handled["recorded"])
            cleared = handle_push_result(
                {"deviceId": DEVICE_ID, "deviceUrl": "http://10.0.0.5:8080"},
                {"ok": True, "status": 202},
                host="hermes", paths=paths,
            )
            self.assertTrue(cleared["cleared"])
            self.assertIsNone(read_device_issue(paths))
            self.assertFalse(clear_device_issue(DEVICE_ID, paths, env))
        finally:
            clean(root)


class ProtocolTest(unittest.TestCase):
    def test_health_capability_fields(self):
        self.assertFalse(parse_health({"device": "AI Passport"})["ok"])
        parsed = parse_health({
            "device": "AI Passport", "apiVersion": 2, "deviceId": DEVICE_ID,
            "tokenRequired": True, "tokenState": "set", "firmware": "0.4.6",
        })
        self.assertTrue(parsed["ok"])
        self.assertEqual(parsed["deviceId"], DEVICE_ID)
        self.assertFalse(parse_health({"device": "router", "apiVersion": 2})["ok"])

    def test_auth_and_notify_classification(self):
        device = FakeDevice(expected_token="good")
        try:
            self.assertEqual(check_auth(device.url, "good")["kind"], "ok")
            self.assertEqual(check_auth(device.url, "bad")["kind"], "unauthorized")
            self.assertEqual(send_test_notification(device.url, "good")["accepted"], True)
            self.assertEqual(send_test_notification(device.url, "good")["kind"], "queued")
            device.server.notify_status = 503
            self.assertEqual(send_test_notification(device.url, "good")["kind"], "queue-full")
        finally:
            device.close()

    def test_pairing_is_read_only_for_device_token(self):
        root = temp_root()
        device = FakeDevice(expected_token="device-token")
        try:
            paths = resolve_shared_paths(isolated_env(root))
            failed = pair_device(DEVICE_ID, device.url, token="wrong", paths=paths)
            self.assertFalse(failed["ok"])
            self.assertEqual(failed["state"], "token-invalid")
            self.assertEqual(read_registry(paths)["status"], "missing")
            result = pair_device(DEVICE_ID, device.url, token="device-token", paths=paths)
            self.assertTrue(result["ok"])
            self.assertTrue(result["test"]["accepted"])
            self.assertEqual(read_registry(paths)["config"]["activeDeviceId"], DEVICE_ID)
            notify_calls = [call for call in device.calls if call["path"] == "/api/v1/notify"]
            self.assertEqual(len(notify_calls), 1)
            self.assertFalse(any("config.set" in call["path"] or "token.clear" in call["path"] for call in device.calls))
            # other devices are not auto-activated
            second = FakeDevice(expected_token="", device_id=DEVICE_ID_2, open_device=True)
            try:
                paired = pair_device(DEVICE_ID_2, second.url, paths=paths)
                self.assertTrue(paired["ok"])
                self.assertFalse(paired["active"])
                self.assertEqual(read_registry(paths)["config"]["activeDeviceId"], DEVICE_ID)
            finally:
                second.close()
        finally:
            device.close()
            clean(root)

    def test_provisioning_validates_private_ip_and_keeps_pending_token_on_failure(self):
        self.assertTrue(is_private_ipv4("192.168.3.78"))
        self.assertFalse(is_private_ipv4("8.8.8.8"))
        self.assertFalse(is_private_ipv4("127.0.0.1"))
        root = temp_root()
        try:
            paths = resolve_shared_paths(isolated_env(root))
            bad = create_provision_intent(DEVICE_ID, "generate", ip="8.8.8.8", paths=paths)
            self.assertEqual(bad["code"], "INVALID_IP")
            intent = create_provision_intent(DEVICE_ID, "generate", ip="10.0.0.5", paths=paths)
            self.assertTrue(intent["ok"])
            self.assertEqual(len(intent["token"]), 43)
            # The fake device at 10.0.0.5 does not exist; pending token must be preserved.
            with mock.patch.object(setup_module, "_verify_provisioning", return_value={
                "ok": False, "state": "token-invalid", "error": "rejected",
            }):
                failed = complete_provision(intent["txId"], ip="10.0.0.5", paths=paths)
            self.assertFalse(failed["ok"])
            entries, _errors = list_pending(paths)
            self.assertEqual(len(entries), 1)
            self.assertEqual(entries[0]["phase"], "device-written")
            self.assertEqual(entries[0]["token"], intent["token"])
        finally:
            clean(root)

    def test_keep_and_open_verification_failures_stay_intent_and_can_be_cancelled(self):
        root = temp_root()
        try:
            paths = resolve_shared_paths(isolated_env(root))
            keep = create_provision_intent(DEVICE_ID, "keep", current_token="wrong-token", ip="10.0.0.5", paths=paths)
            self.assertTrue(keep["ok"])
            with mock.patch.object(setup_module, "_verify_provisioning", return_value={
                "ok": False, "state": "token-invalid", "error": "rejected",
            }):
                result = complete_provision(keep["txId"], ip="10.0.0.5", paths=paths)
            self.assertFalse(result["ok"])
            entries, _errors = list_pending(paths)
            self.assertEqual(entries[0]["phase"], "intent")
            self.assertEqual(entries[0]["tokenAction"], "keep")
            self.assertTrue(remove_pending(keep["txId"], paths))

            opened = create_provision_intent(DEVICE_ID, "open", ip="10.0.0.6", paths=paths)
            self.assertTrue(opened["ok"])
            with mock.patch.object(setup_module, "_verify_provisioning", return_value={
                "ok": False, "state": "token-required", "error": "device has a token",
            }):
                result = complete_provision(opened["txId"], ip="10.0.0.6", paths=paths)
            self.assertFalse(result["ok"])
            entries, _errors = list_pending(paths)
            self.assertEqual(entries[0]["phase"], "intent")
            self.assertTrue(remove_pending(opened["txId"], paths))
        finally:
            clean(root)


class MigrationTest(unittest.TestCase):
    def test_hermes_legacy_config_requires_verified_device_identity(self):
        root = temp_root()
        device = FakeDevice(expected_token="legacy-token")
        try:
            env = isolated_env(root)
            hermes_home = Path(env["HERMES_HOME"])
            hermes_home.mkdir(parents=True, exist_ok=True)
            (hermes_home / "agent-notice.json").write_text(
                json.dumps({"deviceUrl": device.url, "token": "legacy-token"}), encoding="utf-8"
            )
            paths = resolve_shared_paths(env)
            result = run_migration(host="hermes", env=env, paths=paths, retry=True)
            self.assertEqual(result["status"], "ok")
            self.assertEqual(len(result["applied"]), 1)
            registry = read_registry(paths)["config"]
            self.assertEqual(registry["activeDeviceId"], DEVICE_ID)
            self.assertEqual(registry["devices"][DEVICE_ID]["token"], "legacy-token")
            self.assertTrue((hermes_home / "agent-notice.json").exists())
            self.assertEqual(migration_summary(paths)["candidates"], [])
            self.assertIn("dsh", migration_summary(paths)["pendingAdapters"])
            run_migration(host="dsh", env=env, paths=paths, retry=True)
            self.assertNotIn("dsh", migration_summary(paths)["pendingAdapters"])
        finally:
            device.close()
            clean(root)

    def test_unsupported_environment_is_explicit(self):
        root = temp_root()
        try:
            env = isolated_env(root)
            self.assertFalse(detect_local_setup_support({**env, "WSL_DISTRO_NAME": "Ubuntu"})["ok"])
            self.assertFalse(detect_local_setup_support({**env, "SSH_CONNECTION": "1 2 3 4"})["ok"])
            self.assertFalse(detect_local_setup_support({**env, "TERMUX_VERSION": "1"})["ok"])
            self.assertIn("ok", detect_local_setup_support(env))
        finally:
            clean(root)


class SetupServerTest(unittest.TestCase):
    def setUp(self):
        self.root = temp_root()
        self.env = isolated_env(self.root)
        self.device = FakeDevice(expected_token="saved-token")
        self.paths = resolve_shared_paths(self.env)
        write_registry({
            "version": 1,
            "activeDeviceId": DEVICE_ID,
            "devices": {DEVICE_ID: {"deviceUrl": self.device.url, "token": "saved-token"}},
        }, self.paths)
        self.state = SetupState({
            "env": self.env,
            "page_root": REPO_ROOT / "hermes-plugin" / "setup-page",
            "version": "test",
            "host": "hermes",
        })
        self.state.prepare = lambda: None
        self.server = SetupServer(("127.0.0.1", 0), self.state)
        self.state.http_server = self.server
        self.state.port = self.server.server_address[1]
        self.state.origin = f"http://127.0.0.1:{self.state.port}"
        self.state.base_url = f"{self.state.origin}/passport"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.device.close()
        clean(self.root)

    def request(self, path, method="GET", headers=None, body=None):
        data = json.dumps(body).encode("utf-8") if body is not None else None
        request = urllib.request.Request(self.state.origin + path, data=data, method=method, headers=headers or {})
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, response.read().decode("utf-8")
        except urllib.error.HTTPError as error:
            return error.code, error.read().decode("utf-8")

    def write_headers(self, extra=None):
        return {
            CAPABILITY_HEADER: self.state.capability,
            CSRF_HEADER: self.state.csrf,
            "Content-Type": "application/json",
            **(extra or {}),
        }

    def test_page_and_security_boundaries(self):
        status, html = self.request("/passport")
        self.assertEqual(status, 200)
        self.assertIn('name="passport-host"', html)
        self.assertIn(self.state.csrf, html)
        self.assertNotIn("__CSRF_TOKEN__", html)
        status, _ = self.request("/passport/api/health")
        self.assertEqual(status, 401)
        status, body = self.request("/passport/api/health", headers={CAPABILITY_HEADER: self.state.capability})
        self.assertEqual(status, 200)
        payload = json.loads(body)
        self.assertEqual(payload["protocolVersion"], 2)
        self.assertTrue(payload["configured"])
        self.assertNotIn("saved-token", body)

        status, body = self.request(
            "/passport/api/provision/intent", method="POST",
            headers=self.write_headers({"Origin": "http://evil.example"}),
            body={"deviceId": DEVICE_ID, "tokenAction": "open"},
        )
        self.assertEqual(status, 403)
        self.assertEqual(json.loads(body)["code"], "ORIGIN_NOT_ALLOWED")
        status, body = self.request(
            "/passport/api/provision/intent", method="POST",
            headers=self.write_headers({CSRF_HEADER: "wrong"}),
            body={"deviceId": DEVICE_ID, "tokenAction": "open"},
        )
        self.assertEqual(status, 403)
        status, body = self.request(
            "/passport/api/scan", method="POST", headers=self.write_headers(),
            body={"target": "10.0.0.0/24"},
        )
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(body)["code"], "TARGET_NOT_ALLOWED")
        status, body = self.request(
            "/passport/api/pair", method="POST", headers=self.write_headers(),
            body={"deviceId": DEVICE_ID, "token": "x"},
        )
        self.assertEqual(status, 409)
        self.assertEqual(json.loads(body)["code"], "SCAN_REQUIRED")
        status, body = self.request(
            "/passport/api/provision/intent", method="POST", headers=self.write_headers(),
            body={"deviceId": DEVICE_ID, "tokenAction": "generate", "ip": "8.8.8.8"},
        )
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(body)["code"], "INVALID_IP")

    def test_config_does_not_expose_token_and_reveal_is_single_use(self):
        status, body = self.request("/passport/api/config", headers={CAPABILITY_HEADER: self.state.capability})
        self.assertEqual(status, 200)
        payload = json.loads(body)
        self.assertFalse(payload["tokensExposed"])
        self.assertEqual(payload["config"]["activeDeviceId"], DEVICE_ID)
        self.assertTrue(payload["config"]["devices"][0]["hasToken"])
        self.assertNotIn("saved-token", body)
        self.assertEqual(payload["pairing"]["state"], "auth-ok")

        status, body = self.request(
            "/passport/api/token/reveal", method="POST", headers=self.write_headers(),
            body={"deviceId": DEVICE_ID},
        )
        self.assertEqual(status, 200)
        grant = json.loads(body)
        self.assertNotIn("token", grant)
        status, body = self.request(
            "/passport/api/token/reveal", method="POST", headers=self.write_headers(),
            body={"deviceId": DEVICE_ID, "grantId": grant["grantId"]},
        )
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["token"], "saved-token")
        status, _body = self.request(
            "/passport/api/token/reveal", method="POST", headers=self.write_headers(),
            body={"deviceId": DEVICE_ID, "grantId": grant["grantId"]},
        )
        self.assertEqual(status, 403)


class RegistrationTest(unittest.TestCase):
    def test_register_registers_hooks_and_commands_without_blocking(self):
        root = temp_root()
        env = {**isolated_env(root), "WSL_DISTRO_NAME": "Ubuntu"}
        try:
            class Context:
                def __init__(self):
                    self.hooks = {}
                    self.commands = {}
                    self.cli = {}

                def register_hook(self, name, callback):
                    self.hooks[name] = callback

                def register_command(self, name, callback, description=""):
                    self.commands[name] = callback

                def register_cli_command(self, **kwargs):
                    self.cli[kwargs["name"]] = kwargs

            ctx = Context()
            with mock.patch.dict(os.environ, env, clear=False):
                import time
                started = time.time()
                register(ctx)
                elapsed = time.time() - started
                self.assertLess(elapsed, 1.0)
                self.assertIn("on_session_start", ctx.hooks)
                self.assertIn("agent-notice", ctx.commands)
                self.assertIn("agent-notice", ctx.cli)
                self.assertIn("unsupported", handle_command("setup"))
                self.assertIn("shared config", handle_command("status"))
        finally:
            clean(root)


class OnboardingStateTest(unittest.TestCase):
    def test_quick_state_checks_migration_candidates_before_unconfigured(self):
        root = temp_root()
        try:
            env = isolated_env(root)
            paths = resolve_shared_paths(env)
            migration_path = paths["migration_file"]
            migration_path.parent.mkdir(parents=True, exist_ok=True)
            migration_path.write_text(json.dumps({
                "version": 1,
                "open": True,
                "hosts": {},
                "pendingAdapters": ["dsh"],
                "entries": [{
                    "id": "legacy",
                    "host": "kimi",
                    "source": "kimi-code-config",
                    "deviceUrl": "http://10.0.0.5:8080",
                    "status": "unreachable",
                    "updatedAt": "2026-12-15T00:00:00.000Z",
                }],
            }), encoding="utf-8")
            self.assertEqual(_quick_setup_state(paths, env), "migration")
            self.assertEqual(_quick_setup_state(
                paths, {**env, "AGENT_NOTICE_DEVICE_URL": "http://10.0.0.9:8080"}
            ), "env-override-incomplete")
            self.assertEqual(_quick_setup_state(
                paths, {
                    **env,
                    "AGENT_NOTICE_DEVICE_URL": "http://10.0.0.9:8080",
                    "AGENT_NOTICE_TOKEN": "",
                }
            ), "ready")
        finally:
            clean(root)


class ProcessCheckTest(unittest.TestCase):
    def test_safe_pid_check_dispatch_and_posix_semantics(self):
        with mock.patch.object(agent_notice, "_pid_alive_windows", return_value=True) as win:
            with mock.patch.object(agent_notice.os, "kill", side_effect=AssertionError("os.kill must not be used")):
                self.assertTrue(_pid_alive(123, platform_is_windows=True))
            win.assert_called_once_with(123)
        with mock.patch.object(agent_notice, "_pid_alive_posix", return_value=True) as posix:
            self.assertTrue(_pid_alive(123, platform_is_windows=False))
            posix.assert_called_once_with(123)
        if os.name != "nt":
            self.assertTrue(_pid_alive(os.getpid(), platform_is_windows=False))
            self.assertFalse(_pid_alive(99_999_999, platform_is_windows=False))
        with mock.patch.object(agent_notice.os, "kill", side_effect=PermissionError()):
            self.assertTrue(agent_notice._pid_alive_posix(123))
        with mock.patch.object(agent_notice.os, "kill", side_effect=OSError()):
            self.assertFalse(agent_notice._pid_alive_posix(123))
        with mock.patch.object(agent_notice, "_pid_alive_posix", return_value=True):
            with mock.patch.object(agent_notice, "_read_proc_cmdline", return_value="python agent_notice_setup_server.py --open"):
                self.assertTrue(_pid_alive(123, platform_is_windows=False, verify_setup=True))
            with mock.patch.object(agent_notice, "_read_proc_cmdline", return_value="python unrelated.py"):
                self.assertFalse(_pid_alive(123, platform_is_windows=False, verify_setup=True))

    @unittest.skipUnless(os.name == "nt", "Windows-only process API test")
    def test_windows_process_check_does_not_kill_the_target(self):
        # If this implementation still used os.kill(pid, 0) on Windows, this
        # test process (or the checked setup-server) could be terminated.
        with mock.patch.object(agent_notice.os, "kill", side_effect=AssertionError("os.kill must not be used")):
            self.assertTrue(_pid_alive_windows(os.getpid()))
            self.assertFalse(_pid_alive_windows(99_999_999))


class CrossLanguageLockTest(unittest.TestCase):
    def test_node_and_python_share_the_same_lock_file(self):
        node = os.environ.get("NODE") or shutil.which("node")
        if not node:
            self.skipTest("node is not available")
        root = temp_root()
        try:
            env = isolated_env(root)
            paths = resolve_shared_paths(env)
            registry_module = (REPO_ROOT / "packages" / "shared" / "src" / "registry.mjs").as_uri()
            script = root / "lock-holder.mjs"
            marker = root / "marker"
            script.write_text(
                "import fs from 'node:fs'\n"
                f"import {{ withLock }} from {json.dumps(registry_module)}\n"
                "const lock = process.argv[2]\n"
                "const marker = process.argv[3]\n"
                "await withLock(lock, async () => {\n"
                "  fs.writeFileSync(marker, 'held')\n"
                "  await new Promise((resolve) => setTimeout(resolve, 700))\n"
                "}, { leaseMs: 5000, timeoutMs: 5000 })\n",
                encoding="utf-8",
            )
            process = subprocess.Popen(
                [node, str(script), str(paths["lock_file"]), str(marker)],
                cwd=str(root),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            try:
                deadline = time.time() + 5
                while not marker.exists() and time.time() < deadline:
                    if process.poll() is not None:
                        self.fail(f"node lock holder exited early: {process.stderr.read().decode('utf-8', 'replace')}")
                    time.sleep(0.02)
                self.assertTrue(marker.exists(), "node did not acquire the lock")
                started = time.time()
                with file_lock(paths["lock_file"], lease_ms=5000, timeout_ms=5000):
                    elapsed = time.time() - started
                self.assertGreaterEqual(elapsed, 0.3, "python did not wait for the node-held lock")
                self.assertEqual(process.wait(timeout=5), 0)
                self.assertFalse(paths["lock_file"].exists())
            finally:
                if process.poll() is None:
                    process.kill()
                if process.stderr:
                    process.stderr.close()
        finally:
            clean(root)

    def test_claim_release_confirm_and_expired_ttl(self):
        root = temp_root()
        try:
            env = isolated_env(root)
            if not detect_local_setup_support(env)["ok"]:
                self.skipTest("host environment is intentionally unsupported")
            paths = resolve_shared_paths(env)
            first = claim_auto_setup(host="kimi", paths=paths, env=env)
            self.assertTrue(first["open"])
            self.assertTrue(first["claimId"])
            blocked = claim_auto_setup(host="claude", paths=paths, env=env)
            self.assertFalse(blocked["open"])
            self.assertEqual(blocked["reason"], "already-claimed")
            self.assertTrue(release_auto_setup(first["claimId"], paths=paths, env=env))
            retry = claim_auto_setup(host="claude", paths=paths, env=env)
            self.assertTrue(retry["open"])
            self.assertTrue(confirm_auto_setup(retry["claimId"], host="claude", paths=paths, env=env))
            after = claim_auto_setup(host="codex", paths=paths, env=env)
            self.assertFalse(after["open"])
            self.assertEqual(after["reason"], "already-shown")
            paths["onboarding_file"].unlink()
            pending = claim_auto_setup(host="kimi", paths=paths, env=env)
            self.assertTrue(pending["open"])
            marker = json.loads(paths["onboarding_file"].read_text(encoding="utf-8"))
            marker["pending"]["expiresAt"] = "2020-01-01T00:00:00.000Z"
            paths["onboarding_file"].write_text(json.dumps(marker), encoding="utf-8")
            reclaimed = claim_auto_setup(host="codex", paths=paths, env=env)
            self.assertTrue(reclaimed["open"])
        finally:
            clean(root)


if __name__ == "__main__":
    unittest.main()
