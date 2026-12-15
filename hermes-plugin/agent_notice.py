"""Agent Notice plugin for Hermes.

Hermes plugin hooks are in-process Python callbacks. This module keeps a small
board state and pushes full snapshots to the AI Passport HTTP API every 5s.
"""

from __future__ import annotations

import json
import os
import re
import secrets
import socket
import subprocess
import sys
import threading
import time
from datetime import datetime
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.request import Request, urlopen

try:  # package import (Hermes loads the directory as a Python plugin package)
    from .agent_notice_protocol import iso_now, push_board
    from .agent_notice_migration import (
        hermes_home as _hermes_home,
        migration_summary,
        run_migration,
    )
    from .agent_notice_store import (
        describe_shared_config,
        detect_local_setup_support,
        ensure_private_dir,
        file_lock,
        format_device_issue,
        handle_push_result,
        inspect_env_override,
        list_pending,
        load_active_device_config,
        normalize_device_id,
        read_device_issue,
        read_registry,
        resolve_shared_paths,
        write_file_atomic,
    )
except ImportError:  # PYTHONPATH=hermes-plugin / direct test import
    from agent_notice_protocol import iso_now, push_board
    from agent_notice_migration import (
        hermes_home as _hermes_home,
        migration_summary,
        run_migration,
    )
    from agent_notice_store import (
        describe_shared_config,
        detect_local_setup_support,
        ensure_private_dir,
        file_lock,
        format_device_issue,
        handle_push_result,
        inspect_env_override,
        list_pending,
        load_active_device_config,
        normalize_device_id,
        read_device_issue,
        read_registry,
        resolve_shared_paths,
        write_file_atomic,
    )

SESSION_LABEL_MAX = 11
PROJECT_LABEL_MAX = 14
HEARTBEAT_SECONDS = 5
SOURCE = "Hermes"

# 与 shared/board.mjs、固件 agent_board 保持同一套看板规则。
RUNNING_RETENTION_MS = 2 * 60 * 60 * 1000
FINISHED_RETENTION_MS = 15 * 60 * 1000
SOURCE_SESSIONS_MAX = 8
BOARD_MAX_SESSIONS = 12
STATE_RANK = {"running": 0, "error": 1, "done": 2, "idle": 3}

DEVICE_PORT = 8080
DEVICE_NAME = "AI Passport"
HEALTH_PATH = "/api/v1/health"
# 下面两个数值与 packages/shared/src/discovery.mjs 的
# PROBE_TIMEOUT_MS / SCAN_CONCURRENCY 一一对应：250ms 够局域网设备应答，
# 48 并发能把 254 个地址压到 6 批，又不至于在开发机上瞬间打开上百个连接。
PROBE_TIMEOUT_SECONDS = 0.25
SCAN_WORKERS = 48
DISCOVERY_RETRY_SECONDS = 30


def hermes_home() -> Path:
    """Actual Hermes data root (native Windows: %LOCALAPPDATA%\\hermes)."""
    return _hermes_home()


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
    # 不能直接用 Path(...).name：Windows 路径在 Linux 上不会按反斜杠切分，
    # 结果会把整条路径当成项目名。按两种分隔符切分，和 shared/board.mjs 保持一致。
    parts = [part for part in re.split(r"[\\/]+", str(cwd)) if part]
    return _clamp(parts[-1] if parts else "", PROJECT_LABEL_MAX)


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


def usable_ipv4_subnet(address) -> str:
    """把 IPv4 地址归到可扫描的 /24 前缀，不可用时返回空串。

    规则与 packages/shared/src/discovery.mjs 的 usableIpv4Subnet 一一对应：
    只认点分十进制、跳过回环 / 未指定 / APIPA，两个宿主才不会扫到不同的网段。
    """
    octets = str(address or "").strip().split(".")
    if len(octets) != 4:
        return ""
    values = []
    for octet in octets:
        # 不用 str.isdigit()：它会放过全角数字等 Unicode 字符。
        if not octet or len(octet) > 3 or not all("0" <= char <= "9" for char in octet):
            return ""
        value = int(octet)
        if value > 255:
            return ""
        values.append(value)
    if values[0] in (0, 127):
        return ""
    if values[0] == 169 and values[1] == 254:
        return ""
    return ".".join(str(value) for value in values[:3])


def local_subnets() -> list:
    """本机可用 IPv4 地址所属的 /24 前缀（去重、排序）。

    Python 标准库拿不到 os.networkInterfaces() 那样的接口列表，只能反查主机名
    再补一个出站地址；过滤规则与 shared/discovery.mjs 保持一致，保证两个宿主
    找到的是同一批网段。排序让多网段机器的扫描顺序固定。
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

    subnets = {usable_ipv4_subnet(address) for address in candidates}
    return sorted(subnet for subnet in subnets if subnet)


def candidate_hosts(subnets) -> list:
    """把网段前缀展开成候选地址；只扫 1..254，不碰网络地址和广播地址。"""
    # 用 dict 去重，和 JS 版 candidateHosts 的 Set 语义一致。
    hosts = dict.fromkeys(f"{subnet}.{host}" for subnet in subnets for host in range(1, 255))
    return list(hosts)


def probe_device(ip: str, timeout: float = PROBE_TIMEOUT_SECONDS):
    """Return the device base URL when ip answers with an AI Passport health reply."""
    try:
        with urlopen(f"http://{ip}:{DEVICE_PORT}{HEALTH_PATH}", timeout=timeout) as response:
            # 健康响应很小，只读前 4KB，避免异常设备把请求拖住。
            payload = json.loads(response.read(4096).decode("utf-8", "replace"))
    except Exception:
        return None
    if not isinstance(payload, dict) or payload.get("device") != DEVICE_NAME:
        return None
    return f"http://{ip}:{DEVICE_PORT}"


def discover_device(timeout: float = PROBE_TIMEOUT_SECONDS, workers: int = SCAN_WORKERS):
    hosts = candidate_hosts(local_subnets())
    if not hosts:
        return None
    # 按批探测而不是把所有地址一次性丢进线程池：每批最多 workers 个并发，
    # 一个 /24 最多 6 批。每批必须像 JS 版 Promise.all 那样**整批跑完**再按
    # 地址顺序取第一个命中；如果边迭代 pool.map 边 return，map 的清理逻辑会
    # 取消还没开始的任务，命中后续批次的行为就不可预测了。
    batch_size = max(1, int(workers))
    with ThreadPoolExecutor(max_workers=batch_size) as pool:
        for start in range(0, len(hosts), batch_size):
            batch = hosts[start:start + batch_size]
            results = list(pool.map(lambda host: probe_device(host, timeout), batch))
            found = next((result for result in results if result), None)
            if found:
                return found
    return None


def write_device_config(config_path: Path, url: str, token: str = "") -> None:
    """原子写入设备地址。

    与 JS 侧 shared/config.mjs 的 save() 保持同样的形状：先写临时文件再
    os.replace，进程被杀时不会留下半截 JSON。发现和配置写入都不猜 token。
    """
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
        """生成上屏快照。规则与固件 agent_board 及 shared/board.mjs 保持一致：
        idle 不上屏、运行中 2 小时、完成/失败 15 分钟、每来源 8 条、整板 16 条。
        """
        now_ms = int(time.time() * 1000)
        with self.lock:
            for sid, session in list(self.sessions.items()):
                state = session.get("state")
                limit = RUNNING_RETENTION_MS if state == "running" else FINISHED_RETENTION_MS
                age = now_ms - int(session.get("updatedAt") or 0)
                if state == "idle" or age > limit:
                    self.sessions.pop(sid, None)
            live = list(self.sessions.values())

        # 项目优先级取组内最高（数值最小）的状态，与固件 build_project_ranks 一致。
        project_rank = {}
        for session in live:
            rank = STATE_RANK.get(session["state"], 3)
            project = session["project"]
            if project not in project_rank or rank < project_rank[project]:
                project_rank[project] = rank

        live.sort(key=lambda s: (
            project_rank.get(s["project"], 3),
            s["project"],
            STATE_RANK.get(s["state"], 3),
            s["session"],
            s["id"],
        ))

        sessions = []
        # Hermes 只有一个来源；和 JS 宿主一样先按每来源上限截断，再受整板上限约束。
        limit = min(SOURCE_SESSIONS_MAX, BOARD_MAX_SESSIONS)
        for session in live[:limit]:
            sessions.append({k: v for k, v in session.items() if k != "labelSource"})

        counts = {"running": 0, "done": 0, "error": 0, "idle": 0}
        for session in sessions:
            if session["state"] in counts:
                counts[session["state"]] += 1
        counts["total"] = len(sessions)
        return {"source": SOURCE, "sessions": sessions, "counts": counts}


class HermesRuntime:
    def __init__(self):
        self.home = hermes_home()
        # Legacy file kept for reference/tests; the runtime reads the shared config.
        self.config_path = self.home / "agent-notice.json"
        self.board = HermesBoard()
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._heartbeat, daemon=True)
        self._thread.start()

    def _config(self):
        # Complete env binding takes precedence; otherwise read the shared active device.
        # Every heartbeat re-reads the file, so a pairing completed by another host is picked up.
        effective = load_active_device_config()
        if not effective:
            return None
        return {"url": effective["deviceUrl"], "token": effective.get("token", "")}

    def _push(self) -> None:
        config = self._config()
        if not config:
            return
        snapshot = self.board.snapshot()
        try:
            result = push_board(
                config["url"],
                config["token"],
                snapshot["source"],
                snapshot["sessions"],
                snapshot["counts"],
                timeout=2.0,
            )
            issue_result = handle_push_result(
                {"deviceId": config.get("deviceId", ""), "deviceUrl": config["url"]},
                result,
                host="hermes",
            )
            if issue_result.get("recorded"):
                print(f"[agent-notice] {format_device_issue(issue_result.get('issue'))}", file=sys.stderr)
        except Exception:
            # Hooks must never block or crash Hermes because the device is offline.
            pass

    def _heartbeat(self) -> None:
        while not self._stop.wait(HEARTBEAT_SECONDS):
            # No automatic LAN discovery in hosts: pairing goes through the shared setup page.
            if self._config() is None:
                continue
            self._push()

    def event(self, name: str, **payload) -> None:
        self.board.apply(name, payload)


# --------------------------------------------------------------- setup server

SETUP_SERVER_SCRIPT = Path(__file__).with_name("agent_notice_setup_server.py")
SETUP_DESCRIPTOR_NAME = "setup-web.json"


def _setup_descriptor_path(paths=None) -> Path:
    paths = paths or resolve_shared_paths()
    return paths["hosts_dir"] / "hermes" / SETUP_DESCRIPTOR_NAME


def _pid_alive_posix(pid) -> bool:
    if not pid:
        return False
    try:
        os.kill(int(pid), 0)
        return True
    except PermissionError:
        # The process exists but is owned by another user.
        return True
    except OSError:
        return False
    except Exception:
        return False


def _read_proc_cmdline(pid):
    try:
        return Path(f"/proc/{int(pid)}/cmdline").read_text(encoding="utf-8", errors="replace").replace("\0", " ")
    except OSError:
        return None


def _pid_alive_windows(pid) -> bool:
    """Safe Windows process check using OpenProcess/GetExitCodeProcess.

    Never calls os.kill(pid, 0): CPython maps signal 0 on Windows to
    TerminateProcess, which would kill the setup-server we are checking.
    The process image must also look like a Python executable to reduce PID
    reuse false positives.
    """
    if not pid:
        return False
    try:
        import ctypes
        from ctypes import wintypes
    except Exception:
        return False
    try:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
        kernel32.GetExitCodeProcess.restype = wintypes.BOOL
        kernel32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
        kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel32.OpenProcess(0x1000, False, int(pid))  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return False
        try:
            exit_code = wintypes.DWORD()
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                return False
            if exit_code.value != 259:  # STILL_ACTIVE
                return False
            size = wintypes.DWORD(1024)
            buffer = ctypes.create_unicode_buffer(1024)
            if kernel32.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(size)):
                image = os.path.basename(buffer.value).lower()
                if "python" not in image:
                    return False
            return True
        finally:
            try:
                kernel32.CloseHandle(handle)
            except Exception:
                pass
    except Exception:
        return False


def _pid_alive(pid, platform_is_windows=None, verify_setup=False) -> bool:
    """Return whether pid is alive without side effects (safe on Windows)."""
    if platform_is_windows is None:
        platform_is_windows = os.name == "nt"
    if platform_is_windows:
        return _pid_alive_windows(pid)
    alive = _pid_alive_posix(pid)
    if not alive:
        return False
    if verify_setup:
        cmdline = _read_proc_cmdline(pid)
        if cmdline is not None and "agent_notice_setup_server.py" not in cmdline:
            return False
    return True


def read_setup_descriptor(paths=None):
    path = _setup_descriptor_path(paths)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None
    if not _pid_alive(data.get("pid"), verify_setup=True) or not isinstance(data.get("url"), str):
        try:
            path.unlink()
        except OSError:
            pass
        return None
    return data


def spawn_setup_server(open_browser=False, paths=None, env=None) -> bool:
    paths = paths or resolve_shared_paths()
    env = os.environ if env is None else env
    data_dir = _setup_descriptor_path(paths).parent
    ensure_private_dir(data_dir)
    lock = data_dir / "setup-web.lock"
    try:
        fd = os.open(str(lock), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            os.write(fd, str(os.getpid()).encode("utf-8"))
        finally:
            os.close(fd)
    except FileExistsError:
        try:
            if time.time() - lock.stat().st_mtime > 30:
                lock.unlink()
        except OSError:
            pass
        return False
    except OSError:
        return False
    try:
        cmd = [sys.executable, str(SETUP_SERVER_SCRIPT)]
        if open_browser:
            cmd.append("--open")
        kwargs = {
            "cwd": str(data_dir),
            "env": dict(env),
            "stdin": subprocess.DEVNULL,
            "stdout": subprocess.DEVNULL,
            "stderr": subprocess.DEVNULL,
            "close_fds": True,
        }
        if os.name == "nt":
            kwargs["creationflags"] = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
        else:
            kwargs["start_new_session"] = True
        subprocess.Popen(cmd, **kwargs)
        return True
    except Exception:
        return False
    finally:
        try:
            lock.unlink()
        except OSError:
            pass


def ensure_setup_server(open_browser=False, timeout=5.0, paths=None):
    paths = paths or resolve_shared_paths()
    existing = read_setup_descriptor(paths)
    if existing:
        if open_browser:
            try:
                from agent_notice_setup_server import open_setup_url
                open_setup_url(existing.get("url", ""))
            except Exception:
                pass
        return existing
    spawned = spawn_setup_server(open_browser=open_browser, paths=paths)
    deadline = time.time() + timeout
    while time.time() < deadline:
        existing = read_setup_descriptor(paths)
        if existing:
            return existing
        if not spawned:
            # Another process may be starting it; keep waiting for its descriptor.
            time.sleep(0.1)
            continue
        time.sleep(0.1)
    return None


CLAIM_TTL_MS = 2 * 60 * 1000


def _quick_setup_state(paths, env=None):
    env = os.environ if env is None else env
    override = inspect_env_override(env)
    if override["mode"] == "complete":
        return "ready"
    if override["mode"] == "incomplete":
        return "env-override-incomplete"
    registry = read_registry(paths)
    if registry["status"] in ("corrupt", "unsupported-version", "io-error"):
        return "config-corrupt"
    migration = migration_summary(paths)
    if registry["status"] == "missing":
        # Migration candidates must be checked before "unconfigured": the shared
        # registry may not exist yet while legacy host configs are present.
        if migration["candidates"]:
            return "migration"
        return "unconfigured"
    if registry["config"]["activeDeviceId"]:
        return "ready"
    if migration["candidates"]:
        return "migration"
    if registry["config"]["devices"]:
        return "ambiguous"
    return "unconfigured"


def claim_auto_setup(host="hermes", paths=None, env=None):
    """Machine-level first-run marker; shared with the JS hosts' onboarding.json.

    Writes a pending claim with a TTL; the host confirms after the setup service
    is actually available and releases on failure.
    """
    env = os.environ if env is None else env
    paths = paths or resolve_shared_paths(env)
    support = detect_local_setup_support(env)
    if not support["ok"]:
        return {"open": False, "unsupported": True, "reason": support["reason"]}
    state = _quick_setup_state(paths, env)
    if state not in ("unconfigured", "ambiguous", "migration", "env-override-incomplete"):
        return {"open": False, "state": state, "reason": "already-configured"}
    now_ms = int(time.time() * 1000)
    with file_lock(paths["lock_file"]):
        try:
            marker = json.loads(paths["onboarding_file"].read_text(encoding="utf-8"))
        except Exception:
            marker = None
        if marker and marker.get("shownAt"):
            return {"open": False, "state": state, "reason": "already-shown"}
        pending = marker.get("pending") if isinstance(marker, dict) else None
        if isinstance(pending, dict):
            try:
                expires_ms = datetime.fromisoformat(str(pending.get("expiresAt", "")).replace("Z", "+00:00")).timestamp() * 1000
            except Exception:
                expires_ms = 0
            if expires_ms > now_ms:
                return {"open": False, "state": state, "reason": "already-claimed"}
        claim_id = secrets.token_hex(12)
        expires_at = iso_now(now_ms + CLAIM_TTL_MS)
        ensure_private_dir(paths["onboarding_file"].parent)
        write_file_atomic(paths["onboarding_file"], json.dumps({
            "version": 2,
            "pending": {
                "claimId": claim_id,
                "host": host,
                "state": state,
                "createdAt": iso_now(now_ms),
                "expiresAt": expires_at,
            },
        }, ensure_ascii=False, indent=2) + "\n")
    return {"open": True, "state": state, "claimId": claim_id, "expiresAt": expires_at}


def confirm_auto_setup(claim_id, host="hermes", paths=None, env=None):
    claim_id = str(claim_id or "")
    if not claim_id:
        return False
    paths = paths or resolve_shared_paths(env)
    with file_lock(paths["lock_file"]):
        try:
            marker = json.loads(paths["onboarding_file"].read_text(encoding="utf-8"))
        except Exception:
            return False
        pending = marker.get("pending") if isinstance(marker, dict) else None
        if not isinstance(pending, dict) or pending.get("claimId") != claim_id:
            return False
        ensure_private_dir(paths["onboarding_file"].parent)
        write_file_atomic(paths["onboarding_file"], json.dumps({
            "version": 2,
            "shownAt": iso_now(),
            "host": host,
            "state": pending.get("state", ""),
            "claimId": claim_id,
        }, ensure_ascii=False, indent=2) + "\n")
        return True


def release_auto_setup(claim_id, paths=None, env=None):
    claim_id = str(claim_id or "")
    if not claim_id:
        return False
    paths = paths or resolve_shared_paths(env)
    with file_lock(paths["lock_file"]):
        try:
            marker = json.loads(paths["onboarding_file"].read_text(encoding="utf-8"))
        except Exception:
            return False
        pending = marker.get("pending") if isinstance(marker, dict) else None
        if not isinstance(pending, dict) or pending.get("claimId") != claim_id:
            return False
        try:
            paths["onboarding_file"].unlink()
        except OSError:
            pass
        return True


def maybe_open_setup(paths=None, env=None):
    claim = claim_auto_setup(paths=paths, env=env)
    if not claim.get("open"):
        return claim
    paths = paths or resolve_shared_paths(env)
    try:
        existing = read_setup_descriptor(paths)
        if existing:
            try:
                from agent_notice_setup_server import open_setup_url
                open_setup_url(existing.get("url", ""))
            except Exception:
                pass
            confirm_auto_setup(claim["claimId"], host="hermes", paths=paths, env=env)
            claim["service"] = "existing"
            return claim
        spawned = spawn_setup_server(open_browser=True, paths=paths, env=env)
        claim["spawned"] = spawned
        if spawned:
            deadline = time.time() + 2.0
            ready = None
            while time.time() < deadline:
                ready = read_setup_descriptor(paths)
                if ready:
                    break
                time.sleep(0.1)
            if ready:
                confirm_auto_setup(claim["claimId"], host="hermes", paths=paths, env=env)
            # Otherwise leave the pending claim for its TTL; never write shownAt
            # before the service is actually reachable.
        else:
            release_auto_setup(claim["claimId"], paths=paths, env=env)
        return claim
    except Exception:
        try:
            release_auto_setup(claim["claimId"], paths=paths, env=env)
        except Exception:
            pass
        raise


_first_session_lock = threading.Lock()
_first_session_started = False


def _run_background_migration():
    support = detect_local_setup_support()
    if not support["ok"]:
        return
    try:
        run_migration(host="hermes", retry=True)
    except Exception:
        pass


def _start_first_session_work():
    global _first_session_started
    with _first_session_lock:
        if _first_session_started:
            return
        _first_session_started = True

    def worker():
        _run_background_migration()
        try:
            maybe_open_setup()
        except Exception:
            pass

    threading.Thread(target=worker, daemon=True).start()


# ------------------------------------------------------------- slash / CLI

def _command_status():
    shared = describe_shared_config()
    issue = read_device_issue()
    issue_text = format_device_issue(issue) if issue else ""

    def suffix(text):
        return f"{text} {issue_text}".strip()

    override = shared.get("override") or {}
    if override.get("mode") == "complete":
        prefix = (f"AI Passport environment override (complete URL+token): {override.get('deviceUrl')} "
                  f"(token {'provided' if override.get('hasToken') else 'empty'}).")
    elif override.get("mode") == "incomplete":
        prefix = (f"AI Passport environment override is incomplete ({override.get('kind')}): "
                  f"{override.get('reason')}. Set both AGENT_NOTICE_DEVICE_URL and AGENT_NOTICE_TOKEN or unset both.")
    else:
        prefix = ""
    if shared["status"] != "ok":
        base = f"AI Passport shared config: {shared['status']}{(' (' + shared['error'] + ')') if shared.get('error') else ''}"
        return suffix(f"{prefix} {base}")
    if not shared.get("active"):
        return suffix(f"{prefix} AI Passport is not configured. Run /agent-notice setup to open the local setup page.")
    active = shared["active"]
    source = "environment override" if active.get("source") == "env" else "shared config"
    return suffix(
        f"{prefix} AI Passport active device ({source}): {active.get('deviceId') or '(env override)'} -> {active['deviceUrl']} "
        f"(token {'saved' if active.get('hasToken') else 'not set'}; shared config {shared['path']}). "
        "Open /agent-notice setup for USB provisioning or network pairing."
    )


def handle_command(raw_args: str = "") -> str:
    args = (raw_args or "").strip().split()
    sub = args[0].lower() if args else "status"
    if sub in ("setup", "url", "open"):
        support = detect_local_setup_support()
        if not support["ok"]:
            return f"AI Passport local setup is unsupported in this environment: {support['reason']}"
        info = ensure_setup_server(open_browser=True)
        if not info:
            return "AI Passport setup service could not be started. Run Hermes on the same Windows/macOS login session as the USB device and browser."
        return f"AI Passport setup page (session-scoped): {info.get('url')}"
    if sub == "migrate":
        try:
            result = run_migration(host="hermes", retry=True)
            summary = migration_summary()
            return (
                f"Legacy config migration: {result.get('status')} "
                f"(applied {len(result.get('applied', []))}, remaining candidates {len(summary.get('candidates', []))})"
            )
        except Exception as error:
            return f"Legacy config migration failed: {error}"
    if sub == "status":
        return _command_status()
    return "Usage: /agent-notice status | setup | migrate"


def _cli_setup_argparse(subparser):
    subs = subparser.add_subparsers(dest="agent_notice_command")
    subs.add_parser("status", help="Show the shared active device (no token)")
    subs.add_parser("setup", help="Start the local setup server and open the page")
    subs.add_parser("migrate", help="Retry legacy config migration")


def _cli_handler(args):
    command = getattr(args, "agent_notice_command", None) or "status"
    print(handle_command(command))


def register(ctx):
    runtime = HermesRuntime()
    # Start legacy migration in the background; never block register().
    threading.Thread(target=_run_background_migration, daemon=True).start()
    hooks = {
        "on_session_start": lambda **kw: (runtime.event("start", **kw), _start_first_session_work()),
        "pre_llm_call": lambda **kw: runtime.event("running", **kw),
        "post_llm_call": lambda **kw: runtime.event("done", **kw),
        "on_session_end": lambda **kw: runtime.event("end", **kw),
    }
    for name, callback in hooks.items():
        try:
            ctx.register_hook(name, callback)
        except Exception:
            pass
    register_command = getattr(ctx, "register_command", None)
    if callable(register_command):
        try:
            register_command("agent-notice", handle_command, description="AI Passport setup/status")
        except Exception:
            pass
    register_cli = getattr(ctx, "register_cli_command", None)
    if callable(register_cli):
        try:
            register_cli(
                name="agent-notice",
                help="AI Passport setup and status",
                setup_fn=_cli_setup_argparse,
                handler_fn=_cli_handler,
            )
        except Exception:
            pass
