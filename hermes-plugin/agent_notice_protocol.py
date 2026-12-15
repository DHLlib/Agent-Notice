"""Device HTTP protocol helpers shared by the Hermes plugin and setup server.

These mirror packages/shared/src/protocol.mjs:
  GET  /api/v1/health   unauthenticated capability fields
  GET  /api/v1/auth     read-only token check (200/401/503/404)
  POST /api/v1/notify   202 only means queued
  POST /api/v1/sessions session board
The classification strings are part of the JS/Python parity contract.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone

DEVICE_NAME = "AI Passport"
SUPPORTED_API_VERSION = 2
HEALTH_PATH = "/api/v1/health"
AUTH_PATH = "/api/v1/auth"
NOTIFY_PATH = "/api/v1/notify"
DEFAULT_TIMEOUT = 2.0


def iso_now(ms=None) -> str:
    if ms is None:
        return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def normalize_device_url(value) -> str:
    raw = str(value or "").strip()
    if not raw:
        raise ValueError("device URL is required")
    if "://" not in raw:
        raw = "http://" + raw
    parsed = urllib.parse.urlsplit(raw)
    if parsed.scheme not in ("http", "https"):
        raise ValueError("device URL must start with http:// or https://")
    if not parsed.hostname:
        raise ValueError("device URL is missing a host")
    if parsed.scheme == "http" and not parsed.port:
        port = 8080
    elif parsed.port:
        port = parsed.port
    else:
        port = 8080
    host = parsed.hostname
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    if parsed.username or parsed.password:
        # Credentials in URLs are not part of the device protocol.
        raise ValueError("device URL must not contain credentials")
    path = parsed.path.rstrip("/")
    return f"{parsed.scheme}://{host}:{port}{path}"


def parse_health(payload):
    """Return parsed capability info; unknown/incomplete firmware is unsupported."""
    if not isinstance(payload, dict):
        return {"ok": False, "kind": "invalid-response", "device": ""}
    device = payload.get("device") if isinstance(payload.get("device"), str) else ""
    if device != DEVICE_NAME:
        return {"ok": False, "kind": "not-a-passport", "device": device}
    try:
        api_version = int(payload.get("apiVersion"))
    except (TypeError, ValueError):
        return {
            "ok": False,
            "kind": "firmware-unsupported",
            "device": device,
            "firmware": payload.get("firmware") or "",
            "reason": "missing apiVersion",
        }
    if api_version != SUPPORTED_API_VERSION:
        return {
            "ok": False,
            "kind": "firmware-unsupported",
            "device": device,
            "firmware": payload.get("firmware") or "",
            "apiVersion": api_version,
            "reason": f"unsupported apiVersion {payload.get('apiVersion')}",
        }
    device_id = payload.get("deviceId")
    if not isinstance(device_id, str) or not device_id.strip():
        return {
            "ok": False,
            "kind": "firmware-unsupported",
            "device": device,
            "firmware": payload.get("firmware") or "",
            "apiVersion": api_version,
            "reason": "missing deviceId",
        }
    token_state = payload.get("tokenState")
    if token_state not in ("none", "set", "error"):
        return {
            "ok": False,
            "kind": "firmware-unsupported",
            "device": device,
            "firmware": payload.get("firmware") or "",
            "apiVersion": api_version,
            "reason": "missing tokenState",
        }
    if not isinstance(payload.get("tokenRequired"), bool):
        return {
            "ok": False,
            "kind": "firmware-unsupported",
            "device": device,
            "firmware": payload.get("firmware") or "",
            "apiVersion": api_version,
            "reason": "missing tokenRequired",
        }
    return {
        "ok": True,
        "kind": "ok",
        "device": device,
        "apiVersion": api_version,
        "deviceId": device_id,
        "tokenState": token_state,
        "tokenRequired": payload.get("tokenRequired"),
        "firmware": payload.get("firmware") if isinstance(payload.get("firmware"), str) else "",
    }


def _request(url, method="GET", token="", body=None, timeout=DEFAULT_TIMEOUT, headers=None):
    request_headers = dict(headers or {})
    if token:
        request_headers["X-Passport-Token"] = token
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        request_headers.setdefault("Content-Type", "application/json")
    request = urllib.request.Request(url, data=data, headers=request_headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            text = response.read().decode("utf-8", "replace")
            return {"ok": 200 <= response.status < 300, "status": response.status, "body": text}
    except urllib.error.HTTPError as error:
        try:
            text = error.read().decode("utf-8", "replace")
        except Exception:
            text = ""
        return {"ok": False, "status": error.code, "body": text}
    except Exception as error:  # network errors, timeouts, malformed URLs
        return {"ok": False, "status": None, "error": str(error)}


def probe_health(device_url, token="", timeout=DEFAULT_TIMEOUT):
    result = _request(f"{device_url}{HEALTH_PATH}", token=token, timeout=timeout)
    if result["status"] is not None:
        try:
            result["json"] = json.loads(result["body"]) if result["body"] else None
        except ValueError:
            result["json"] = None
    return result


def check_auth(device_url, token, timeout=DEFAULT_TIMEOUT):
    result = _request(f"{device_url}{AUTH_PATH}", token=token, timeout=timeout)
    status = result["status"]
    if status is None:
        return {"ok": False, "kind": "unreachable", "error": result.get("error", "request failed")}
    if status == 200:
        return {"ok": True, "kind": "ok", "status": 200}
    if status == 401:
        return {"ok": False, "kind": "unauthorized", "status": 401}
    if status == 503:
        return {"ok": False, "kind": "storage-error", "status": 503}
    if status in (404, 405, 501):
        return {"ok": False, "kind": "unsupported", "status": status}
    return {"ok": False, "kind": "http-error", "status": status}


def send_test_notification(device_url, token="", title="AI Passport", summary="Pairing succeeded.", timeout=3.0):
    payload = {
        "v": 1,
        "id": str(uuid.uuid4()),
        "event": "agent.task.completed",
        "status": "success",
        "title": str(title),
        "summary": str(summary),
        "completed_at": iso_now(),
    }
    result = _request(f"{device_url}{NOTIFY_PATH}", method="POST", token=token, body=payload, timeout=timeout)
    status = result["status"]
    if status is None:
        return {"attempted": True, "accepted": False, "kind": "unreachable", "error": result.get("error", "request failed")}
    if status in (200, 202):
        return {"attempted": True, "accepted": True, "kind": "queued", "status": status}
    if status == 503:
        return {"attempted": True, "accepted": False, "kind": "queue-full", "status": 503}
    if status == 401:
        return {"attempted": True, "accepted": False, "kind": "unauthorized", "status": 401}
    return {"attempted": True, "accepted": False, "kind": "http-error", "status": status}


def push_board(device_url, token, source, sessions, counts, timeout=2.0):
    payload = {"kind": "session-board", "source": source, "sessions": sessions, "counts": counts}
    return _request(f"{device_url}/api/v1/sessions", method="POST", token=token, body=payload, timeout=timeout)


def summarize_test(test):
    if not test:
        return None
    return {
        "attempted": bool(test.get("attempted")),
        "accepted": bool(test.get("accepted")),
        "kind": test.get("kind", ""),
        "status": test.get("status"),
    }
