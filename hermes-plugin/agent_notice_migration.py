"""Machine-level legacy device config migration (Python side).

Mirrors packages/shared/src/migration.mjs: same legacy file locations, same
migration.json schema, same lock. Old files are never deleted. URL-only
entries are weak identities and tokens are only bound after health/auth
verification.
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
import time
from pathlib import Path

try:
    from .agent_notice_protocol import check_auth, iso_now, normalize_device_url, parse_health, probe_health
    from .agent_notice_store import (
        MIGRATION_VERSION,
        ensure_private_dir,
        file_lock,
        normalize_device_id,
        read_registry,
        resolve_shared_paths,
        validate_token,
        validate_registry,
        write_file_atomic,
    )
except ImportError:
    from agent_notice_protocol import check_auth, iso_now, normalize_device_url, parse_health, probe_health
    from agent_notice_store import (
        MIGRATION_VERSION,
        ensure_private_dir,
        file_lock,
        normalize_device_id,
        read_registry,
        resolve_shared_paths,
        validate_token,
        validate_registry,
        write_file_atomic,
    )

URL_KEYS = ("deviceUrl", "device_url", "baseUrl", "url", "device")
TOKEN_KEYS = ("token", "deviceToken", "accessToken")
MIGRATION_RETRY_MS = 5 * 60 * 1000


def _pick(source, keys):
    for key in keys:
        value = source.get(key) if isinstance(source, dict) else None
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def hermes_home(env=None):
    """Hermes data root. Native Windows is %LOCALAPPDATA%\\hermes (Tier 1)."""
    env = os.environ if env is None else env
    if env.get("HERMES_HOME"):
        return Path(env["HERMES_HOME"]).expanduser()
    if os.name == "nt":
        base = env.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        return Path(base) / "hermes"
    return Path.home() / ".hermes"


def hermes_plugin_data_dir(env=None):
    return hermes_home(env) / "agent-notice"


def legacy_sources(env=None):
    env = os.environ if env is None else env
    home = Path.home()
    sources = []
    seen = set()

    def add(host, source, file):
        if not file:
            return
        resolved = Path(file).expanduser().resolve()
        key = str(resolved).lower() if os.name == "nt" else str(resolved)
        if key in seen:
            return
        seen.add(key)
        sources.append({"host": host, "source": source, "file": resolved})

    if env.get("AGENT_NOTICE_HOME"):
        add("legacy", "agent-notice-home", Path(env["AGENT_NOTICE_HOME"]) / "config.json")
    kimi_home = Path(env.get("KIMI_CODE_HOME") or Path.home() / ".kimi-code")
    add("kimi", "kimi-code-config", kimi_home / "agent-notice" / "config.json")
    claude_home = Path(env.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")
    if env.get("CLAUDE_PLUGIN_DATA"):
        add("claude", "claude-plugin-data", Path(env["CLAUDE_PLUGIN_DATA"]) / "config.json")
    add("claude", "claude-config", claude_home / "plugins" / "data" / "agent-notice" / "config.json")
    codex_home = Path(env.get("CODEX_HOME") or Path.home() / ".codex")
    add("codex", "codex-config", codex_home / "agent-notice" / "config.json")
    openclaw_home = Path(env.get("OPENCLAW_HOME") or Path.home() / ".openclaw")
    add("openclaw", "openclaw-config", openclaw_home / "agent-notice.json")
    add("hermes", "hermes-config", hermes_home(env) / "agent-notice.json")
    add("hermes", "hermes-legacy-home-config", home / ".hermes" / "agent-notice.json")
    return sources


def read_legacy_files(env=None):
    entries = []
    for source in legacy_sources(env):
        try:
            raw = json.loads(source["file"].read_text(encoding="utf-8"))
        except Exception:
            continue
        url = _pick(raw, URL_KEYS)
        if not url:
            continue
        try:
            device_url = normalize_device_url(url)
        except Exception:
            continue
        token = _pick(raw, TOKEN_KEYS)
        token_ok, token_result = validate_token(token)
        entry = {
            "host": source["host"],
            "source": source["source"],
            "filePath": str(source["file"]),
            "deviceUrl": device_url,
            "token": token if token_ok else "",
        }
        if not token_ok:
            entry["invalidToken"] = token_result
        device_id = normalize_device_id(raw.get("deviceId")) if isinstance(raw, dict) else ""
        if device_id:
            entry["deviceId"] = device_id
        entries.append(entry)
    return entries


def entry_id(entry):
    raw = "\0".join([
        entry.get("host") or "",
        entry.get("source") or "",
        entry.get("filePath") or "",
        entry.get("deviceUrl") or "",
        entry.get("token") or "",
    ])
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]


def migration_path(paths=None):
    paths = paths or resolve_shared_paths()
    return paths["migration_file"]


def read_migration(paths=None):
    paths = paths or resolve_shared_paths()
    file = migration_path(paths)
    try:
        parsed = json.loads(file.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {"status": "missing", "state": {"version": MIGRATION_VERSION, "open": True, "hosts": {}, "entries": [], "pendingAdapters": ["dsh"]}}
    except Exception as error:
        return {"status": "corrupt", "error": str(error)}
    if not isinstance(parsed, dict) or parsed.get("version") != MIGRATION_VERSION:
        return {"status": "corrupt", "error": "unsupported migration state version"}
    if not isinstance(parsed.get("hosts"), dict) or not isinstance(parsed.get("entries"), list):
        return {"status": "corrupt", "error": "invalid migration state"}
    return {"status": "ok", "state": parsed}


def write_migration(state, paths):
    next_state = {**state, "version": MIGRATION_VERSION, "updatedAt": iso_now()}
    ensure_private_dir(migration_path(paths).parent)
    write_file_atomic(migration_path(paths), json.dumps(next_state, ensure_ascii=False, indent=2) + "\n")
    return next_state


def host_migration_reported(host, paths=None):
    read = read_migration(paths)
    if read["status"] != "ok":
        return False
    return bool(read["state"].get("hosts", {}).get(host, {}).get("reportedAt"))


CANDIDATE_STATUSES = {
    "weak", "unreachable", "conflict", "token-required",
    "unsupported-firmware", "device-open", "token-error", "invalid",
}


def evaluate_legacy_entry(entry, timeout=1.2):
    if entry.get("invalidToken"):
        return {"status": "invalid", "reason": entry["invalidToken"]}
    health = probe_health(entry["deviceUrl"], timeout=timeout)
    if health.get("status") is None:
        return {"status": "unreachable", "reason": health.get("error", "unreachable")}
    if not health.get("ok"):
        return {"status": "unreachable", "reason": f"health HTTP {health.get('status')}"}
    parsed = parse_health(health.get("json"))
    if not parsed.get("ok"):
        status = "unsupported-firmware" if parsed.get("kind") == "firmware-unsupported" else "weak"
        return {"status": status, "reason": parsed.get("reason") or parsed.get("kind") or ""}
    device_id = normalize_device_id(parsed.get("deviceId"))
    if not device_id:
        return {"status": "weak", "reason": "invalid deviceId from firmware"}
    if entry.get("deviceId") and entry["deviceId"] != device_id:
        return {"status": "conflict", "deviceId": device_id, "reason": "deviceId mismatch with legacy record"}
    if parsed.get("tokenState") == "error":
        return {"status": "token-error", "deviceId": device_id, "reason": "device token storage error"}
    if not entry.get("token"):
        if parsed.get("tokenRequired"):
            return {
                "status": "token-required",
                "deviceId": device_id,
                "firmware": parsed.get("firmware", ""),
                "reason": "device requires a token",
            }
        return {
            "status": "eligible",
            "deviceId": device_id,
            "firmware": parsed.get("firmware", ""),
            "tokenRequired": False,
        }
    if not parsed.get("tokenRequired"):
        return {
            "status": "device-open",
            "deviceId": device_id,
            "firmware": parsed.get("firmware", ""),
            "reason": "device is open but legacy config has a token",
        }
    auth = check_auth(entry["deviceUrl"], entry["token"], timeout=timeout)
    if auth["kind"] == "ok":
        return {
            "status": "eligible",
            "deviceId": device_id,
            "firmware": parsed.get("firmware", ""),
            "tokenRequired": True,
            "tokenVerified": True,
        }
    if auth["kind"] == "unauthorized":
        return {"status": "conflict", "deviceId": device_id, "reason": "token rejected by device"}
    if auth["kind"] == "unsupported":
        return {"status": "unsupported-firmware", "deviceId": device_id, "reason": "auth endpoint unsupported"}
    if auth["kind"] == "storage-error":
        return {"status": "token-error", "deviceId": device_id, "reason": "device token storage error"}
    return {"status": "unreachable", "deviceId": device_id, "reason": auth.get("error") or auth["kind"]}


def apply_eligible(draft, entry, evaluation):
    device_id = evaluation.get("deviceId")
    if not device_id:
        return "unreachable"
    existing = draft["devices"].get(device_id)
    if existing:
        if existing.get("token") and entry.get("token") and existing["token"] != entry["token"]:
            return "conflict"
        if not existing.get("token") and entry.get("token"):
            existing["token"] = entry["token"]
        existing["deviceUrl"] = entry["deviceUrl"]
        if evaluation.get("firmware"):
            existing["firmware"] = evaluation["firmware"]
        existing["lastSeenAt"] = iso_now()
        return "applied"
    token = entry.get("token", "") if (evaluation.get("tokenVerified") or evaluation.get("tokenRequired") is False) else ""
    draft["devices"][device_id] = {
        "deviceUrl": entry["deviceUrl"],
        "token": token,
        **({"firmware": evaluation["firmware"]} if evaluation.get("firmware") else {}),
        "lastSeenAt": iso_now(),
    }
    return "applied"


def finalize_active(draft, before_active):
    if before_active:
        return
    ids = list(draft["devices"].keys())
    if len(ids) == 1:
        draft["activeDeviceId"] = ids[0]


def run_migration(host="hermes", entries=None, env=None, paths=None, retry=False, timeout=1.2, now_ms=None):
    paths = paths or resolve_shared_paths(env)
    now_ms = now_ms or int(time.time() * 1000)
    all_entries = []
    for entry in list(read_legacy_files(env)) + list(entries or []):
        if not isinstance(entry, dict) or not entry.get("deviceUrl"):
            continue
        normalized = {
            "host": entry.get("host") or host,
            "source": entry.get("source") or "adapter",
            "filePath": entry.get("filePath") or "",
            "deviceUrl": entry["deviceUrl"],
            "token": entry.get("token") if isinstance(entry.get("token"), str) else "",
        }
        if entry.get("deviceId"):
            normalized["deviceId"] = normalize_device_id(entry["deviceId"])
        token_ok, token_result = validate_token(normalized["token"])
        if not token_ok:
            normalized["token"] = ""
            normalized["invalidToken"] = token_result
        normalized["id"] = entry_id(normalized)
        all_entries.append(normalized)

    with file_lock(paths["lock_file"], lease_ms=60_000, timeout_ms=8_000):
        registry_before = read_registry(paths)
        if registry_before["status"] in ("corrupt", "unsupported-version", "io-error"):
            return {"status": registry_before["status"], "error": registry_before.get("error", ""), "applied": [], "candidates": 0}
        migration = read_migration(paths)
        if migration["status"] in ("corrupt", "io-error"):
            return {"status": migration["status"], "error": migration.get("error", ""), "applied": [], "candidates": 0}
        state = migration["state"] if migration["status"] == "ok" else {"version": MIGRATION_VERSION, "open": True, "hosts": {}, "entries": [], "pendingAdapters": ["dsh"]}
        if not isinstance(state.get("pendingAdapters"), list):
            state["pendingAdapters"] = ["dsh"]
        if host == "dsh" or state.get("hosts", {}).get("dsh", {}).get("reportedAt"):
            state["pendingAdapters"] = [adapter for adapter in state["pendingAdapters"] if adapter != "dsh"]
        by_id = {entry["id"]: entry for entry in state.get("entries", [])}
        before_active = registry_before["config"]["activeDeviceId"] if registry_before["status"] == "ok" else ""
        draft = (
            json.loads(json.dumps(registry_before["config"]))
            if registry_before["status"] == "ok"
            else {"version": 1, "activeDeviceId": "", "devices": {}, "updatedAt": None}
        )
        applied_now = []
        cache = {}
        for entry in all_entries:
            existing = by_id.get(entry["id"])
            if existing:
                if existing.get("status") in ("applied", "ignored"):
                    continue
                if not retry and existing.get("status") == "unreachable":
                    updated = existing.get("updatedAt")
                    try:
                        age = now_ms - int(time.mktime(time.strptime(updated, "%Y-%m-%dT%H:%M:%S.%fZ")) * 1000)
                    except Exception:
                        age = MIGRATION_RETRY_MS + 1
                    if age < MIGRATION_RETRY_MS:
                        continue
            key = (entry["deviceUrl"], entry.get("token", ""), entry.get("filePath", ""), entry.get("deviceId", ""))
            if key not in cache:
                cache[key] = evaluate_legacy_entry(entry, timeout=timeout)
            evaluation = cache[key]
            record = {
                "id": entry["id"],
                "host": entry["host"],
                "source": entry["source"],
                "filePath": entry["filePath"],
                "deviceUrl": entry["deviceUrl"],
                "deviceId": evaluation.get("deviceId") or entry.get("deviceId") or None,
                "token": entry.get("token", ""),
                "tokenPresent": bool(entry.get("token")),
                "weak": not bool(evaluation.get("deviceId")),
                "status": evaluation.get("status"),
                "reason": evaluation.get("reason", ""),
                "tokenVerified": bool(evaluation.get("tokenVerified")),
                "firmware": evaluation.get("firmware", ""),
                "firstSeenAt": existing.get("firstSeenAt") if existing else iso_now(now_ms),
                "updatedAt": iso_now(now_ms),
            }
            if evaluation.get("status") == "eligible":
                applied = apply_eligible(draft, entry, evaluation)
                record["status"] = applied
                record["reason"] = "shared config already has a different token for this device" if applied == "conflict" else ""
                if applied == "applied":
                    applied_now.append(entry["id"])
            by_id[entry["id"]] = record
        if applied_now or (registry_before["status"] == "missing" and draft["devices"]) or (
            registry_before["status"] == "ok" and not before_active
        ):
            finalize_active(draft, before_active)
        previous_devices = registry_before["config"]["devices"] if registry_before["status"] == "ok" else {}
        registry_changed = previous_devices != draft["devices"] or draft["activeDeviceId"] != before_active
        if registry_changed:
            draft["updatedAt"] = iso_now(now_ms)
            validated, status, error = validate_registry({**draft, "version": 1})
            if status != "ok":
                raise ValueError(error)
            write_file_atomic(paths["config_file"], json.dumps(validated, ensure_ascii=False, indent=2) + "\n")
        host_record = state.get("hosts", {}).get(host, {})
        if not isinstance(host_record, dict):
            host_record = {}
        host_sources = list(host_record.get("sources") or [])
        for entry in all_entries:
            if entry["host"] == host and entry["source"] not in host_sources:
                host_sources.append(entry["source"])
        state.setdefault("hosts", {})[host] = {
            **host_record,
            "reportedAt": iso_now(now_ms),
            "sources": host_sources,
        }
        state["entries"] = sorted(by_id.values(), key=lambda item: item["id"])
        candidates = sum(1 for entry in state["entries"] if entry.get("status") in CANDIDATE_STATUSES)
        write_migration(state, paths)
        return {
            "status": "ok",
            "applied": applied_now,
            "candidates": candidates,
            "activeDeviceId": draft["activeDeviceId"],
            "registryChanged": registry_changed,
        }


def migration_summary(paths=None):
    read = read_migration(paths)
    if read["status"] == "missing":
        return {"status": "missing", "open": True, "hosts": {}, "candidates": [], "entries": [], "pendingAdapters": ["dsh"]}
    if read["status"] != "ok":
        return {"status": read["status"], "error": read.get("error", ""), "open": True, "hosts": {}, "candidates": [], "entries": [], "pendingAdapters": ["dsh"]}
    state = read["state"]
    pending_adapters = state.get("pendingAdapters") if isinstance(state.get("pendingAdapters"), list) else (
        [] if state.get("hosts", {}).get("dsh", {}).get("reportedAt") else ["dsh"]
    )
    entries = []
    for entry in state.get("entries", []):
        entries.append({
            "id": entry.get("id"),
            "host": entry.get("host", ""),
            "source": entry.get("source", ""),
            "deviceUrl": entry.get("deviceUrl", ""),
            "deviceId": entry.get("deviceId") or None,
            "weak": bool(entry.get("weak")),
            "status": entry.get("status", ""),
            "reason": entry.get("reason", ""),
            "tokenPresent": bool(entry.get("tokenPresent")),
            "tokenVerified": bool(entry.get("tokenVerified")),
            "updatedAt": entry.get("updatedAt", ""),
        })
    return {
        "status": "ok",
        "open": state.get("open", True) is not False,
        "hosts": state.get("hosts", {}),
        "candidates": [entry for entry in entries if entry["status"] in CANDIDATE_STATUSES],
        "entries": entries,
        "pendingAdapters": list(pending_adapters),
    }


def confirm_migration_candidate(candidate_id, paths=None, timeout=1.5):
    paths = paths or resolve_shared_paths()
    with file_lock(paths["lock_file"], lease_ms=30_000, timeout_ms=8_000):
        migration = read_migration(paths)
        if migration["status"] != "ok":
            raise ValueError("migration state is not readable")
        state = migration["state"]
        entry = next((item for item in state.get("entries", []) if item.get("id") == candidate_id), None)
        if not entry:
            raise ValueError("migration candidate not found")
        if entry.get("status") == "applied":
            return {"status": "applied", "deviceId": entry.get("deviceId")}
        registry = read_registry(paths)
        if registry["status"] in ("corrupt", "unsupported-version", "io-error"):
            raise ValueError(f"shared device config is {registry['status']}")
        draft = (
            json.loads(json.dumps(registry["config"]))
            if registry["status"] == "ok"
            else {"version": 1, "activeDeviceId": "", "devices": {}, "updatedAt": None}
        )
        before_active = draft["activeDeviceId"]
        evaluation = evaluate_legacy_entry(entry, timeout=timeout)
        if evaluation.get("status") != "eligible":
            entry["status"] = evaluation.get("status", "unreachable")
            entry["reason"] = evaluation.get("reason", "")
            if evaluation.get("deviceId"):
                entry["deviceId"] = evaluation["deviceId"]
            entry["updatedAt"] = iso_now()
            write_migration(state, paths)
            return {"status": entry["status"], "reason": entry.get("reason", "")}
        existing = draft["devices"].get(evaluation["deviceId"])
        if existing and existing.get("token") and entry.get("token") and existing["token"] != entry["token"]:
            entry["status"] = "conflict"
            entry["reason"] = "shared config already has a different token for this device"
            entry["updatedAt"] = iso_now()
            write_migration(state, paths)
            return {"status": "conflict", "reason": entry["reason"]}
        applied = apply_eligible(draft, entry, evaluation)
        if applied != "applied":
            entry["status"] = applied
            entry["updatedAt"] = iso_now()
            write_migration(state, paths)
            return {"status": applied}
        finalize_active(draft, before_active)
        draft["updatedAt"] = iso_now()
        validated, status, error = validate_registry({**draft, "version": 1})
        if status != "ok":
            raise ValueError(error)
        write_file_atomic(paths["config_file"], json.dumps(validated, ensure_ascii=False, indent=2) + "\n")
        entry["status"] = "applied"
        entry["deviceId"] = evaluation["deviceId"]
        entry["weak"] = False
        entry["tokenVerified"] = bool(evaluation.get("tokenVerified"))
        entry["updatedAt"] = iso_now()
        write_migration(state, paths)
        return {"status": "applied", "deviceId": evaluation["deviceId"], "activeDeviceId": draft["activeDeviceId"]}


def dismiss_migration_candidate(candidate_id, paths=None):
    paths = paths or resolve_shared_paths()
    with file_lock(paths["lock_file"]):
        migration = read_migration(paths)
        if migration["status"] != "ok":
            return False
        state = migration["state"]
        entry = next((item for item in state.get("entries", []) if item.get("id") == candidate_id), None)
        if not entry:
            return False
        entry["status"] = "ignored"
        entry["updatedAt"] = iso_now()
        write_migration(state, paths)
        return True
