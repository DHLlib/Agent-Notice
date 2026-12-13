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
    HermesBoard,
    HermesRuntime,
    discover_device,
    local_subnets,
    probe_device,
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


class HermesDiscoveryTest(unittest.TestCase):
    def test_probe_accepts_only_ai_passport(self):
        with mock.patch("agent_notice.urlopen", return_value=_FakeResponse({"device": "AI Passport"})):
            self.assertEqual(probe_device("192.168.3.78"), "http://192.168.3.78:8080")
        with mock.patch("agent_notice.urlopen", return_value=_FakeResponse({"device": "router"})):
            self.assertIsNone(probe_device("192.168.3.79"))
        with mock.patch("agent_notice.urlopen", side_effect=OSError("refused")):
            self.assertIsNone(probe_device("192.168.3.80"))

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
                os.environ, {"AGENT_NOTICE_DEVICE_URL": "http://192.168.3.78:8080/"}, clear=False
            ):
                self.assertEqual(
                    runtime._config(), {"url": "http://192.168.3.78:8080", "token": ""}
                )

    def test_missing_config_returns_none(self):
        with temp_dir() as tmp:
            runtime = self._runtime(tmp)
            with mock.patch.dict(os.environ, {"AGENT_NOTICE_DEVICE_URL": ""}, clear=False):
                self.assertIsNone(runtime._config())


if __name__ == "__main__":
    unittest.main()
