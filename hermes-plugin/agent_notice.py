"""Agent Notice plugin for Hermes.

Hermes plugin hooks are in-process Python callbacks. This module keeps a small
board state and pushes full snapshots to the AI Passport HTTP API every 5s.
"""

from __future__ import annotations

import json
import os
import re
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
        idle 不上屏、运行中 2 小时、完成/失败 15 分钟、每来源 8 条、整板 12 条。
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
