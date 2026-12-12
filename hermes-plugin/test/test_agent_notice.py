import unittest

from agent_notice import HermesBoard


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


if __name__ == "__main__":
    unittest.main()
