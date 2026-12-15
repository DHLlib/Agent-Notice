#!/usr/bin/env python3
"""Python stdlib setup-server for the Hermes Agent Notice plugin.

Protocol-compatible with packages/shared/src/setup-server.mjs and serves the
same generated page (hermes-plugin/setup-page). It deliberately does not use
Node: Hermes plugins are Python-first and Node is not a documented plugin
runtime. Native Windows Hermes is Tier 1; WSL2/Docker/Termux/remote Gateway
are explicitly unsupported for this shared local flow.
"""

from __future__ import annotations

import argparse
import hmac
import ipaddress
import json
import os
import re
import secrets
import signal
import subprocess
import sys
import threading
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

try:
    from .agent_notice import candidate_hosts, local_subnets
    from .agent_notice_migration import (
        confirm_migration_candidate,
        dismiss_migration_candidate,
        migration_summary,
        run_migration,
    )
    from .agent_notice_protocol import (
        DEVICE_NAME,
        check_auth,
        iso_now,
        normalize_device_url,
        parse_health,
        probe_health,
        send_test_notification,
        summarize_test,
    )
    from .agent_notice_store import (
        build_pending_record,
        clear_device_issue,
        commit_pending,
        describe_shared_config,
        detect_local_setup_support,
        ensure_private_dir,
        file_lock,
        generate_token,
        list_pending,
        load_active_device_config,
        normalize_device_id,
        pending_path,
        read_pending_file,
        read_registry,
        read_device_issue,
        remove_pending,
        resolve_shared_paths,
        update_pending,
        validate_registry,
        validate_token,
        write_file_atomic,
        write_pending,
    )
except ImportError:
    from agent_notice import candidate_hosts, local_subnets
    from agent_notice_migration import (
        confirm_migration_candidate,
        dismiss_migration_candidate,
        migration_summary,
        run_migration,
    )
    from agent_notice_protocol import (
        DEVICE_NAME,
        check_auth,
        iso_now,
        normalize_device_url,
        parse_health,
        probe_health,
        send_test_notification,
        summarize_test,
    )
    from agent_notice_store import (
        build_pending_record,
        clear_device_issue,
        commit_pending,
        describe_shared_config,
        detect_local_setup_support,
        ensure_private_dir,
        file_lock,
        generate_token,
        list_pending,
        load_active_device_config,
        normalize_device_id,
        pending_path,
        read_pending_file,
        read_registry,
        read_device_issue,
        remove_pending,
        resolve_shared_paths,
        update_pending,
        validate_registry,
        validate_token,
        write_file_atomic,
        write_pending,
    )

SETUP_PROTOCOL_VERSION = 2
SETUP_API_PATHS = {
    "health": "/passport/api/health",
    "config": "/passport/api/config",
    "scan": "/passport/api/scan",
    "pair": "/passport/api/pair",
    "provisionIntent": "/passport/api/provision/intent",
    "provisionComplete": "/passport/api/provision/complete",
    "provisionCancel": "/passport/api/provision/cancel",
    "tokenReveal": "/passport/api/token/reveal",
    "migrationConfirm": "/passport/api/migration/confirm",
    "migrationDismiss": "/passport/api/migration/dismiss",
    "test": "/passport/api/test",
    "close": "/passport/api/close",
}
PAIRING_STATES = {
    "unconfigured", "resolving", "device-offline", "auth-ok", "token-required",
    "token-invalid", "device-open", "ambiguous", "config-corrupt",
    "token-storage-error", "firmware-unsupported", "pending", "migration",
}
CAPABILITY_HEADER = "X-Passport-Capability"
CSRF_HEADER = "X-Passport-CSRF"
PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
MAX_BODY = 32 * 1024
IDLE_TIMEOUT_SECONDS = 30 * 60
DEFAULT_PORT = 8787


def is_private_ipv4(value: str) -> bool:
    parts = str(value or "").strip().split(".")
    if len(parts) != 4 or not all(part.isdigit() and len(part) <= 3 for part in parts):
        return False
    octets = [int(part) for part in parts]
    if any(octet > 255 for octet in octets):
        return False
    if octets[0] == 10:
        return True
    if octets[0] == 172 and 16 <= octets[1] <= 31:
        return True
    if octets[0] == 192 and octets[1] == 168:
        return True
    return False


def provisioning_device_url(ip: str) -> str:
    if not is_private_ipv4(ip):
        raise ValueError("provisioning IP must be a private IPv4 address")
    return normalize_device_url(f"http://{ip}:8080")


def public_pending(pending):
    return {
        "txId": pending.get("txId"),
        "deviceId": pending.get("deviceId"),
        "operation": pending.get("operation"),
        "tokenAction": pending.get("tokenAction", ""),
        "phase": pending.get("phase"),
        "deviceUrl": pending.get("deviceUrl", ""),
        "updatedAt": pending.get("updatedAt"),
        "leaseUntil": pending.get("leaseUntil"),
        "hasPendingToken": bool(pending.get("token")),
    }


def evaluate_active_device(env=None, paths=None, timeout=2.0):
    env = os.environ if env is None else env
    paths = paths or resolve_shared_paths(env)
    registry = read_registry(paths)
    if registry["status"] in ("corrupt", "unsupported-version", "io-error"):
        return {"state": "config-corrupt", "status": registry["status"], "error": registry.get("error", "")}
    effective = load_active_device_config(env, paths)
    if not effective:
        if env.get("AGENT_NOTICE_DEVICE_URL") or env.get("AGENT_NOTICE_TOKEN"):
            return {"state": "unconfigured", "reason": "environment override is incomplete"}
        migration = migration_summary(paths)
        if migration["candidates"]:
            return {"state": "migration", "migrationCandidates": len(migration["candidates"])}
        if registry["status"] == "ok" and registry["config"]["devices"]:
            return {"state": "ambiguous", "reason": "devices exist but no active device is selected"}
        return {"state": "unconfigured"}
    if not effective.get("override"):
        pending_entries, _errors = list_pending(paths)
        pending = next(
            (entry for entry in pending_entries
             if entry.get("deviceId") == effective.get("deviceId") and entry.get("phase") not in ("committed", "ignored")),
            None,
        )
        if pending:
            return {"state": "pending", "deviceId": effective.get("deviceId"), "pending": public_pending(pending)}
    base = {
        "deviceId": effective.get("deviceId") or "",
        "deviceUrl": effective["deviceUrl"],
        "hasToken": bool(effective.get("token")),
        "override": bool(effective.get("override")),
    }
    health = probe_health(effective["deviceUrl"], timeout=timeout)
    if health.get("status") is None:
        return {"state": "device-offline", **base, "reason": health.get("error", "unreachable")}
    if not health.get("ok"):
        return {"state": "device-offline", **base, "reason": f"health HTTP {health.get('status')}"}
    parsed = parse_health(health.get("json"))
    if not parsed.get("ok"):
        state = "firmware-unsupported" if parsed.get("kind") == "firmware-unsupported" else "ambiguous"
        return {"state": state, **base, "reason": parsed.get("reason") or parsed.get("kind") or ""}
    device_id = normalize_device_id(parsed.get("deviceId"))
    if not device_id:
        return {"state": "firmware-unsupported", **base, "reason": "invalid deviceId"}
    info = {
        **base,
        "deviceId": device_id,
        "firmware": parsed.get("firmware", ""),
        "apiVersion": parsed.get("apiVersion"),
        "tokenState": parsed.get("tokenState"),
        "tokenRequired": parsed.get("tokenRequired"),
    }
    if not effective.get("override") and effective.get("deviceId") and effective.get("deviceId") != device_id:
        return {"state": "ambiguous", **info, "reason": "deviceId does not match the active saved device"}
    if parsed.get("tokenState") == "error":
        return {"state": "token-storage-error", **info, "reason": "device token storage error"}
    if not parsed.get("tokenRequired"):
        if effective.get("token"):
            return {"state": "device-open", **info, "reason": "device is open but local config still has a token"}
        return {"state": "auth-ok", **info}
    if not effective.get("token"):
        return {"state": "token-required", **info}
    auth = check_auth(effective["deviceUrl"], effective["token"], timeout=timeout)
    if auth["kind"] == "ok":
        return {"state": "auth-ok", **info}
    if auth["kind"] == "unauthorized":
        return {"state": "token-invalid", **info, "reason": "token rejected"}
    if auth["kind"] == "storage-error":
        return {"state": "token-storage-error", **info}
    if auth["kind"] == "unsupported":
        return {"state": "firmware-unsupported", **info}
    return {"state": "device-offline", **info, "reason": auth.get("error") or auth["kind"]}


def scan_lan_devices(timeout=0.25, workers=48, on_progress=None):
    hosts = candidate_hosts(local_subnets())
    devices = []
    scanned = 0
    batch_size = max(1, int(workers))
    with ThreadPoolExecutor(max_workers=batch_size) as pool:
        for start in range(0, len(hosts), batch_size):
            batch = hosts[start:start + batch_size]
            results = list(pool.map(lambda ip: _scan_one(ip, timeout), batch))
            for result in results:
                if result:
                    devices.append(result)
            scanned += len(batch)
            if on_progress:
                try:
                    on_progress({"scanned": scanned, "total": len(hosts), "found": len(devices)})
                except Exception:
                    pass
    warnings = []
    if hosts:
        warnings.append("Python standard library cannot reliably identify virtual/VPN interfaces; verify scanned subnets if you use VPN.")
    return {
        "devices": devices,
        "scanned": scanned,
        "total": len(hosts),
        "warnings": warnings,
    }


def _scan_one(ip, timeout):
    try:
        health = probe_health(f"http://{ip}:8080", timeout=timeout)
    except Exception:
        return None
    if health.get("status") is None:
        return None
    payload = health.get("json")
    if not isinstance(payload, dict) or payload.get("device") != DEVICE_NAME:
        return None
    parsed = parse_health(payload)
    device_id = normalize_device_id(parsed.get("deviceId")) if parsed.get("ok") else ""
    return {
        "deviceId": device_id,
        "deviceUrl": f"http://{ip}:8080",
        "ip": ip,
        "firmware": payload.get("firmware") if isinstance(payload.get("firmware"), str) else "",
        "apiVersion": parsed.get("apiVersion"),
        "tokenState": parsed.get("tokenState") if parsed.get("ok") else "unknown",
        "tokenRequired": parsed.get("tokenRequired") if parsed.get("ok") else None,
        "supported": bool(parsed.get("ok") and device_id),
        "reason": "" if (parsed.get("ok") and device_id) else (parsed.get("reason") or parsed.get("kind") or "firmware unsupported"),
    }


def pair_device(device_id, device_url, token="", make_active=False, accept_open=False,
                paths=None, send_test=True, timeout=2.0):
    normalized = normalize_device_id(device_id)
    if not normalized:
        return {"ok": False, "state": "ambiguous", "error": "invalid deviceId"}
    try:
        url = normalize_device_url(device_url)
    except Exception as error:
        return {"ok": False, "state": "ambiguous", "error": str(error)}
    supplied = str(token or "").strip()
    token_ok, token_result = validate_token(supplied)
    if not token_ok:
        return {"ok": False, "state": "token-invalid", "error": token_result}
    health = probe_health(url, timeout=timeout)
    if health.get("status") is None:
        return {"ok": False, "state": "device-offline", "error": health.get("error", "unreachable")}
    if not health.get("ok"):
        return {"ok": False, "state": "device-offline", "error": f"health HTTP {health.get('status')}"}
    parsed = parse_health(health.get("json"))
    if not parsed.get("ok"):
        return {
            "ok": False,
            "state": "firmware-unsupported" if parsed.get("kind") == "firmware-unsupported" else "ambiguous",
            "error": parsed.get("reason") or parsed.get("kind") or "",
        }
    observed = normalize_device_id(parsed.get("deviceId"))
    if not observed or observed != normalized:
        return {"ok": False, "state": "ambiguous", "error": "deviceId does not match the selected device"}
    info = {
        "deviceId": normalized,
        "deviceUrl": url,
        "firmware": parsed.get("firmware", ""),
        "apiVersion": parsed.get("apiVersion"),
        "tokenState": parsed.get("tokenState"),
        "tokenRequired": parsed.get("tokenRequired"),
    }
    if parsed.get("tokenState") == "error":
        return {"ok": False, "state": "token-storage-error", **info, "error": "device token storage error"}
    paths = paths or resolve_shared_paths()
    registry = read_registry(paths)
    if registry["status"] in ("corrupt", "unsupported-version", "io-error"):
        return {"ok": False, "state": "config-corrupt", **info, "error": registry.get("error", "")}
    existing_token = ""
    if registry["status"] == "ok":
        existing_token = registry["config"]["devices"].get(normalized, {}).get("token", "")
    if not parsed.get("tokenRequired"):
        if existing_token and not accept_open:
            return {"ok": False, "state": "device-open", **info, "error": "device is open; explicit confirmation is required before clearing the saved token"}
        final_token = ""
    else:
        candidate = supplied or existing_token
        if not candidate:
            return {"ok": False, "state": "token-required", **info, "error": "device requires a token"}
        auth = check_auth(url, candidate, timeout=timeout)
        if auth["kind"] == "unauthorized":
            return {"ok": False, "state": "token-invalid", **info, "error": "token rejected by device"}
        if auth["kind"] == "storage-error":
            return {"ok": False, "state": "token-storage-error", **info, "error": "device token storage error"}
        if auth["kind"] == "unsupported":
            return {"ok": False, "state": "firmware-unsupported", **info, "error": "auth endpoint unsupported"}
        if auth["kind"] != "ok":
            return {"ok": False, "state": "device-offline", **info, "error": auth.get("error") or auth["kind"]}
        final_token = candidate
    with file_lock(paths["lock_file"], lease_ms=30_000, timeout_ms=5_000):
        current = read_registry(paths)
        if current["status"] in ("corrupt", "unsupported-version", "io-error"):
            return {"ok": False, "state": "config-corrupt", **info, "error": current.get("error", "")}
        draft = (
            json.loads(json.dumps(current["config"]))
            if current["status"] == "ok"
            else {"version": 1, "activeDeviceId": "", "devices": {}, "updatedAt": None}
        )
        entry = {
            "deviceUrl": url,
            "token": final_token,
            "lastSeenAt": iso_now(),
        }
        if parsed.get("firmware"):
            entry["firmware"] = parsed["firmware"]
        draft["devices"][normalized] = entry
        if make_active or not draft["activeDeviceId"]:
            draft["activeDeviceId"] = normalized
        draft["updatedAt"] = iso_now()
        validated, status, error = validate_registry({**draft, "version": 1})
        if status != "ok":
            return {"ok": False, "state": "config-corrupt", **info, "error": error}
        write_file_atomic(paths["config_file"], json.dumps(validated, ensure_ascii=False, indent=2) + "\n")
    test = send_test_notification(url, final_token) if send_test else None
    clear_device_issue(normalized, paths)
    return {
        "ok": True,
        "state": "auth-ok",
        **info,
        "hasToken": bool(final_token),
        "activeDeviceId": draft["activeDeviceId"],
        "active": draft["activeDeviceId"] == normalized,
        "usedLocalToken": bool(parsed.get("tokenRequired") and not supplied and existing_token),
        "test": summarize_test(test),
    }


def _verify_provisioning(record, timeout=2.5):
    url = record.get("deviceUrl") or ""
    if not url:
        return {"ok": False, "state": "device-offline", "error": "provisioning session has no device address yet"}
    health = probe_health(url, timeout=timeout)
    if health.get("status") is None:
        return {"ok": False, "state": "device-offline", "error": health.get("error", "unreachable")}
    if not health.get("ok"):
        return {"ok": False, "state": "device-offline", "error": f"health HTTP {health.get('status')}"}
    parsed = parse_health(health.get("json"))
    if not parsed.get("ok"):
        return {
            "ok": False,
            "state": "firmware-unsupported" if parsed.get("kind") == "firmware-unsupported" else "ambiguous",
            "error": parsed.get("reason") or parsed.get("kind") or "",
        }
    device_id = normalize_device_id(parsed.get("deviceId"))
    if not device_id or device_id != record.get("deviceId"):
        return {"ok": False, "state": "ambiguous", "error": "deviceId does not match the USB provisioning session"}
    action = record.get("tokenAction") or "open"
    if parsed.get("tokenState") == "error":
        return {"ok": False, "state": "token-storage-error", "error": "device token storage error"}
    if action in ("open", "clear"):
        if parsed.get("tokenRequired") or parsed.get("tokenState") != "none":
            return {
                "ok": False,
                "state": "token-required" if action == "open" else "token-invalid",
                "error": "device token state does not match the selected action",
            }
        return {
            "ok": True,
            "deviceId": device_id,
            "deviceUrl": url,
            "firmware": parsed.get("firmware", ""),
            "tokenRequired": parsed.get("tokenRequired"),
            "tokenState": parsed.get("tokenState"),
            "resolvedToken": "",
        }
    if not parsed.get("tokenRequired"):
        return {"ok": False, "state": "device-open", "error": "device is open; the token write was not applied"}
    if not record.get("token"):
        return {"ok": False, "state": "token-required", "error": "pending transaction has no token"}
    auth = check_auth(url, record["token"], timeout=timeout)
    if auth["kind"] == "ok":
        return {
            "ok": True,
            "deviceId": device_id,
            "deviceUrl": url,
            "firmware": parsed.get("firmware", ""),
            "tokenRequired": parsed.get("tokenRequired"),
            "tokenState": parsed.get("tokenState"),
            "resolvedToken": record["token"],
        }
    if auth["kind"] == "unauthorized":
        return {"ok": False, "state": "token-invalid", "error": "device rejected the token recorded in the pending transaction"}
    if auth["kind"] == "storage-error":
        return {"ok": False, "state": "token-storage-error", "error": "device token storage error"}
    if auth["kind"] == "unsupported":
        return {"ok": False, "state": "firmware-unsupported", "error": "auth endpoint unsupported"}
    return {"ok": False, "state": "device-offline", "error": auth.get("error") or auth["kind"]}


def create_provision_intent(device_id, token_action, current_token="", ip="", owner="hermes-setup",
                            paths=None):
    normalized = normalize_device_id(device_id)
    if not normalized:
        return {"ok": False, "error": "invalid deviceId", "code": "INVALID_DEVICE_ID"}
    if token_action not in ("open", "generate", "keep", "clear", "regenerate"):
        return {"ok": False, "error": "invalid token action", "code": "INVALID_TOKEN_ACTION"}
    device_url = ""
    if ip:
        try:
            device_url = provisioning_device_url(ip)
        except Exception as error:
            return {"ok": False, "error": str(error), "code": "INVALID_IP"}
    token = ""
    if token_action in ("generate", "regenerate"):
        token = generate_token()
    elif token_action == "keep":
        current = str(current_token or "").strip()
        token_ok, token_result = validate_token(current)
        if not current or not token_ok:
            return {"ok": False, "error": "keeping the existing token requires the current token value", "code": "TOKEN_REQUIRED"}
        token = current
    paths = paths or resolve_shared_paths()
    try:
        record = build_pending_record(
            normalized,
            "provision",
            token_action=token_action,
            token=token,
            device_url=device_url,
            owner=owner,
            lease_ms=10 * 60 * 1000,
        )
        with file_lock(paths["lock_file"]):
            write_pending(record, paths)
    except RuntimeError as error:
        return {"ok": False, "error": str(error), "code": "PENDING_EXISTS"}
    except Exception as error:
        return {"ok": False, "error": str(error), "code": "INTENT_FAILED"}
    return {
        "ok": True,
        "txId": record["txId"],
        "deviceId": normalized,
        "tokenAction": token_action,
        "token": token if token_action in ("generate", "regenerate") else "",
        "hasStoredToken": bool(token),
        "expiresAt": record["leaseUntil"],
    }


def complete_provision(tx_id, ip="", make_active=False, paths=None):
    paths = paths or resolve_shared_paths()
    try:
        file = pending_path(tx_id, paths)
        current = read_pending_file(file)
    except ValueError as error:
        return {"ok": False, "error": str(error), "code": "INVALID_TX"}
    if not current["ok"]:
        return {"ok": False, "error": "pending transaction not found", "code": "PENDING_NOT_FOUND"}
    pending = current["pending"]
    if pending.get("phase") == "committed":
        return {"ok": False, "error": "transaction already committed", "code": "ALREADY_COMMITTED"}
    if pending.get("operation") != "provision":
        return {"ok": False, "error": "transaction is not a provisioning session", "code": "WRONG_OPERATION"}
    if ip:
        try:
            next_url = provisioning_device_url(ip)
        except Exception as error:
            return {"ok": False, "error": str(error), "code": "INVALID_IP", "state": "ambiguous"}
        if pending.get("deviceUrl") and pending["deviceUrl"] != next_url:
            return {"ok": False, "error": "IP does not match the provisioning session", "code": "IP_MISMATCH"}
        if not pending.get("deviceUrl"):
            pending = update_pending(tx_id, {"deviceUrl": next_url}, paths)
    verification = _verify_provisioning(pending)
    if not verification.get("ok"):
        # keep/open do not write the device; keep phase=intent so the user can cancel/fix the token.
        phase = "intent" if pending.get("tokenAction") in ("keep", "open") else "device-written"
        if phase == "device-written":
            try:
                update_pending(tx_id, {"phase": "device-written", "leaseMs": 24 * 60 * 60 * 1000}, paths)
            except Exception:
                pass
        return {
            "ok": False,
            "state": verification.get("state"),
            "error": verification.get("error", ""),
            "txId": tx_id,
            "deviceId": pending.get("deviceId"),
            "pending": {"txId": tx_id, "tokenAction": pending.get("tokenAction"), "phase": phase},
        }

    def mutator(draft, tx):
        entry = {
            "deviceUrl": verification["deviceUrl"],
            "token": "" if tx.get("tokenAction") in ("open", "clear") else pending.get("token", ""),
            "lastSeenAt": iso_now(),
        }
        if verification.get("firmware"):
            entry["firmware"] = verification["firmware"]
        draft["devices"][tx["deviceId"]] = entry
        if make_active or not draft["activeDeviceId"] or draft["activeDeviceId"] == tx["deviceId"]:
            draft["activeDeviceId"] = tx["deviceId"]
        draft["updatedAt"] = iso_now()

    try:
        committed, _tx = commit_pending(tx_id, mutator, paths)
    except Exception as error:
        try:
            update_pending(tx_id, {"phase": "device-written", "leaseMs": 24 * 60 * 60 * 1000}, paths)
        except Exception:
            pass
        return {"ok": False, "state": "config-corrupt", "error": str(error), "txId": tx_id}
    token = "" if pending.get("tokenAction") in ("open", "clear") else pending.get("token", "")
    test = send_test_notification(verification["deviceUrl"], token, summary="Provisioning succeeded.")
    clear_device_issue(verification["deviceId"], paths)
    return {
        "ok": True,
        "state": "auth-ok",
        "deviceId": verification["deviceId"],
        "deviceUrl": verification["deviceUrl"],
        "tokenAction": pending.get("tokenAction"),
        "tokenRequired": verification.get("tokenRequired"),
        "activeDeviceId": committed["activeDeviceId"],
        "active": committed["activeDeviceId"] == verification["deviceId"],
        "test": summarize_test(test),
    }


def reconcile_pending(paths=None):
    paths = paths or resolve_shared_paths()
    entries, errors = list_pending(paths)
    report = {"committed": [], "kept": [], "dropped": [], "errors": errors}
    now_ms = int(time.time() * 1000)
    for pending in entries:
        if pending.get("phase") == "committed":
            remove_pending(pending["txId"], paths)
            continue
        if not pending.get("deviceUrl"):
            lease = pending.get("leaseUntil") or ""
            try:
                from datetime import datetime, timezone
                expired = datetime.fromisoformat(lease.replace("Z", "+00:00")).timestamp() * 1000 < now_ms
            except Exception:
                expired = False
            if expired and pending.get("tokenAction") in ("open", "clear"):
                remove_pending(pending["txId"], paths)
                report["dropped"].append({"txId": pending["txId"], "reason": "expired intent without token"})
            else:
                report["kept"].append({"txId": pending["txId"], "deviceId": pending.get("deviceId"), "phase": pending.get("phase"), "reason": "no device address"})
            continue
        verification = _verify_provisioning(pending)
        if not verification.get("ok"):
            report["kept"].append({
                "txId": pending["txId"],
                "deviceId": pending.get("deviceId"),
                "phase": pending.get("phase"),
                "reason": verification.get("state") or verification.get("error"),
            })
            continue

        def mutator(draft, tx):
            entry = {
                "deviceUrl": verification["deviceUrl"],
                "token": "" if tx.get("tokenAction") in ("open", "clear") else pending.get("token", ""),
                "lastSeenAt": iso_now(),
            }
            if verification.get("firmware"):
                entry["firmware"] = verification["firmware"]
            draft["devices"][tx["deviceId"]] = entry
            if not draft["activeDeviceId"] or draft["activeDeviceId"] == tx["deviceId"]:
                draft["activeDeviceId"] = tx["deviceId"]
            draft["updatedAt"] = iso_now()

        try:
            commit_pending(pending["txId"], mutator, paths)
            clear_device_issue(pending.get("deviceId"), paths)
            report["committed"].append({"txId": pending["txId"], "deviceId": pending.get("deviceId")})
        except Exception as error:
            report["kept"].append({"txId": pending["txId"], "deviceId": pending.get("deviceId"), "phase": pending.get("phase"), "reason": str(error)})
    return report


def send_saved_device_test(device_id=None, title="AI Passport", summary="Test notification.", paths=None, timeout=3.0):
    paths = paths or resolve_shared_paths()
    registry = read_registry(paths)
    if registry["status"] != "ok":
        return {"ok": False, "state": "config-corrupt", "error": registry.get("error", registry["status"])}
    config = registry["config"]
    device_id = normalize_device_id(device_id) or config["activeDeviceId"]
    if not device_id:
        return {"ok": False, "state": "unconfigured", "error": "no active device"}
    entry = config["devices"].get(device_id)
    if not entry:
        return {"ok": False, "state": "ambiguous", "error": "device not found in shared config"}
    health = probe_health(entry["deviceUrl"], timeout=timeout)
    if not health.get("ok"):
        return {"ok": False, "state": "device-offline", "error": health.get("error") or f"HTTP {health.get('status')}"}
    parsed = parse_health(health.get("json"))
    if not parsed.get("ok"):
        return {"ok": False, "state": "firmware-unsupported", "error": parsed.get("reason") or parsed.get("kind") or ""}
    if normalize_device_id(parsed.get("deviceId")) != device_id:
        return {"ok": False, "state": "ambiguous", "error": "deviceId mismatch"}
    if parsed.get("tokenState") == "error":
        return {"ok": False, "state": "token-storage-error"}
    if parsed.get("tokenRequired"):
        auth = check_auth(entry["deviceUrl"], entry.get("token", ""), timeout=timeout)
        if auth["kind"] != "ok":
            state = "token-invalid" if auth["kind"] == "unauthorized" else "device-offline"
            return {"ok": False, "state": state, "error": auth.get("error") or auth["kind"]}
    test = send_test_notification(
        entry["deviceUrl"],
        entry.get("token", "") if parsed.get("tokenRequired") else "",
        title=title,
        summary=summary,
        timeout=timeout,
    )
    clear_device_issue(device_id, paths)
    return {"ok": True, "deviceId": device_id, "deviceUrl": entry["deviceUrl"], "test": summarize_test(test)}


def _allowed_origin(origin, port):
    if not origin:
        return True
    try:
        parsed = urllib.parse.urlsplit(origin)
        if parsed.scheme != "http":
            return False
        host = parsed.hostname or ""
        if host not in ("127.0.0.1", "localhost", "::1"):
            return False
        return int(parsed.port or 80) == int(port)
    except Exception:
        return False


def _allowed_host(host_header, port):
    if not isinstance(host_header, str) or not host_header:
        return False
    match = re.fullmatch(r"(\[::1\]|127\.0\.0\.1|localhost)(?::(\d+))?", host_header.strip(), re.IGNORECASE)
    if not match:
        return False
    host_port = int(match.group(2)) if match.group(2) else 80
    return host_port == int(port)


def _safe_equal(left, right):
    if left is None:
        return False
    return hmac.compare_digest(str(left).encode("utf-8"), str(right).encode("utf-8"))


class SetupState:
    def __init__(self, options=None):
        options = options or {}
        self.env = options.get("env") or os.environ
        self.paths = resolve_shared_paths(self.env)
        self.page_root = Path(options.get("page_root") or Path(__file__).with_name("setup-page"))
        self.host = options.get("host") or "hermes"
        self.plugin = options.get("plugin") or "agent-notice-hermes"
        self.version = options.get("version") or "0"
        self.data_dir = Path(options.get("data_dir") or self.paths["hosts_dir"] / "hermes")
        self.descriptor_path = self.data_dir / "setup-web.json"
        self.capability = secrets.token_urlsafe(32)
        self.csrf = secrets.token_urlsafe(24)
        self.scan_cache = {}
        self.scan_busy = False
        self.scan_lock = threading.Lock()
        self.reveal_grants = {}
        self.provision_attempts = []
        self.last_activity = time.time()
        self.port = 0
        self.origin = ""
        self.base_url = ""
        self.http_server = None
        self.started_at = iso_now()
        self.environment = detect_local_setup_support(self.env)
        self.preparing = False
        self.logs = []

    def touch(self):
        self.last_activity = time.time()

    def log(self, message):
        self.logs.append(message)
        if len(self.logs) > 200:
            self.logs = self.logs[-100:]

    def public_url(self):
        return f"{self.origin}/passport#cap={self.capability}"

    def write_descriptor(self):
        ensure_private_dir(self.data_dir)
        data = {
            "pid": os.getpid(),
            "plugin": self.plugin,
            "host": self.host,
            "version": self.version,
            "protocolVersion": SETUP_PROTOCOL_VERSION,
            "url": self.public_url(),
            "origin": self.origin,
            "port": self.port,
            "startedAt": self.started_at,
        }
        write_file_atomic(self.descriptor_path, json.dumps(data, ensure_ascii=False, indent=2) + "\n")

    def cleanup_descriptor(self):
        try:
            current = json.loads(self.descriptor_path.read_text(encoding="utf-8"))
            if int(current.get("pid", -1)) == os.getpid():
                self.descriptor_path.unlink()
        except Exception:
            pass

    def prepare(self):
        self.preparing = True
        try:
            try:
                run_migration(host=self.host, env=self.env, paths=self.paths, retry=True)
            except Exception:
                pass
            try:
                reconcile_pending(self.paths)
            except Exception:
                pass
        finally:
            self.preparing = False

    def pending_summary(self):
        entries, _errors = list_pending(self.paths)
        return [public_pending(entry) for entry in entries]

    def config_snapshot(self):
        migration = migration_summary(self.paths)
        return {
            "configPath": str(self.paths["config_file"]),
            "config": describe_shared_config(self.paths, self.env),
            "migration": {
                "status": migration["status"],
                "open": migration["open"],
                "hosts": migration["hosts"],
                "candidates": migration["candidates"],
                "pendingAdapters": migration.get("pendingAdapters", []),
            },
            "pending": self.pending_summary(),
            "environment": self.environment,
            "preparing": self.preparing,
            "issue": read_device_issue(self.paths),
        }

    def make_grant(self, device_id, scope):
        grant_id = secrets.token_urlsafe(18)
        expires = time.time() * 1000 + 20_000
        self.reveal_grants[grant_id] = {"deviceId": device_id, "scope": scope, "expiresAt": expires, "used": False}
        for key, grant in list(self.reveal_grants.items()):
            if grant["expiresAt"] < time.time() * 1000:
                self.reveal_grants.pop(key, None)
        return {"grantId": grant_id, "expiresAt": iso_now(int(expires))}

    def consume_grant(self, device_id, grant_id):
        grant = self.reveal_grants.get(grant_id)
        if not grant or grant["used"] or grant["deviceId"] != device_id or grant["expiresAt"] < time.time() * 1000:
            return None
        grant["used"] = True
        self.reveal_grants.pop(grant_id, None)
        registry = read_registry(self.paths)
        entries, _errors = list_pending(self.paths)
        pending_token = next(
            (entry.get("token") for entry in entries if entry.get("deviceId") == device_id and entry.get("token")),
            "",
        )
        saved = ""
        if registry["status"] == "ok":
            saved = registry["config"]["devices"].get(device_id, {}).get("token", "")
        token = pending_token if grant["scope"] == "pending" else (saved or pending_token)
        return token

    def shutdown(self):
        try:
            if self.http_server:
                threading.Thread(target=self.http_server.shutdown, daemon=True).start()
        except Exception:
            pass


class SetupHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "AgentNoticeSetup/2"

    @property
    def state(self) -> SetupState:
        return self.server.state

    def log_message(self, fmt, *args):
        # Never log capability headers or request bodies. Keep the log empty.
        return

    def _security_headers(self, content_type, length, csp=None):
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Permissions-Policy", "serial=(self)")
        if csp:
            self.send_header("Content-Security-Policy", csp)

    def _send(self, status, content_type, body, headers=None, csp=None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        self._security_headers(content_type, len(body), csp)
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, status, value):
        self._send(status, "application/json; charset=utf-8", json.dumps(value, ensure_ascii=False))

    def _text(self, status, text):
        self._send(status, "text/plain; charset=utf-8", text)

    def _host_ok(self):
        return _allowed_host(self.headers.get("Host"), self.state.port)

    def _capability_ok(self):
        provided = self.headers.get(CAPABILITY_HEADER)
        if not _safe_equal(provided, self.state.capability):
            self._json(401, {"ok": False, "error": "setup session capability required", "code": "CAPABILITY_REQUIRED"})
            return False
        return True

    def _write_ok(self):
        if not self._capability_ok():
            return False
        if not _allowed_origin(self.headers.get("Origin"), self.state.port):
            self._json(403, {"ok": False, "error": "origin not allowed", "code": "ORIGIN_NOT_ALLOWED"})
            return False
        if not _safe_equal(self.headers.get(CSRF_HEADER), self.state.csrf):
            self._json(403, {"ok": False, "error": "CSRF token required", "code": "CSRF_REQUIRED"})
            return False
        return True

    def _read_json(self):
        length_header = self.headers.get("Content-Length") or "0"
        try:
            length = int(length_header)
        except ValueError:
            length = -1
        if length < 0:
            self._json(400, {"ok": False, "error": "invalid content-length"})
            return None
        if length > MAX_BODY:
            self._json(413, {"ok": False, "error": "request body too large"})
            return None
        if length > 0 and not re.match(r"^application/json(?:\s*;|$)", self.headers.get("Content-Type") or "", re.I):
            self._json(415, {"ok": False, "error": "Content-Type must be application/json"})
            return None
        if length == 0:
            return {}
        raw = self.rfile.read(length)
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except Exception:
            self._json(400, {"ok": False, "error": "invalid JSON body"})
            return None
        if not isinstance(parsed, dict):
            self._json(400, {"ok": False, "error": "request body must be a JSON object"})
            return None
        return parsed

    def do_GET(self):
        self._handle_get(head=False)

    def do_HEAD(self):
        self._handle_get(head=True)

    def _handle_get(self, head):
        self.state.touch()
        if not self._host_ok():
            self._text(403, "forbidden host")
            return
        pathname = urllib.parse.urlsplit(self.path).path
        if pathname.startswith("/passport/api/"):
            self._handle_api(pathname, "GET")
            return
        if pathname == "/":
            self.send_response(302)
            self.send_header("Location", "/passport")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if pathname in ("/passport", "/passport/", "/passport/index.html"):
            self._serve_asset("index.html", "text/html; charset=utf-8", replace_csrf=True)
            return
        if pathname == "/passport/app.js":
            self._serve_asset("app.js", "text/javascript; charset=utf-8")
            return
        if pathname == "/passport/style.css":
            self._serve_asset("style.css", "text/css; charset=utf-8")
            return
        self._text(404, "not found")

    def _serve_asset(self, name, content_type, replace_csrf=False):
        try:
            data = (self.state.page_root / name).read_bytes()
        except OSError:
            self._text(404, "not found")
            return
        if replace_csrf:
            data = data.replace(b"__CSRF_TOKEN__", self.state.csrf.encode("utf-8"))
        self._send(200, content_type, data, csp=PAGE_CSP)

    def do_POST(self):
        self.state.touch()
        if not self._host_ok():
            self._text(403, "forbidden host")
            return
        pathname = urllib.parse.urlsplit(self.path).path
        self._handle_api(pathname, "POST")

    def _handle_api(self, pathname, method):
        state = self.state
        paths = state.paths
        api = SETUP_API_PATHS
        if pathname == api["health"]:
            if method == "HEAD":
                self._text(200, "")
                return
            if method != "GET":
                self._json(405, {"ok": False, "error": "method not allowed"})
                return
            if not self._capability_ok():
                return
            snapshot = state.config_snapshot()
            pairing_state = evaluate_active_device(state.env, paths)
            self._json(200, {
                "ok": True,
                "protocolVersion": SETUP_PROTOCOL_VERSION,
                "version": state.version,
                "plugin": state.plugin,
                "host": state.host,
                "configured": bool(snapshot["config"]["active"]),
                "activeDeviceId": snapshot["config"]["activeDeviceId"],
                "deviceUrl": snapshot["config"]["active"]["deviceUrl"] if snapshot["config"]["active"] else "",
                "state": pairing_state,
                "configStatus": snapshot["config"]["status"],
                "pendingCount": len(snapshot["pending"]),
                "migrationCandidates": len(snapshot["migration"]["candidates"]),
                "issue": snapshot["issue"],
            })
            return
        if pathname == api["config"]:
            if method != "GET":
                self._json(405, {"ok": False, "error": "method not allowed"})
                return
            if not self._capability_ok():
                return
            snapshot = state.config_snapshot()
            pairing_state = evaluate_active_device(state.env, paths)
            self._json(200, {
                "ok": True,
                "protocolVersion": SETUP_PROTOCOL_VERSION,
                "version": state.version,
                "plugin": state.plugin,
                "host": state.host,
                **snapshot,
                "pairing": pairing_state,
                "tokensExposed": False,
            })
            return
        if pathname == api["scan"]:
            if method != "POST":
                self._json(405, {"ok": False, "error": "method not allowed"})
                return
            if not self._write_ok():
                return
            body = self._read_json()
            if body is None:
                return
            for key in ("target", "targets", "cidr", "ip", "deviceUrl", "url"):
                if key in body:
                    self._json(400, {"ok": False, "error": "scan targets are chosen by the server", "code": "TARGET_NOT_ALLOWED"})
                    return
            if state.scan_busy:
                self._json(409, {"ok": False, "error": "scan already in progress", "code": "SCAN_BUSY"})
                return
            state.scan_busy = True
            try:
                result = scan_lan_devices()
                registry = read_registry(paths)
                saved = registry["config"]["devices"] if registry["status"] == "ok" else {}
                active = registry["config"]["activeDeviceId"] if registry["status"] == "ok" else ""
                devices = []
                for device in result["devices"]:
                    entry = saved.get(device.get("deviceId")) if device.get("deviceId") else None
                    devices.append({
                        **device,
                        "saved": bool(entry),
                        "active": bool(device.get("deviceId")) and active == device.get("deviceId"),
                        "hasSavedToken": bool(entry and entry.get("token")),
                    })
                state.scan_cache = {device["deviceId"]: device for device in devices if device.get("deviceId")}
                self._json(200, {"ok": True, "scannedAt": iso_now(), **result, "devices": devices})
            except Exception as error:
                self._json(500, {"ok": False, "error": str(error)})
            finally:
                state.scan_busy = False
            return
        if pathname == api["pair"]:
            if method != "POST":
                self._json(405, {"ok": False, "error": "method not allowed"})
                return
            if not self._write_ok():
                return
            body = self._read_json()
            if body is None:
                return
            device_id = normalize_device_id(body.get("deviceId"))
            if not device_id:
                self._json(400, {"ok": False, "error": "invalid deviceId", "code": "INVALID_DEVICE_ID"})
                return
            candidate = state.scan_cache.get(device_id)
            if not candidate:
                self._json(409, {"ok": False, "state": "ambiguous", "error": "device must be discovered by a network scan first", "code": "SCAN_REQUIRED"})
                return
            token = body.get("token")
            if token is not None and not isinstance(token, str):
                self._json(400, {"ok": False, "error": "token must be a string"})
                return
            result = pair_device(
                device_id,
                candidate["deviceUrl"],
                token=token or "",
                make_active=body.get("makeActive") is True,
                accept_open=body.get("acceptOpen") is True,
                paths=paths,
            )
            self._json(200, {**result, "protocolVersion": SETUP_PROTOCOL_VERSION})
            return
        if pathname == api["provisionIntent"]:
            if method != "POST":
                self._json(405, {"ok": False, "error": "method not allowed"})
                return
            if not self._write_ok():
                return
            body = self._read_json()
            if body is None:
                return
            device_id = normalize_device_id(body.get("deviceId"))
            if not device_id:
                self._json(400, {"ok": False, "error": "invalid deviceId", "code": "INVALID_DEVICE_ID"})
                return
            now = time.time()
            state.provision_attempts = [stamp for stamp in state.provision_attempts if stamp > now - 60]
            if len(state.provision_attempts) >= 10:
                self._json(429, {"ok": False, "error": "too many provisioning sessions; wait a minute", "code": "RATE_LIMITED"})
                return
            result = create_provision_intent(
                device_id,
                body.get("tokenAction"),
                current_token=body.get("currentToken") if isinstance(body.get("currentToken"), str) else "",
                ip=body.get("ip") if isinstance(body.get("ip"), str) else "",
                owner=f"setup-server:{state.host}",
                paths=paths,
            )
            if result.get("ok"):
                state.provision_attempts.append(now)
            self._json(200 if result.get("ok") else 400, {**result, "protocolVersion": SETUP_PROTOCOL_VERSION})
            return
        if pathname == api["provisionComplete"]:
            if method != "POST":
                self._json(405, {"ok": False, "error": "method not allowed"})
                return
            if not self._write_ok():
                return
            body = self._read_json()
            if body is None:
                return
            if not isinstance(body.get("txId"), str) or not body.get("txId"):
                self._json(400, {"ok": False, "error": "txId is required", "code": "INVALID_TX"})
                return
            result = complete_provision(
                body["txId"],
                ip=body.get("ip") if isinstance(body.get("ip"), str) else "",
                make_active=body.get("makeActive") is True,
                paths=paths,
            )
            status = 404 if result.get("code") in ("PENDING_NOT_FOUND", "INVALID_TX") else 200
            self._json(status, {**result, "protocolVersion": SETUP_PROTOCOL_VERSION})
            return
        if pathname == api["provisionCancel"]:
            if method != "POST":
                self._json(405, {"ok": False, "error": "method not allowed"})
                return
            if not self._write_ok():
                return
            body = self._read_json()
            if body is None:
                return
            if not isinstance(body.get("txId"), str) or not body.get("txId"):
                self._json(400, {"ok": False, "error": "txId is required"})
                return
            if body.get("confirm") is not True:
                self._json(400, {"ok": False, "error": "explicit confirmation is required to discard a pending transaction"})
                return
            try:
                path = pending_path(body["txId"], paths)
                current = read_pending_file(path)
            except ValueError:
                self._json(400, {"ok": False, "error": "invalid transaction id"})
                return
            if not current["ok"]:
                self._json(404, {"ok": False, "error": "pending transaction not found"})
                return
            if current["pending"].get("phase") != "intent":
                self._json(409, {"ok": False, "error": "transaction may already be written to the device; verify and commit it instead of cancelling", "code": "PENDING_WRITTEN"})
                return
            remove_pending(body["txId"], paths)
            self._json(200, {"ok": True, "txId": body["txId"]})
            return
        if pathname == api["tokenReveal"]:
            if method != "POST":
                self._json(405, {"ok": False, "error": "method not allowed"})
                return
            if not self._write_ok():
                return
            body = self._read_json()
            if body is None:
                return
            device_id = normalize_device_id(body.get("deviceId"))
            if not device_id:
                self._json(400, {"ok": False, "error": "invalid deviceId"})
                return
            scope = "pending" if body.get("scope") == "pending" else "saved"
            if not body.get("grantId"):
                self._json(200, {"ok": True, "stage": "grant", "deviceId": device_id, "scope": scope, **state.make_grant(device_id, scope)})
                return
            token = state.consume_grant(device_id, str(body.get("grantId")))
            if token is None:
                self._json(403, {"ok": False, "error": "reveal grant is invalid, expired, or already used", "code": "GRANT_INVALID"})
                return
            if not token:
                self._json(404, {"ok": False, "error": "no saved token for this device", "code": "TOKEN_NOT_FOUND"})
                return
            self._json(200, {"ok": True, "stage": "token", "deviceId": device_id, "token": token,
                             "expiresAt": iso_now(int(time.time() * 1000 + 15_000)), "singleUse": True})
            return
        if pathname == api["migrationConfirm"]:
            if method != "POST":
                self._json(405, {"ok": False, "error": "method not allowed"})
                return
            if not self._write_ok():
                return
            body = self._read_json()
            if body is None:
                return
            if not isinstance(body.get("candidateId"), str):
                self._json(400, {"ok": False, "error": "candidateId is required"})
                return
            try:
                result = confirm_migration_candidate(body["candidateId"], paths=paths)
                self._json(200, {"ok": result.get("status") == "applied", **result})
            except Exception as error:
                self._json(400, {"ok": False, "error": str(error)})
            return
        if pathname == api["migrationDismiss"]:
            if method != "POST":
                self._json(405, {"ok": False, "error": "method not allowed"})
                return
            if not self._write_ok():
                return
            body = self._read_json()
            if body is None:
                return
            if not isinstance(body.get("candidateId"), str):
                self._json(400, {"ok": False, "error": "candidateId is required"})
                return
            dismissed = dismiss_migration_candidate(body["candidateId"], paths)
            self._json(200, {"ok": dismissed})
            return
        if pathname == api["test"]:
            if method != "POST":
                self._json(405, {"ok": False, "error": "method not allowed"})
                return
            if not self._write_ok():
                return
            body = self._read_json()
            if body is None:
                return
            result = send_saved_device_test(
                device_id=body.get("deviceId") if isinstance(body.get("deviceId"), str) else "",
                title=(body.get("title") if isinstance(body.get("title"), str) else "AI Passport")[:200],
                summary=(body.get("summary") if isinstance(body.get("summary"), str) else "Test notification.")[:500],
                paths=paths,
            )
            self._json(200, result)
            return
        if pathname == api["close"]:
            if method != "POST":
                self._json(405, {"ok": False, "error": "method not allowed"})
                return
            if not self._write_ok():
                return
            self._json(200, {"ok": True})
            threading.Timer(0.5, state.shutdown).start()
            return
        self._json(404, {"ok": False, "error": "not found"})


class SetupServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, state):
        self.state = state
        super().__init__(address, SetupHandler)


def open_setup_url(url, env=None):
    env = os.environ if env is None else env
    if env.get("AGENT_NOTICE_NO_OPEN") == "1" or not url:
        return False
    if sys.platform.startswith("linux") and not (env.get("DISPLAY") or env.get("WAYLAND_DISPLAY")):
        return False
    if os.name == "nt" and str(env.get("SESSIONNAME", "")).lower() == "services":
        return False
    candidates = []
    if os.name == "nt":
        roots = [env.get("ProgramFiles"), env.get("ProgramFiles(x86)"),
                 os.path.join(env.get("LOCALAPPDATA", ""), "Programs") if env.get("LOCALAPPDATA") else None]
        for root in roots:
            if not root:
                continue
            candidates.append(os.path.join(root, "Google", "Chrome", "Application", "chrome.exe"))
            candidates.append(os.path.join(root, "Microsoft", "Edge", "Application", "msedge.exe"))
    elif sys.platform == "darwin":
        candidates = [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
    else:
        candidates = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"]
    for candidate in candidates:
        exists = os.path.exists(candidate) if os.path.isabs(candidate) else bool(_which(candidate))
        if not exists:
            continue
        try:
            subprocess.Popen([candidate, url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             stdin=subprocess.DEVNULL, start_new_session=(os.name != "nt"))
            return True
        except Exception:
            continue
    try:
        import webbrowser
        webbrowser.open(url)
        # Default-browser launch cannot be confirmed (and may fail asynchronously).
        return False
    except Exception:
        return False


def _which(name):
    try:
        from shutil import which
        return which(name)
    except Exception:
        return None


def _idle_watcher(state, stop_event):
    while not stop_event.wait(60):
        if time.time() - state.last_activity > IDLE_TIMEOUT_SECONDS:
            state.shutdown()
            return


def _write_descriptor(path, info):
    ensure_private_dir(path.parent)
    write_file_atomic(path, json.dumps(info, ensure_ascii=False, indent=2) + "\n")


def _plugin_version() -> str:
    try:
        text = Path(__file__).with_name("plugin.yaml").read_text(encoding="utf-8")
        match = re.search(r"^version:\s*[\"']?([^\"'\s]+)", text, re.MULTILINE)
        return match.group(1) if match else "0"
    except OSError:
        return "0"


def main(argv=None):
    parser = argparse.ArgumentParser(description="Agent Notice Hermes setup server")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--open", action="store_true")
    args = parser.parse_args(argv)
    state = SetupState({"version": _plugin_version()})
    last_error = None
    for port in range(args.port, args.port + 10):
        try:
            httpd = SetupServer(("127.0.0.1", port), state)
            break
        except OSError as error:
            last_error = error
            httpd = None
    if httpd is None:
        print(f"Setup page failed: {last_error}", file=sys.stderr)
        return 1
    state.http_server = httpd
    state.port = httpd.server_address[1]
    state.origin = f"http://127.0.0.1:{state.port}"
    state.base_url = f"{state.origin}/passport"
    state.write_descriptor()
    # Listen/descriptor first; legacy migration and pending reconciliation may probe
    # unreachable devices and must not delay the host's setup-service wait.
    threading.Thread(target=state.prepare, daemon=True).start()

    stop_event = threading.Event()
    threading.Thread(target=_idle_watcher, args=(state, stop_event), daemon=True).start()

    def cleanup(*_args):
        stop_event.set()
        state.cleanup_descriptor()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            signal.signal(sig, lambda *_args: (cleanup(), threading.Thread(target=httpd.shutdown, daemon=True).start()))
        except Exception:
            pass
    print(f"Agent Notice setup page: {state.base_url}")
    print("The background service stops when the page closes or after 30 minutes idle.")
    if not state.environment.get("ok"):
        print(f"WARNING: {state.environment.get('reason')}", file=sys.stderr)
    if args.open and state.env.get("AGENT_NOTICE_NO_OPEN") != "1":
        if state.environment.get("ok", True):
            if not open_setup_url(state.public_url(), state.env):
                print(f"Open this URL in Chrome/Edge: {state.public_url()}")
        else:
            print(f"Local shared setup is unsupported in this environment: {state.environment.get('reason')}")
    try:
        httpd.serve_forever(poll_interval=0.25)
    finally:
        cleanup()
        try:
            httpd.server_close()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
