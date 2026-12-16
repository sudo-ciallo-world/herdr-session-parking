import ast
from pathlib import Path
import unittest


class HiddenProcessTests(unittest.TestCase):
    def test_verification_and_deployment_children_are_windowless_at_creation(self):
        root = Path(__file__).resolve().parent
        for name in ("deploy_listener.py", "deploy_verify.py", "verify_broker.py",
                     "verify_omp_runtime.py", "verify_omp_review.py", "verify_restart.py"):
            tree = ast.parse((root / name).read_text(encoding="utf-8"))
            calls = [node for node in ast.walk(tree)
                     if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                     and isinstance(node.func.value, ast.Name)
                     and node.func.value.id == "subprocess"
                     and node.func.attr in ("run", "Popen", "call", "check_call", "check_output")]
            self.assertTrue(calls, name)
            for call in calls:
                with self.subTest(file=name, line=call.lineno):
                    flags = next((item.value for item in call.keywords
                                  if item.arg == "creationflags"), None)
                    self.assertIsInstance(flags, ast.Attribute)
                    self.assertEqual(ast.unparse(flags), "subprocess.CREATE_NO_WINDOW")


if __name__ == "__main__":
    unittest.main()
