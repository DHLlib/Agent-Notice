import contextlib
import json
import os
import shutil
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest import mock

from agent_notice import (
    DEVICE_NAME,
    DEVICE_PORT,
    HEALTH_PATH,
    PROBE_TIMEOUT_SECONDS,
    SCAN_WORKERS,
    HermesBoard,
    HermesRuntime,
    candidate_hosts,
    discover_device,
    local_subnets,
    probe_device,
    usable_ipv4_subnet,
    write_device_config,
)


@contextlib.contextmanager
def temp_dir():
    """Temporary directory whose teardown never fails the test.

    The directory is created with ``makedirs`` rather than ``mkdtemp`` because
    mkdtemp applies mode 0700, and sandboxed runners can then deny writes
    inside it. Removal is best effort.
    """
    base = Path(os.environ.get("AGENT_NOTICE_TEST_TMP") or tempfile.gettempdir())
    base.mkdir(parents=True, exist_ok=True)
    path = base / f"agent-notice-{uuid.uuid4().hex[:8]}"
    path.mkdir(parents=True, exist_ok=True)
    try:
        yield path
    finally:
        shutil.rmtree(path, ignore_errors=True)


class HermesBoardTest(unittest.TestCase):
    def test_lifecycle(self):
        board = HermesBoard()
        base = {"session_id": "s1", "cwd": "D:\\Project\\Demo\\app"}
        board.apply("start", base)
        self.assertEqual(board.snapshot()["sessions"], [])
        board.apply("running", {**base, "prompt": "实现登录页"})
        session = board.snapshot()["sessions"][0]
        self.assertEqual(session["state"], "running")
        self.assertEqual(session["project"], "app")
        self.assertEqual(session["session"], "实现登录页")
        board.apply("done", base)
        self.assertEqual(board.snapshot()["sessions"][0]["state"], "done")
        board.apply("end", base)
        self.assertEqual(board.snapshot()["sessions"], [])

    def test_title_and_truncation(self):
        board = HermesBoard()
        base = {"session_id": "s2", "cwd": "D:\\Project\\Demo\\app", "session_title": "登录页布局"}
        board.apply("running", {**base, "prompt": "实现登录页"})
        self.assertEqual(board.snapshot()["sessions"][0]["session"], "登录页布局")
        board.apply("running", {**base, "session_title": "", "prompt": "这是第一段真正的用户输入，应该被截断"})
        self.assertEqual(board.snapshot()["sessions"][0]["session"], "登录页布局")

    def test_first_prompt_is_stable(self):
        board = HermesBoard()
        base = {"session_id": "s3", "cwd": "D:\\Project\\Demo\\app"}
        board.apply("running", {**base, "prompt": "这是第一段真正的用户输入，应该被截断"})
        board.apply("running", {**base, "prompt": "第二段不应该覆盖"})
        self.assertEqual(board.snapshot()["sessions"][0]["session"], "这是第一段真正的用户输")


class _FakeResponse:
    def __init__(self, payload):
        self._payload = json.dumps(payload).encode("utf-8")

    def read(self, _size):
        return self._payload

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class _RawResponse:
    """健康接口返回了非 JSON（或半截响应）时的替身。"""

    def __init__(self, payload):
        self._payload = payload

    def read(self, _size):
        return self._payload

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class HermesDiscoveryTest(unittest.TestCase):
    def test_discovery_constants_match_the_shared_js_module(self):
        # 这些数值必须与 packages/shared/src/discovery.mjs 保持一致，
        # 否则同一个网段上 JS 宿主和 Hermes 会扫出不同结果。
        self.assertEqual(DEVICE_PORT, 8080)
        self.assertEqual(DEVICE_NAME, "AI Passport")
        self.assertEqual(HEALTH_PATH, "/api/v1/health")
        self.assertEqual(PROBE_TIMEOUT_SECONDS, 0.25)
        self.assertEqual(SCAN_WORKERS, 48)

    def test_usable_ipv4_subnet_matches_the_shared_filter(self):
        # 与 JS 侧 usableIpv4Subnet 用同一张地址表：回环、未指定、APIPA、
        # IPv6、缺段和越界地址都不可扫描。
        cases = {
            "192.168.3.78": "192.168.3",
            "10.8.0.2": "10.8.0",
            "127.0.0.1": "",
            "169.254.10.2": "",
            "0.0.0.0": "",
            "fe80::1": "",
            "192.168.3": "",
            "192.168.3.256": "",
            "not-an-ip": "",
        }
        for address, expected in cases.items():
            with self.subTest(address=address):
                self.assertEqual(usable_ipv4_subnet(address), expected)

    def test_candidate_hosts_covers_the_whole_24(self):
        hosts = candidate_hosts(["192.168.3"])
        self.assertEqual(len(hosts), 254)
        self.assertEqual(hosts[0], "192.168.3.1")
        self.assertEqual(hosts[-1], "192.168.3.254")

    def test_probe_accepts_only_ai_passport(self):
        with mock.patch("agent_notice.urlopen", return_value=_FakeResponse({"device": "AI Passport"})):
            self.assertEqual(probe_device("192.168.3.78"), "http://192.168.3.78:8080")
        with mock.patch("agent_notice.urlopen", return_value=_FakeResponse({"device": "router"})):
            self.assertIsNone(probe_device("192.168.3.79"))
        with mock.patch("agent_notice.urlopen", side_effect=OSError("refused")):
            self.assertIsNone(probe_device("192.168.3.80"))
        with mock.patch("agent_notice.urlopen", return_value=_RawResponse(b"not json")):
            self.assertIsNone(probe_device("192.168.3.81"))

    def test_probe_uses_the_shared_health_path_and_timeout(self):
        with mock.patch("agent_notice.urlopen", return_value=_FakeResponse({"device": "AI Passport"})) as fetch:
            probe_device("192.168.3.78")
        fetch.assert_called_once_with(
            "http://192.168.3.78:8080/api/v1/health", timeout=PROBE_TIMEOUT_SECONDS
        )

    def test_local_subnets_skips_loopback_and_apipa(self):
        with mock.patch(
            "agent_notice.socket.gethostbyname_ex",
            return_value=("host", [], ["192.168.3.43", "127.0.0.1", "169.254.10.2"]),
        ), mock.patch("agent_notice._primary_ipv4", return_value="10.8.0.2"):
            self.assertEqual(local_subnets(), ["10.8.0", "192.168.3"])

    def test_discover_returns_matching_device(self):
        with mock.patch("agent_notice.local_subnets", return_value=["192.168.50"]), mock.patch(
            "agent_notice.probe_device",
            side_effect=lambda ip, timeout: "http://192.168.50.7:8080" if ip == "192.168.50.7" else None,
        ):
            self.assertEqual(discover_device(), "http://192.168.50.7:8080")

    def test_discover_stops_after_the_first_matching_batch(self):
        probes = []

        def fake_probe(ip, timeout):
            probes.append(ip)
            return "http://192.168.50.7:8080" if ip == "192.168.50.7" else None

        with mock.patch("agent_notice.local_subnets", return_value=["192.168.50"]), mock.patch(
            "agent_notice.probe_device", side_effect=fake_probe
        ):
            self.assertEqual(discover_device(), "http://192.168.50.7:8080")
        # 第一批 48 个地址扫完就命中，后续批次不再发出探测。
        self.assertEqual(len(probes), 48)
        self.assertNotIn("192.168.50.49", probes)

    def test_discover_without_usable_subnets_does_not_scan(self):
        with mock.patch("agent_notice.local_subnets", return_value=[]), mock.patch(
            "agent_notice.probe_device"
        ) as probe:
            self.assertIsNone(discover_device())
        probe.assert_not_called()

    def test_write_device_config_is_valid_json(self):
        with temp_dir() as tmp:
            path = tmp / "nested" / "agent-notice.json"
            write_device_config(path, "http://192.168.3.78:8080")
            self.assertEqual(
                json.loads(path.read_text(encoding="utf-8")),
                {"deviceUrl": "http://192.168.3.78:8080", "token": ""},
            )
            self.assertFalse(path.with_name("agent-notice.json.tmp").exists())


class HermesRuntimeConfigTest(unittest.TestCase):
    @staticmethod
    def _runtime(tmp):
        runtime = object.__new__(HermesRuntime)
        runtime.home = Path(tmp)
        runtime.config_path = Path(tmp) / "agent-notice.json"
        return runtime

    def test_env_override_beats_the_config_file(self):
        with temp_dir() as tmp:
            runtime = self._runtime(tmp)
            runtime.config_path.write_text(
                json.dumps({"deviceUrl": "http://10.0.0.2:8080"}), encoding="utf-8"
            )
            with mock.patch.dict(
                os.environ, {
                    "AGENT_NOTICE_DEVICE_URL": "http://192.168.3.78:8080/",
                    "AGENT_NOTICE_TOKEN": "",
                    "AGENT_NOTICE_CONFIG": str(Path(tmp) / ".ai-passport.json"),
                    "AGENT_NOTICE_STATE_DIR": str(Path(tmp) / ".ai-passport"),
                }, clear=False
            ):
                self.assertEqual(
                    runtime._config(), {"url": "http://192.168.3.78:8080", "token": ""}
                )

    def test_missing_config_returns_none(self):
        with temp_dir() as tmp:
            runtime = self._runtime(tmp)
            with mock.patch.dict(os.environ, {
                "AGENT_NOTICE_DEVICE_URL": "",
                "AGENT_NOTICE_TOKEN": "",
                "AGENT_NOTICE_CONFIG": str(Path(tmp) / ".ai-passport.json"),
                "AGENT_NOTICE_STATE_DIR": str(Path(tmp) / ".ai-passport"),
            }, clear=False):
                self.assertIsNone(runtime._config())

    def test_shared_active_device_is_read_on_every_heartbeat(self):
        with temp_dir() as tmp:
            runtime = self._runtime(tmp)
            config_path = Path(tmp) / ".ai-passport.json"
            config_path.write_text(json.dumps({
                "version": 1,
                "activeDeviceId": "98:c3:77:f6:dd:a8",
                "devices": {
                    "98:c3:77:f6:dd:a8": {
                        "deviceUrl": "http://10.0.0.5:8080",
                        "token": "shared-token",
                    },
                },
            }), encoding="utf-8")
            with mock.patch.dict(os.environ, {
                "AGENT_NOTICE_CONFIG": str(config_path),
                "AGENT_NOTICE_STATE_DIR": str(Path(tmp) / ".ai-passport"),
                "AGENT_NOTICE_DEVICE_URL": "",
                "AGENT_NOTICE_TOKEN": "",
            }, clear=False):
                self.assertEqual(runtime._config(), {
                    "url": "http://10.0.0.5:8080",
                    "token": "shared-token",
                })


if __name__ == "__main__":
    unittest.main()
