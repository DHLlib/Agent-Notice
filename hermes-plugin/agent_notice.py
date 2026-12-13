"""Agent Notice plugin for Hermes.

Hermes plugin hooks are in-process Python callbacks. This module keeps a small
board state and pushes full snapshots to the AI Passport HTTP API every 5s.
"""

from __future__ import annotations

import json
import os
import socket
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.request import Request, urlopen

SESSION_LABEL_MAX = 11
PROJECT_LABEL_MAX = 14
HEARTBEAT_SECONDS = 5
SOURCE = "Hermes"

DEVICE_PORT = 8080
DEVICE_NAME = "AI Passport"
PROBE_TIMEOUT_SECONDS = 0.4
SCAN_WORKERS = 48
DISCOVERY_RETRY_SECONDS = 30


def _clean(value) -> str:
    if isinstance(value, (list, tuple)):
        return " ".join(_clean(item) for item in value if _clean(item))
    if isinstance(value, dict):
        return _clean(value.get("text") or value.get("content") or value.get("message") or "")
    return " ".join(str(value or "").split())


def _clamp(value, maximum: int) -> str:
    return "".join(list(_clean(value))[:maximum])


def _first(mapping: dict, *keys):
    for key in keys:
        value = mapping.get(key)
        if value not in (None, ""):
            return value
    return None


def _session_id(payload: dict) -> str:
    session = payload.get("session") if isinstance(payload.get("session"), dict) else {}
    value = _first(
        payload,
        "session_id",
        "sessionId",
        "session_key",
        "sessionKey",
        "conversation_id",
    ) or _first(session, "id", "session_id", "key")
    return str(value or "")


def _prompt(payload: dict) -> str:
    value = _first(payload, "prompt", "user_prompt", "userPrompt", "message", "input")
    if isinstance(value, list):
        users = []
        for item in value:
            if isinstance(item, dict) and str(item.get("role", "")).lower() == "user":
                users.append(item.get("content"))
        value = users[-1] if users else value
    return _clean(value)


def _project(payload: dict) -> str:
    session = payload.get("session") if isinstance(payload.get("session"), dict) else {}
    cwd = _first(payload, "cwd", "working_directory", "workingDirectory", "workspace_dir")
    if not cwd:
        cwd = _first(session, "cwd", "working_directory", "workspace_dir")
    if not cwd:
        return ""
    return _clamp(Path(str(cwd)).name, PROJECT_LABEL_MAX)


def _primary_ipv4() -> str:
    """Local address of the interface that would carry outbound traffic."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("8.8.8.8", 80))
        return sock.getsockname()[0]
    except OSError:
        return ""
    finally:
        sock.close()


def local_subnets() -> list:
    """Return the /24 prefixes of this host's usable IPv4 addresses.

    Loopback, APIPA and unspecified networks are skipped, matching the
    OpenClaw plugin's discovery so both adapters find the same device.
    """
    candidates = set()
    try:
        _hostname, _aliases, addresses = socket.gethostbyname_ex(socket.gethostname())
        candidates.update(addresses)
    except OSError:
        pass
    primary = _primary_ipv4()
    if primary:
        candidates.add(primary)

    subnets = set()
    for address in candidates:
        octets = address.split(".")
        if len(octets) != 4:
            continue
        try:
            values = [int(octet) for octet in octets]
        except ValueError:
            continue
        if any(value < 0 or value > 255 for value in values):
            continue
        if values[0] in (0, 127):
            continue
        if values[0] == 169 and values[1] == 254:
            continue
        subnets.add(".".join(str(value) for value in values[:3]))
    return sorted(subnets)


def probe_device(ip: str, timeout: float = PROBE_TIMEOUT_SECONDS):
    """Return the device base URL when ip answers with an AI Passport health reply."""
    try:
        with urlopen(f"http://{ip}:{DEVICE_PORT}/api/v1/health", timeout=timeout) as response:
            payload = json.loads(response.read(4096).decode("utf-8", "replace"))
    except Exception:
        return None
    if not isinstance(payload, dict) or payload.get("device") != DEVICE_NAME:
        return None
    return f"http://{ip}:{DEVICE_PORT}"


def discover_device(timeout: float = PROBE_TIMEOUT_SECONDS, workers: int = SCAN_WORKERS):
    hosts = [f"{subnet}.{host}" for subnet in local_subnets() for host in range(1, 255)]
    if not hosts:
        return None
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for result in pool.map(lambda host: probe_device(host, timeout), hosts):
            if result:
                return result
    return None


def write_device_config(config_path: Path, url: str, token: str = "") -> None:
    config_path.parent.mkdir(parents=True, exist_ok=True)
    temporary = config_path.with_name(f"{config_path.name}.tmp")
    temporary.write_text(
        json.dumps({"deviceUrl": url, "token": token}, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    os.replace(temporary, config_path)


class HermesBoard:
    def __init__(self):
        self.sessions = {}
        self.lock = threading.Lock()

    def apply(self, event: str, payload: dict) -> None:
        sid = _session_id(payload)
        if not sid:
            return
        with self.lock:
            if event == "end":
                self.sessions.pop(sid, None)
                return
            session = self.sessions.get(sid)
            if session is None:
                session = {
                    "id": sid,
                    "project": "未命名",
                    "session": "",
                    "labelSource": "",
                    "state": "idle",
                    "updatedAt": 0,
                }
                self.sessions[sid] = session

            project = _project(payload)
            if project:
                session["project"] = project

            title = _clamp(_first(payload, "session_title", "sessionTitle", "title"), SESSION_LABEL_MAX)
            prompt = _clamp(_prompt(payload), SESSION_LABEL_MAX)
            if title:
                session["session"] = title
                session["labelSource"] = "title"
            elif prompt and (not session["labelSource"] or session["labelSource"] == "id"):
                session["session"] = prompt
                session["labelSource"] = "prompt"

            if not session["session"]:
                session["session"] = f"#{sid[:8]}"
                session["labelSource"] = "id"

            if event == "start":
                session["state"] = "idle"
            elif event == "running":
                session["state"] = "running"
            elif event == "done":
                session["state"] = "error" if payload.get("success") is False else "done"
            elif event == "error":
                session["state"] = "error"
            session["updatedAt"] = int(time.time() * 1000)

    def snapshot(self) -> dict:
        with self.lock:
            sessions = [
                {k: v for k, v in session.items() if k != "labelSource"}
                for session in self.sessions.values()
                if session["state"] != "idle"
            ]
        counts = {"running": 0, "done": 0, "error": 0, "idle": 0}
        for session in sessions:
            if session["state"] in counts:
                counts[session["state"]] += 1
        return {"source": SOURCE, "sessions": sessions, "counts": counts}


class HermesRuntime:
    def __init__(self):
        self.home = Path(os.environ.get("HERMES_HOME", Path.home() / ".hermes"))
        self.config_path = self.home / "agent-notice.json"
        self.board = HermesBoard()
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._heartbeat, daemon=True)
        self._thread.start()

    def _config(self):
        # An explicit environment override wins over the config file, so a user
        # can point the plugin at a device without touching disk.
        env_url = os.environ.get("AGENT_NOTICE_DEVICE_URL", "").strip().rstrip("/")
        if env_url:
            return {"url": env_url, "token": os.environ.get("AGENT_NOTICE_TOKEN", "").strip()}
        try:
            config = json.loads(self.config_path.read_text(encoding="utf-8"))
        except Exception:
            return None
        url = str(config.get("deviceUrl") or "").rstrip("/")
        if not url:
            return None
        return {"url": url, "token": str(config.get("token") or "")}

    def _discover(self) -> bool:
        url = discover_device()
        if not url:
            return False
        write_device_config(self.config_path, url)
        return True

    def _push(self) -> None:
        config = self._config()
        if not config:
            return
        body = json.dumps({"kind": "session-board", **self.board.snapshot()}).encode("utf-8")
        headers = {"Content-Type": "application/json"}
        if config["token"]:
            headers["X-Passport-Token"] = config["token"]
        try:
            request = Request(f"{config['url']}/api/v1/sessions", data=body, headers=headers, method="POST")
            with urlopen(request, timeout=2):
                pass
        except Exception:
            # Hooks must never block or crash Hermes because the device is offline.
            pass

    def _heartbeat(self) -> None:
        next_discovery = 0.0
        while not self._stop.wait(HEARTBEAT_SECONDS):
            # Without a usable address, try to find the device on the LAN instead
            # of idling forever; a failed model/device probe must never raise.
            if self._config() is None:
                now = time.monotonic()
                if now >= next_discovery:
                    next_discovery = now + DISCOVERY_RETRY_SECONDS
                    try:
                        self._discover()
                    except Exception:
                        pass
                continue
            self._push()

    def event(self, name: str, **payload) -> None:
        self.board.apply(name, payload)


def register(ctx):
    runtime = HermesRuntime()
    ctx.register_hook("on_session_start", lambda **kw: runtime.event("start", **kw))
    ctx.register_hook("pre_llm_call", lambda **kw: runtime.event("running", **kw))
    ctx.register_hook("post_llm_call", lambda **kw: runtime.event("done", **kw))
    ctx.register_hook("on_session_end", lambda **kw: runtime.event("end", **kw))
