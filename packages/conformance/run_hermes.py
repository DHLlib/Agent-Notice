#!/usr/bin/env python3
"""Hermes 看板一致性测试。

读取与 JS 宿主完全相同的那份用例（packages/conformance/board-cases.json），
驱动 hermes-plugin/agent_notice.py 里的 HermesBoard，再和 hermes-expected.json
对比。

为什么单独写 Python runner：Hermes 是 Python 插件，import 不了
packages/shared/test/harness.mjs；但用例文件、时间冻结方式和归一化字段必须
和 JS harness 一致，否则“通过”没有可比性：
  - 步骤类型 start/run/done/error/idle/end，at 是相对 baseTimeMs 的偏移；
  - 取快照前把时钟推进到 snapshotAt；
  - 只比较 id / project / session / state 四个字段（和固件会话结构对齐）。

用法：
  python packages/conformance/run_hermes.py            校验当前行为是否仍等于期望文件
  python packages/conformance/run_hermes.py --record   按当前实现重录期望文件
  python packages/conformance/run_hermes.py --strict   额外要求看板语义与 JS 宿主一致

hermes-expected.json 记录的是 **Hermes 自己当前的基线行为**，不是“跨宿主一致”
的证明。每次运行都会打印 Hermes 与 JS 宿主 golden 的逐用例对比；两边的差异
（排序、保留策略）属于已知问题，不回写进期望文件来掩盖。

JS 对照数据来自 packages/shared/test/golden/*.json（由 record-golden.mjs 录制），
所以这个脚本不需要 Node 也能跑。
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
CASES_PATH = HERE / "board-cases.json"
EXPECTED_PATH = HERE / "hermes-expected.json"
GOLDEN_DIR = REPO_ROOT / "packages" / "shared" / "test" / "golden"
PLUGIN_DIR = REPO_ROOT / "hermes-plugin"
REFERENCE_HOST = "openclaw"

SESSION_FIELDS = ("id", "project", "session", "state")

# 步骤类型 → HermesBoard.apply 的事件名。Hermes 没有 idle / interrupt 钩子，
# 所以 idle 不映射：和 OpenClaw 一样记为 unsupported，而不是编一个假事件让
# 用例“通过”。
HERMES_EVENTS = {
    "start": "start",
    "run": "running",
    "done": "done",
    "error": "error",
    "end": "end",
}

# HermesBoard 用标准库 time.time() 记 updatedAt。agent_notice.time 引用的就是
# time 模块本身，所以这里替换的是同一个对象；等价于 JS harness 冻结 Date.now。
# 退出时必须还原，否则会影响同一进程里后续的测试。
_REAL_TIME = time.time


def freeze_clock(at_ms: float) -> None:
    time.time = lambda: at_ms / 1000.0


def thaw_clock() -> None:
    time.time = _REAL_TIME


def load_plugin():
    """按 Hermes 的加载方式把插件模块放进 sys.path 再 import。"""
    if str(PLUGIN_DIR) not in sys.path:
        sys.path.insert(0, str(PLUGIN_DIR))
    import agent_notice

    return agent_notice


def load_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def normalize(sessions):
    """只保留跨宿主可比的四个字段，和 JS harness 的 normalizeSessions 一致。"""
    return [{field: session.get(field) for field in SESSION_FIELDS} for session in sessions]


def step_payload(step: dict) -> dict:
    payload = {"session_id": step["id"], "cwd": step.get("cwd", "")}
    if step.get("prompt"):
        payload["prompt"] = step["prompt"]
    if step.get("title"):
        # Hermes 的标签优先级：session_title > 第一条 prompt > #id。
        payload["session_title"] = step["title"]
    return payload


def run_case(module, case: dict, base_time_ms: int) -> dict:
    board = module.HermesBoard()
    for step in case["steps"]:
        event = HERMES_EVENTS.get(step["type"])
        if event is None:
            return {"supported": False, "reason": f'no event for step type "{step["type"]}"'}
        freeze_clock(base_time_ms + step["at"])
        board.apply(event, step_payload(step))
    freeze_clock(base_time_ms + case.get("snapshotAt", 0))
    # 真实推送路径是 HermesRuntime._push → board.snapshot()。Hermes 目前没有
    # 保留策略，所以没有 prune；一旦加上，它必须发生在取快照之前，这里也要
    # 跟着调用，否则测到的就不是设备真正收到的内容。
    prune = getattr(board, "prune", None)
    if callable(prune):
        prune()
    return {"supported": True, "sessions": normalize(board.snapshot()["sessions"])}


def run_all(module) -> dict:
    data = load_json(CASES_PATH)
    base_time_ms = data["baseTimeMs"]
    results = {}
    try:
        for case in data["cases"]:
            results[case["name"]] = run_case(module, case, base_time_ms)
    finally:
        thaw_clock()
    return results


def load_references() -> dict:
    references = {}
    for host in ("openclaw", "kimi", "claude"):
        path = GOLDEN_DIR / f"{host}.json"
        if path.exists():
            references[host] = load_json(path)
    return references


def summarize_sessions(result: dict) -> str:
    if not result.get("supported"):
        return f"unsupported ({result.get('reason', '')})"
    sessions = result.get("sessions") or []
    if not sessions:
        return "[]"
    return "[" + ", ".join(
        f"{session.get('id')}:{session.get('state')}:{session.get('session')}" for session in sessions
    ) + "]"


def session_set(result: dict) -> set:
    return {
        (session.get("id"), session.get("project"), session.get("session"), session.get("state"))
        for session in result.get("sessions") or []
    }


def explain_difference(actual: dict, reference: dict) -> str:
    """从两份快照本身推断差异原因，避免把解释硬编码在用例名上。"""
    if actual.get("supported") != reference.get("supported"):
        return "supported 不同：Hermes 没有该步骤对应的宿主事件"
    if not actual.get("supported"):
        return ""
    if session_set(actual) == session_set(reference):
        return "排序差异：Hermes 按插入顺序上屏，JS 宿主按项目优先级 → 状态排序"
    missing = session_set(reference) - session_set(actual)
    extra = session_set(actual) - session_set(reference)
    if not missing and extra and {state for _, _, _, state in extra} <= {"done", "error"}:
        return "保留差异：Hermes 不清理已完成会话，JS 宿主 15 分钟后已丢弃"
    if not extra and missing:
        return "Hermes 少了一些 JS 宿主仍保留的会话"
    return "会话内容不同"


def strict_problem(name: str, actual: dict, references: dict) -> str:
    """--strict 的判定：看板语义必须和 JS 宿主一致。

    - Hermes 支持该用例时，必须和每一个也支持该用例的 JS 宿主逐字段相同；
    - Hermes 不支持时，至少要有一个 JS 宿主同样不支持（属于 hook 词汇差异，
      不是看板逻辑差异），否则就是真的缺能力。
    """
    refs = {host: cases[name] for host, cases in references.items() if name in cases}
    if not refs:
        return ""
    if actual.get("supported"):
        mismatched = [
            host
            for host, result in refs.items()
            if result.get("supported") and result != actual
        ]
        if mismatched:
            reason = explain_difference(actual, refs[mismatched[0]])
            return f"与 {'/'.join(mismatched)} 不一致（{reason}）"
        return ""
    if not any(not result.get("supported") for result in refs.values()):
        return "Hermes 不支持该用例，但所有 JS 宿主都支持"
    return ""


def main(argv=None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        # Windows 控制台默认 gbk，直接输出中文会变乱码；统一按 UTF-8 输出。
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(description="Hermes board conformance")
    parser.add_argument("--record", action="store_true", help="按当前 Hermes 实现重录期望文件")
    parser.add_argument("--strict", action="store_true", help="要求看板语义与 JS 宿主一致")
    args = parser.parse_args(argv)

    module = load_plugin()
    actual = run_all(module)
    names = list(actual)

    if args.record:
        EXPECTED_PATH.write_text(
            json.dumps(actual, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        print(f"recorded {len(actual)} case(s) -> {EXPECTED_PATH.relative_to(REPO_ROOT)}")
        return 0

    expected = load_json(EXPECTED_PATH) if EXPECTED_PATH.exists() else None
    if expected is None:
        print(
            f"missing {EXPECTED_PATH.relative_to(REPO_ROOT)}; run with --record first",
            file=sys.stderr,
        )
        return 2
    references = load_references()

    baseline_failures = []
    for name in names:
        if name not in expected:
            baseline_failures.append((name, "期望文件里没有这个用例"))
        elif actual[name] != expected[name]:
            baseline_failures.append((name, "与期望文件不一致"))
    for name in expected:
        if name not in actual:
            baseline_failures.append((name, "期望文件多出这个用例"))

    print(f"Hermes board conformance - {len(names)} case(s)")
    print(f"cases:    {CASES_PATH.relative_to(REPO_ROOT)}")
    print(f"expected: {EXPECTED_PATH.relative_to(REPO_ROOT)}")
    if references:
        print("JS refs:  " + ", ".join(str(GOLDEN_DIR.relative_to(REPO_ROOT) / f"{h}.json") for h in references))
    print()

    baseline = {name: "PASS" for name in names}
    baseline.update({name: "FAIL" for name, _ in baseline_failures})
    host_columns = {
        host: {
            name: "same" if name in cases and actual.get(name) == cases[name] else "diff"
            for name in names
        }
        for host, cases in references.items()
    }

    width = max(28, max((len(name) for name in names), default=0) + 2)
    header = ["case".ljust(width), "baseline".ljust(9)] + [
        host.ljust(9) for host in references
    ]
    print("  ".join(header).rstrip())
    for name in names:
        row = [name.ljust(width), baseline[name].ljust(9)] + [
            host_columns[host][name].ljust(9) for host in references
        ]
        print("  ".join(row).rstrip())
    print()

    matched = len(names) - len(baseline_failures)
    print(f"baseline: {matched}/{len(names)} case(s) match {EXPECTED_PATH.name}")
    for name, reason in baseline_failures:
        print(f"  FAIL {name}: {reason}")

    if references:
        parity = ", ".join(
            f"{host} {sum(1 for name in names if host_columns[host][name] == 'same')}/{len(names)}"
            for host in references
        )
        print(f"JS parity: {parity}")
        # Hermes 没有 idle 钩子，而 Kimi/Claude 有；这类差异来自宿主事件词汇，
        # 不是看板实现不一致，单独点出来，避免读者误判。
        vocabulary = sorted({
            host
            for host in references
            for name in names
            if not actual[name].get("supported")
            and references[host].get(name, {}).get("supported")
        })
        if vocabulary:
            print(
                "note: "
                + "/".join(vocabulary)
                + " 支持 Hermes 没有的宿主事件（如 idle），属于 hook 词汇差异，不是看板逻辑差异"
            )

    reference = references.get(REFERENCE_HOST)
    if reference:
        diffs = [name for name in names if name in reference and actual[name] != reference[name]]
        if diffs:
            print()
            print(f"differing case(s) vs {REFERENCE_HOST}:")
            for name in diffs:
                print(f"  {name}")
                print(f"    hermes:   {summarize_sessions(actual[name])}")
                print(f"    {REFERENCE_HOST}: {summarize_sessions(reference[name])}")
                reason = explain_difference(actual[name], reference[name])
                if reason:
                    print(f"    why:      {reason}")
        else:
            print(f"\nall cases match {REFERENCE_HOST}")

    strict_failed = False
    if args.strict:
        print()
        violations = []
        for name in names:
            problem = strict_problem(name, actual[name], references)
            if problem:
                violations.append((name, problem))
        if violations:
            strict_failed = True
            print(f"strict: FAIL - {len(violations)} case(s) differ from the JS hosts")
            for name, problem in violations:
                print(f"  {name}: {problem}")
        else:
            print("strict: PASS - Hermes matches the JS hosts on every case")

    return 1 if baseline_failures or strict_failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
