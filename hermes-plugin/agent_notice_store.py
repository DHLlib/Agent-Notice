"""Shared device registry for Hermes (Python side).

File format and lock protocol mirror packages/shared/src/registry.mjs:
~/.ai-passport.json, state directory ~/.ai-passport/, pending/ transactions,
machine lock at ~/.ai-passport/registry.lock. The lock uses O_EXCL + JSON lease
with the same field names and stale rules so Node and Python hosts serialize.
"""

from __future__ import annotations

import errno
import hashlib
import json
import os
import re
import secrets
import socket
import tempfile
import time
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

try:
    from .agent_notice_protocol import normalize_device_url
except ImportError:  # script / PYTHONPATH=hermes-plugin import
    from agent_notice_protocol import normalize_device_url

REGISTRY_VERSION = 1
PENDING_VERSION = 1
MIGRATION_VERSION = 1
LOCK_VERSION = 1
MAX_TOKEN_BYTES = 79
DEFAULT_LOCK_LEASE_MS = 30_000
DEFAULT_LOCK_TIMEOUT_MS = 5_000
TOKEN_ACTIONS = ("open", "generate", "keep", "clear", "regenerate")
PENDING_PHASES = ("intent", "device-written", "tested", "committed")
PENDING_OPERATIONS = ("set-token", "clear-token", "provision", "switch-active")
_TX_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")


def iso_ms(ms: int | None = None) -> str:
    if ms is None:
        ms = int(time.time() * 1000)
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def resolve_shared_paths(env=None):
    env = os.environ if env is None else env
    config_env = env.get("AGENT_NOTICE_CONFIG")
    if config_env:
        config_file = Path(config_env).expanduser().resolve()
    else:
        config_file = Path.home() / ".ai-passport.json"
    state_env = env.get("AGENT_NOTICE_STATE_DIR")
    if state_env:
        state_dir = Path(state_env).expanduser().resolve()
    elif config_env:
        state_dir = config_file.parent / ".ai-passport"
    else:
        state_dir = Path.home() / ".ai-passport"
    return {
        "config_file": config_file,
        "state_dir": state_dir,
        "lock_file": state_dir / "registry.lock",
        "pending_dir": state_dir / "pending",
        "migration_file": state_dir / "migration.json",
        "onboarding_file": state_dir / "onboarding.json",
        "hosts_dir": state_dir / "hosts",
    }


def current_owner() -> str:
    return os.environ.get("AGENT_NOTICE_OWNER") or "python"


def normalize_device_id(value) -> str:
    raw = str(value or "").strip().lower()
    if not raw:
        return ""
    if re.fullmatch(r"[0-9a-f]{2}(?::[0-9a-f]{2}){5}", raw):
        hexid = raw.replace(":", "")
    elif re.fullmatch(r"[0-9a-f]{2}(?:-[0-9a-f]{2}){5}", raw):
        hexid = raw.replace("-", "")
    elif re.fullmatch(r"[0-9a-f]{12}", raw):
        hexid = raw
    else:
        return ""
    if hexid in ("0" * 12, "f" * 12):
        return ""
    return ":".join(hexid[i:i + 2] for i in range(0, 12, 2))


def validate_token(value):
    if value is None:
        return True, ""
    if not isinstance(value, str):
        return False, "token must be a string"
    if value == "":
        return True, ""
    raw = value.encode("utf-8")
    if len(raw) > MAX_TOKEN_BYTES:
        return False, f"token must be at most {MAX_TOKEN_BYTES} bytes"
    for char in value:
        code = ord(char)
        if code < 0x21 or code > 0x7E:
            return False, "token must be visible ASCII (0x21-0x7E)"
    return True, value


def generate_token() -> str:
    return secrets.token_urlsafe(32)


def ensure_private_dir(directory: Path) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(directory, 0o700)
    except OSError:
        pass


def write_file_atomic(path: Path, content: str, mode: int = 0o600) -> None:
    ensure_private_dir(path.parent)
    fd, temp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        try:
            os.chmod(temp_name, mode)
        except OSError:
            pass
        os.replace(temp_name, path)
        try:
            os.chmod(path, mode)
        except OSError:
            pass
        try:
            dir_fd = os.open(str(path.parent), os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
        except OSError:
            pass
    except Exception:
        try:
            os.unlink(temp_name)
        except OSError:
            pass
        raise


def _empty_registry():
    return {"version": REGISTRY_VERSION, "activeDeviceId": "", "devices": {}, "updatedAt": None}


def validate_registry(raw):
    """Return (config, status, error). status is ok/corrupt/unsupported-version."""
    if not isinstance(raw, dict):
        return None, "corrupt", "registry must be a JSON object"
    version = raw.get("version")
    if not isinstance(version, int) or isinstance(version, bool):
        return None, "corrupt", "registry version must be an integer"
    if version > REGISTRY_VERSION:
        return None, "unsupported-version", f"registry version {version} is newer than supported"
    if version != REGISTRY_VERSION:
        return None, "corrupt", f"unsupported registry version {version}"
    devices_raw = raw.get("devices")
    if not isinstance(devices_raw, dict):
        return None, "corrupt", "registry devices must be an object"
    devices = {}
    for key, entry in devices_raw.items():
        device_id = normalize_device_id(key)
        if not device_id or device_id != key:
            return None, "corrupt", f"invalid deviceId key: {key}"
        if not isinstance(entry, dict):
            return None, "corrupt", f"invalid device entry: {key}"
        try:
            device_url = normalize_device_url(entry.get("deviceUrl"))
        except Exception as error:
            return None, "corrupt", f"invalid deviceUrl for {key}: {error}"
        token = entry.get("token", "")
        if not isinstance(token, str):
            return None, "corrupt", f"invalid token for {key}"
        token_ok, token_result = validate_token(token)
        if not token_ok:
            return None, "corrupt", f"invalid token for {key}: {token_result}"
        if entry.get("firmware") is not None and not isinstance(entry.get("firmware"), str):
            return None, "corrupt", f"invalid firmware for {key}"
        if entry.get("lastSeenAt") is not None and not isinstance(entry.get("lastSeenAt"), str):
            return None, "corrupt", f"invalid lastSeenAt for {key}"
        devices[device_id] = {**entry, "deviceUrl": device_url, "token": token}
    active_raw = raw.get("activeDeviceId", "")
    if active_raw is None:
        active_raw = ""
    if not isinstance(active_raw, str):
        return None, "corrupt", "activeDeviceId must be a string"
    active = ""
    if active_raw != "":
        normalized = normalize_device_id(active_raw)
        if not normalized or normalized != active_raw:
            return None, "corrupt", "activeDeviceId is not a valid deviceId"
        if normalized not in devices:
            return None, "corrupt", "activeDeviceId is not present in devices"
        active = normalized
    updated = raw.get("updatedAt")
    return {
        "version": REGISTRY_VERSION,
        "activeDeviceId": active,
        "devices": devices,
        "updatedAt": updated if isinstance(updated, str) else None,
    }, "ok", ""


def read_registry(paths=None):
    paths = paths or resolve_shared_paths()
    file = paths["config_file"]
    try:
        text = file.read_text(encoding="utf-8")
    except FileNotFoundError:
        return {"status": "missing", "config": None, "path": str(file)}
    except OSError as error:
        return {"status": "io-error", "config": None, "error": str(error), "path": str(file)}
    try:
        parsed = json.loads(text)
    except ValueError as error:
        return {"status": "corrupt", "config": None, "error": f"invalid JSON: {error}", "path": str(file)}
    config, status, error = validate_registry(parsed)
    return {"status": status, "config": config, "error": error, "path": str(file)}


def registry_to_json(config) -> str:
    validated, status, error = validate_registry({**config, "version": REGISTRY_VERSION})
    if status != "ok":
        raise ValueError(error)
    return json.dumps(validated, ensure_ascii=False, indent=2) + "\n"


def _read_lock_info(path: Path):
    try:
        info = json.loads(path.read_text(encoding="utf-8"))
        return info if isinstance(info, dict) else None
    except Exception:
        return None


def _reclaim_stale_lock(lock_file: Path, stale_ms, now, expected_nonce, reclaim_nonce) -> bool:
    """Reclaim an expired lock only after re-checking its identity under a short guard.

    Mirrors packages/shared/src/registry.mjs reclaimStaleLock. The guard prevents
    two reclaimers from deleting each other's freshly acquired lock; release only
    removes the guard when its nonce is still ours.
    """
    guard_file = lock_file.with_name(lock_file.name + ".reclaim")
    try:
        fd = os.open(str(guard_file), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            os.write(fd, json.dumps({
                "version": LOCK_VERSION,
                "pid": os.getpid(),
                "nonce": reclaim_nonce,
                "acquiredAt": iso_ms(now),
                "expiresAt": now + 10_000,
            }).encode("utf-8"))
            os.fsync(fd)
        finally:
            os.close(fd)
    except FileExistsError:
        try:
            info = _read_lock_info(guard_file)
            age = now - guard_file.stat().st_mtime * 1000
            if (info and isinstance(info.get("expiresAt"), (int, float)) and info["expiresAt"] <= now) or age > 30_000:
                try:
                    guard_file.unlink()
                except OSError:
                    pass
        except OSError:
            pass
        return False
    except OSError:
        return False
    try:
        try:
            stat = lock_file.stat()
            info = _read_lock_info(lock_file)
        except OSError:
            return False
        stale = (
            (info and isinstance(info.get("expiresAt"), (int, float)) and info["expiresAt"] <= now)
            or (now - stat.st_mtime * 1000 > stale_ms)
        )
        if not stale:
            return False
        if expected_nonce:
            if not info or info.get("nonce") != expected_nonce:
                return False
        elif info:
            return False
        try:
            lock_file.unlink()
        except OSError:
            return False
        return True
    finally:
        current = _read_lock_info(guard_file)
        if current and current.get("nonce") == reclaim_nonce:
            try:
                guard_file.unlink()
            except OSError:
                pass


@contextmanager
def _reclaim_guard(lock_file: Path, timeout_ms=2000):
    """Short-lived guard shared by release and stale reclaim (same file as JS)."""
    guard_file = lock_file.with_name(lock_file.name + ".reclaim")
    nonce = secrets.token_hex(6)
    started = time.time() * 1000
    while True:
        now = int(time.time() * 1000)
        try:
            fd = os.open(str(guard_file), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            try:
                os.write(fd, json.dumps({
                    "version": LOCK_VERSION,
                    "pid": os.getpid(),
                    "nonce": nonce,
                    "acquiredAt": iso_ms(now),
                    "expiresAt": now + 5000,
                }).encode("utf-8"))
            finally:
                os.close(fd)
            break
        except FileExistsError:
            try:
                info = _read_lock_info(guard_file)
                age = now - guard_file.stat().st_mtime * 1000
                if (info and isinstance(info.get("expiresAt"), (int, float)) and info["expiresAt"] <= now) or age > 30_000:
                    try:
                        guard_file.unlink()
                    except OSError:
                        pass
            except OSError:
                pass
            if time.time() * 1000 - started > timeout_ms:
                raise TimeoutError("reclaim guard timeout")
            time.sleep(0.005)
    try:
        yield nonce
    finally:
        current = _read_lock_info(guard_file)
        if current and current.get("nonce") == nonce:
            try:
                guard_file.unlink()
            except OSError:
                pass


@contextmanager
def file_lock(lock_file: Path, lease_ms=DEFAULT_LOCK_LEASE_MS, timeout_ms=DEFAULT_LOCK_TIMEOUT_MS,
              owner=None, stale_ms=None):
    """Same protocol as registry.mjs withLock (O_EXCL + JSON nonce lease)."""
    ensure_private_dir(lock_file.parent)
    stale_ms = stale_ms or lease_ms
    owner = owner or current_owner()
    nonce = secrets.token_hex(12)
    started = time.time() * 1000
    acquired = False
    while True:
        now = int(time.time() * 1000)
        payload = json.dumps({
            "version": LOCK_VERSION,
            "pid": os.getpid(),
            "hostname": socket.gethostname(),
            "owner": owner,
            "nonce": nonce,
            "acquiredAt": iso_ms(now),
            "expiresAt": now + lease_ms,
        })
        try:
            fd = os.open(str(lock_file), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            try:
                os.write(fd, payload.encode("utf-8"))
                os.fsync(fd)
            finally:
                os.close(fd)
            acquired = True
            break
        except FileExistsError:
            info = _read_lock_info(lock_file)
            try:
                mtime = lock_file.stat().st_mtime * 1000
            except OSError:
                mtime = now
            expires = None
            if info and isinstance(info.get("expiresAt"), (int, float)):
                expires = info["expiresAt"]
            if (expires is not None and expires <= now) or (now - mtime > stale_ms):
                _reclaim_stale_lock(
                    lock_file,
                    stale_ms,
                    now,
                    info.get("nonce") if isinstance(info, dict) else "",
                    nonce,
                )
                continue
            if time.time() * 1000 - started > timeout_ms:
                raise TimeoutError(f"config lock timeout: {lock_file}")
            time.sleep(0.03)
    def release():
        try:
            with _reclaim_guard(lock_file):
                current = _read_lock_info(lock_file)
                if not current or current.get("nonce") != nonce:
                    return
                lock_file.unlink()
        except (OSError, TimeoutError):
            pass
    try:
        yield {"nonce": nonce, "release": release}
    finally:
        if acquired:
            release()


def _pending_validate(raw):
    if not isinstance(raw, dict):
        return "pending record must be an object"
    if raw.get("version") != PENDING_VERSION:
        return f"unsupported pending version: {raw.get('version')}"
    if not _TX_RE.match(str(raw.get("txId", ""))):
        return "invalid txId"
    if not isinstance(raw.get("nonce"), (str, int)):
        return "invalid nonce"
    device_id = normalize_device_id(raw.get("deviceId"))
    if not device_id or device_id != raw.get("deviceId"):
        return "invalid deviceId"
    if raw.get("phase") not in PENDING_PHASES:
        return f"invalid phase: {raw.get('phase')}"
    if raw.get("operation") not in PENDING_OPERATIONS:
        return f"invalid operation: {raw.get('operation')}"
    action = raw.get("tokenAction")
    if action is not None and action not in TOKEN_ACTIONS:
        return f"invalid tokenAction: {action}"
    token = raw.get("token")
    if token is not None:
        ok, result = validate_token(str(token))
        if not ok:
            return f"invalid pending token: {result}"
    return ""


def pending_path(tx_id: str, paths=None) -> Path:
    paths = paths or resolve_shared_paths()
    if not _TX_RE.match(str(tx_id or "")):
        raise ValueError("invalid transaction id")
    return paths["pending_dir"] / f"{tx_id}.json"


def read_pending_file(path: Path):
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except Exception as error:
        return {"ok": False, "error": str(error), "file": str(path)}
    error = _pending_validate(raw)
    if error:
        return {"ok": False, "error": error, "file": str(path)}
    return {"ok": True, "pending": raw, "file": str(path)}


def list_pending(paths=None):
    paths = paths or resolve_shared_paths()
    entries = []
    errors = []
    directory = paths["pending_dir"]
    try:
        names = sorted(name for name in os.listdir(directory) if name.endswith(".json"))
    except FileNotFoundError:
        return entries, errors
    except OSError as error:
        return entries, [{"error": str(error)}]
    for name in names:
        result = read_pending_file(directory / name)
        if result["ok"]:
            entries.append(result["pending"])
        else:
            errors.append({"file": name, "error": result["error"]})
    return entries, errors


def write_pending(record, paths=None):
    paths = paths or resolve_shared_paths()
    error = _pending_validate(record)
    if error:
        raise ValueError(error)
    directory = paths["pending_dir"]
    ensure_private_dir(directory)
    if record.get("phase") != "committed":
        for name in os.listdir(directory):
            if not name.endswith(".json") or name == f"{record['txId']}.json":
                continue
            other = read_pending_file(directory / name)
            if not other["ok"]:
                continue
            pending = other["pending"]
            if pending.get("deviceId") == record["deviceId"] and pending.get("phase") != "committed":
                raise RuntimeError(f"device {record['deviceId']} already has an incomplete transaction {pending.get('txId')}")
    write_file_atomic(directory / f"{record['txId']}.json", json.dumps(record, ensure_ascii=False, indent=2) + "\n")
    return record


def remove_pending(tx_id: str, paths=None) -> bool:
    try:
        pending_path(tx_id, paths).unlink()
        return True
    except (OSError, ValueError):
        return False


def build_pending_record(device_id, operation, token_action=None, device_url="", token="",
                         owner=None, lease_ms=5 * 60 * 1000, now_ms=None, tx_id=None):
    normalized = normalize_device_id(device_id)
    if not normalized:
        raise ValueError("invalid deviceId")
    if operation not in PENDING_OPERATIONS:
        raise ValueError("invalid operation")
    if token_action is not None and token_action not in TOKEN_ACTIONS:
        raise ValueError("invalid tokenAction")
    ok, result = validate_token(token)
    if not ok:
        raise ValueError(result)
    now_ms = now_ms or int(time.time() * 1000)
    record = {
        "version": PENDING_VERSION,
        "txId": tx_id or secrets.token_hex(12),
        "nonce": secrets.token_hex(12),
        "deviceId": normalized,
        "deviceUrl": normalize_device_url(device_url) if device_url else "",
        "operation": operation,
        "phase": "intent",
        "token": token,
        "owner": owner or current_owner(),
        "createdAt": iso_ms(now_ms),
        "updatedAt": iso_ms(now_ms),
        "leaseUntil": iso_ms(now_ms + lease_ms),
    }
    if token_action is not None:
        record["tokenAction"] = token_action
    return record


def update_pending(tx_id: str, patch, paths=None):
    paths = paths or resolve_shared_paths()
    with file_lock(paths["lock_file"]):
        path = pending_path(tx_id, paths)
        current = read_pending_file(path)
        if not current["ok"]:
            raise FileNotFoundError("pending transaction not found")
        record = {**current["pending"], **patch, "version": PENDING_VERSION, "txId": tx_id, "updatedAt": iso_ms()}
        if "leaseMs" in patch:
            record["leaseUntil"] = iso_ms(int(time.time() * 1000) + int(patch["leaseMs"]))
            record.pop("leaseMs", None)
        write_pending(record, paths)
        return record


def get_active_device(registry_result):
    if not registry_result or registry_result.get("status") != "ok":
        return None
    config = registry_result["config"]
    active = config.get("activeDeviceId")
    if not active:
        return None
    entry = config["devices"].get(active)
    if not entry:
        return None
    return {
        "deviceId": active,
        "deviceUrl": entry["deviceUrl"],
        "token": entry.get("token", ""),
        "firmware": entry.get("firmware", ""),
    }


def describe_shared_config(paths=None, env=None):
    env = os.environ if env is None else env
    paths = paths or resolve_shared_paths(env)
    registry = read_registry(paths)
    override = inspect_env_override(env)
    effective = load_active_device_config(env, paths)
    registry_active = get_active_device(registry)
    devices = []
    if registry["status"] == "ok":
        config = registry["config"]
        for device_id, entry in config["devices"].items():
            devices.append({
                "deviceId": device_id,
                "deviceUrl": entry["deviceUrl"],
                "firmware": entry.get("firmware", ""),
                "lastSeenAt": entry.get("lastSeenAt", ""),
                "hasToken": bool(entry.get("token")),
                "active": config["activeDeviceId"] == device_id,
            })
    return {
        "status": registry["status"],
        "error": registry.get("error", ""),
        "path": str(paths["config_file"]),
        "activeDeviceId": registry["config"]["activeDeviceId"] if registry["status"] == "ok" else "",
        "active": (
            {
                "deviceId": effective.get("deviceId"),
                "deviceUrl": effective["deviceUrl"],
                "firmware": effective.get("firmware", ""),
                "hasToken": bool(effective.get("token")),
                "source": "env" if effective.get("override") else "registry",
            }
            if effective else None
        ),
        "registryActive": (
            {
                "deviceId": registry_active["deviceId"],
                "deviceUrl": registry_active["deviceUrl"],
                "firmware": registry_active.get("firmware", ""),
                "hasToken": bool(registry_active.get("token")),
            }
            if registry_active else None
        ),
        "override": override,
        "devices": devices,
        "configVersion": registry["config"]["version"] if registry["status"] == "ok" else None,
    }


def _analyze_env_override(env):
    url_raw = str(env.get("AGENT_NOTICE_DEVICE_URL") or "").strip()
    token_defined = "AGENT_NOTICE_TOKEN" in env and env.get("AGENT_NOTICE_TOKEN") is not None
    token_raw = str(env.get("AGENT_NOTICE_TOKEN") or "").strip() if token_defined else ""
    has_url = bool(url_raw)
    has_token = bool(token_raw)
    if has_url and token_defined:
        try:
            device_url = normalize_device_url(url_raw)
        except Exception:
            return {
                "mode": "incomplete", "kind": "invalid-url", "deviceUrl": "", "token": "",
                "hasToken": has_token, "reason": "AGENT_NOTICE_DEVICE_URL is not a valid device URL",
            }
        token_ok, token_result = validate_token(token_raw)
        if not token_ok:
            return {
                "mode": "incomplete", "kind": "invalid-token", "deviceUrl": device_url, "token": "",
                "hasToken": has_token, "reason": token_result,
            }
        return {"mode": "complete", "kind": "complete", "deviceUrl": device_url, "token": token_raw,
                "hasToken": has_token, "reason": ""}
    if has_url:
        device_url = ""
        try:
            device_url = normalize_device_url(url_raw)
        except Exception:
            pass
        return {
            "mode": "incomplete", "kind": "url-only", "deviceUrl": device_url, "token": "",
            "hasToken": False,
            "reason": "AGENT_NOTICE_DEVICE_URL is set but AGENT_NOTICE_TOKEN is not; complete URL+token binding is required",
        }
    if token_defined and has_token:
        return {
            "mode": "incomplete", "kind": "token-only", "deviceUrl": "", "token": "",
            "hasToken": True,
            "reason": "AGENT_NOTICE_TOKEN is set without AGENT_NOTICE_DEVICE_URL; the URL must be given explicitly",
        }
    return {"mode": "none", "kind": "none", "deviceUrl": "", "token": "", "hasToken": False, "reason": ""}


def inspect_env_override(env=None):
    """UI/health/CLI summary; never contains the token value."""
    env = os.environ if env is None else env
    result = _analyze_env_override(env)
    return {
        "mode": result["mode"],
        "kind": result["kind"],
        "active": result["mode"] == "complete",
        "source": "env" if result["mode"] == "complete" else "",
        "deviceUrl": result["deviceUrl"],
        "hasToken": result["hasToken"],
        "reason": result["reason"],
    }


def load_active_device_config(env=None, paths=None):
    """Host read path: complete env binding or shared active device; never mixes tokens."""
    env = os.environ if env is None else env
    paths = paths or resolve_shared_paths(env)
    override = _analyze_env_override(env)
    if override["mode"] == "complete":
        return {
            "deviceUrl": override["deviceUrl"],
            "token": override["token"],
            "deviceId": None,
            "firmware": "",
            "source": "env",
            "override": True,
        }
    if override["mode"] == "incomplete":
        return None
    registry = read_registry(paths)
    active = get_active_device(registry)
    return active


def detect_local_setup_support(env=None):
    """Detect environments where browser, USB, and the shared home are not co-located."""
    env = os.environ if env is None else env
    if env.get("WSL_DISTRO_NAME") or env.get("WSL_INTEROP"):
        return {"ok": False, "reason": "WSL2 does not share the Windows user profile, USB, and system browser with this host process"}
    if env.get("SSH_CONNECTION") or env.get("SSH_CLIENT"):
        return {"ok": False, "reason": "SSH remote session: the browser and USB device are not on this machine"}
    if env.get("TERMUX_VERSION") or "com.termux" in str(env.get("PREFIX") or ""):
        return {"ok": False, "reason": "Termux is not a supported host for the shared local device-config flow"}
    if env.get("container") or os.path.exists("/.dockerenv"):
        return {"ok": False, "reason": "container runtime: the browser and USB device are not on the same side as the process"}
    try:
        cgroup = Path("/proc/1/cgroup").read_text(encoding="utf-8")
        if any(marker in cgroup for marker in ("docker", "containerd", "lxc")):
            return {"ok": False, "reason": "container runtime detected via /proc/1/cgroup"}
    except OSError:
        pass
    return {"ok": True, "reason": ""}


def commit_pending(tx_id: str, mutator, paths=None):
    paths = paths or resolve_shared_paths()
    with file_lock(paths["lock_file"], lease_ms=30_000, timeout_ms=5_000):
        path = pending_path(tx_id, paths)
        current = read_pending_file(path)
        if not current["ok"]:
            raise FileNotFoundError("pending transaction not found")
        registry = read_registry(paths)
        if registry["status"] in ("corrupt", "unsupported-version", "io-error"):
            raise ValueError(f"shared device config is {registry['status']}")
        draft = json.loads(json.dumps(registry["config"])) if registry["status"] == "ok" else _empty_registry()
        mutator(draft, current["pending"])
        draft["updatedAt"] = iso_ms()
        validated, status, error = validate_registry({**draft, "version": REGISTRY_VERSION})
        if status != "ok":
            raise ValueError(f"refusing to write invalid registry: {error}")
        write_file_atomic(paths["config_file"], json.dumps(validated, ensure_ascii=False, indent=2) + "\n")
        try:
            write_file_atomic(path, json.dumps({**current["pending"], "phase": "committed", "updatedAt": iso_ms()},
                                               ensure_ascii=False, indent=2) + "\n")
        except OSError:
            pass
        try:
            path.unlink()
        except OSError:
            pass
        return validated, current["pending"]


def write_registry(config, paths=None):
    paths = paths or resolve_shared_paths()
    validated, status, error = validate_registry({**config, "version": REGISTRY_VERSION})
    if status != "ok":
        raise ValueError(error)
    write_file_atomic(paths["config_file"], json.dumps(validated, ensure_ascii=False, indent=2) + "\n")
    return validated


def file_sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


# ------------------------------------------------------- device auth issues
ISSUE_VERSION = 1
ISSUE_MIN_INTERVAL_MS = 10 * 60 * 1000


def device_issue_path(paths=None):
    paths = paths or resolve_shared_paths()
    return paths["state_dir"] / "device-issues.json"


def _read_issue_file(paths):
    try:
        parsed = json.loads(device_issue_path(paths).read_text(encoding="utf-8"))
        issue = parsed.get("issue") if isinstance(parsed, dict) else None
        return issue if isinstance(issue, dict) else None
    except Exception:
        return None


def read_device_issue(paths=None, env=None):
    return _read_issue_file(paths or resolve_shared_paths(env))


def format_device_issue(issue):
    if not issue:
        return ""
    where = issue.get("deviceId") or issue.get("deviceUrl") or "(unknown device)"
    status = f" HTTP {issue.get('status')}" if issue.get("status") else ""
    if issue.get("kind") == "token-invalid":
        return (
            f"设备 token 无效（token-invalid{status}）：{where} 拒绝了本地 token。"
            "配置未清除；请打开 AI Passport 配网页重新输入 token，或连接 USB 重新生成/清除 token。"
        )
    return f"设备问题（{issue.get('kind', 'unknown')}{status}）：{where}。请打开 AI Passport 配网页检查配对。"


def record_device_issue(kind="token-invalid", device_id="", device_url="", status=0,
                        host="", paths=None, env=None, now_ms=None, min_interval_ms=ISSUE_MIN_INTERVAL_MS):
    paths = paths or resolve_shared_paths(env)
    now_ms = now_ms or int(time.time() * 1000)
    with file_lock(paths["lock_file"]):
        previous = _read_issue_file(paths)
        same = bool(previous and previous.get("kind") == kind and (previous.get("deviceId") or "") == (device_id or ""))
        if same:
            try:
                last = datetime.fromisoformat(str(previous.get("lastReportedAt", "")).replace("Z", "+00:00")).timestamp() * 1000
            except Exception:
                last = 0
            if now_ms - last < min_interval_ms:
                return {"recorded": False, "issue": previous}
        issue = {
            "kind": kind,
            "deviceId": device_id or "",
            "deviceUrl": device_url or "",
            "status": int(status or 0),
            "host": host or "",
            "firstSeenAt": previous.get("firstSeenAt") if same else iso_ms(now_ms),
            "lastSeenAt": iso_ms(now_ms),
            "lastReportedAt": iso_ms(now_ms),
        }
        ensure_private_dir(device_issue_path(paths).parent)
        write_file_atomic(device_issue_path(paths), json.dumps({
            "version": ISSUE_VERSION,
            "updatedAt": iso_ms(now_ms),
            "issue": issue,
        }, ensure_ascii=False, indent=2) + "\n")
        return {"recorded": True, "issue": issue}


def clear_device_issue(device_id="", paths=None, env=None):
    paths = paths or resolve_shared_paths(env)
    with file_lock(paths["lock_file"]):
        current = _read_issue_file(paths)
        if not current:
            return False
        if device_id and current.get("deviceId") and current.get("deviceId") != device_id:
            return False
        try:
            device_issue_path(paths).unlink()
        except OSError:
            pass
        return True


def handle_push_result(config, result, host="hermes", paths=None, env=None,
                       now_ms=None, min_interval_ms=ISSUE_MIN_INTERVAL_MS):
    """Record 401 once per interval and clear on success; never touches the config."""
    if not isinstance(result, dict) or result.get("skipped"):
        return {"handled": False}
    if result.get("status") == 401:
        recorded = record_device_issue(
            "token-invalid",
            device_id=(config or {}).get("deviceId") or "",
            device_url=(config or {}).get("deviceUrl") or "",
            status=401,
            host=host,
            paths=paths,
            env=env,
            now_ms=now_ms,
            min_interval_ms=min_interval_ms,
        )
        return {"handled": True, **recorded}
    if result.get("ok"):
        return {"handled": True, "cleared": clear_device_issue((config or {}).get("deviceId") or "", paths, env)}
    return {"handled": False}
