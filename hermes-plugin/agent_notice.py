"""Agent Notice plugin for Hermes.

Hermes plugin hooks are in-process Python callbacks. This module keeps a small
board state and pushes full snapshots to the AI Passport HTTP API every 5s.
"""

from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path
from urllib.request import Request, urlopen

SESSION_LABEL_MAX = 11
PROJECT_LABEL_MAX = 14
HEARTBEAT_SECONDS = 5
SOURCE = "Hermes"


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
        try:
            config = json.loads(self.config_path.read_text(encoding="utf-8"))
        except Exception:
            return None
        url = str(config.get("deviceUrl") or "").rstrip("/")
        if not url:
            return None
        return {"url": url, "token": str(config.get("token") or "")}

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
        while not self._stop.wait(HEARTBEAT_SECONDS):
            self._push()

    def event(self, name: str, **payload) -> None:
        self.board.apply(name, payload)


def register(ctx):
    runtime = HermesRuntime()
    ctx.register_hook("on_session_start", lambda **kw: runtime.event("start", **kw))
    ctx.register_hook("pre_llm_call", lambda **kw: runtime.event("running", **kw))
    ctx.register_hook("post_llm_call", lambda **kw: runtime.event("done", **kw))
    ctx.register_hook("on_session_end", lambda **kw: runtime.event("end", **kw))
