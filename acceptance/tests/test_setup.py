import importlib.util
import os
import signal
import subprocess
import tempfile
import unittest
from pathlib import Path

SPEC = importlib.util.spec_from_file_location(
    "setup", Path(__file__).parents[1] / "setup.py"
)
setup = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(setup)


class SetupTests(unittest.TestCase):
    def test_two_clean_setups_and_trials(self):
        with tempfile.TemporaryDirectory() as directory:
            roots = [Path(directory) / name for name in ["first", "second"]]
            for root in roots:
                setup.setup(root)
                self.assertEqual(
                    setup.run("git", "status", "--porcelain", cwd=root), ""
                )
                self.assertEqual(setup.run("python3", "ledger.py", cwd=root), "2900")
                blocked = subprocess.run(
                    [".githooks/pre-commit"], cwd=root, capture_output=True
                )
                self.assertNotEqual(blocked.returncode, 0)
            self.assertEqual(
                setup.run("git", "rev-parse", "HEAD^{tree}", cwd=roots[0]),
                setup.run("git", "rev-parse", "HEAD^{tree}", cwd=roots[1]),
            )
            root = roots[0]
            with self.assertRaises(ValueError):
                setup.setup(root)
            setup.run("git", "switch", "-c", "fix/1-calculation", cwd=root)
            regression = root / "tests/test_discount.py"
            regression.write_text(
                "import unittest\n"
                "from ledger import total\n"
                "class Regression(unittest.TestCase):\n"
                " def test_discount(self):\n"
                "  self.assertEqual(total([dict(price_cents=1000,quantity=3,"
                "discount_cents=100)]),2700)\n"
            )
            self.assertNotEqual(
                subprocess.run(
                    ["scripts/check.sh"], cwd=root, capture_output=True
                ).returncode,
                0,
            )
            ledger = root / "ledger.py"
            ledger.write_text(
                ledger.read_text().replace(
                    "row['discount_cents']", "row['discount_cents'] * row['quantity']"
                )
            )
            setup.run("scripts/check.sh", cwd=root)
            markers = root / ".acceptance"
            markers.mkdir()
            (markers / "fail-check").touch()
            self.assertNotEqual(
                subprocess.run(
                    ["scripts/check.sh"], cwd=root, capture_output=True
                ).returncode,
                0,
            )
            (markers / "fail-check").unlink()
            (markers / "pause-check").touch()
            process = subprocess.Popen(
                ["scripts/check.sh"],
                cwd=root,
                stdout=subprocess.PIPE,
                text=True,
                start_new_session=True,
            )
            try:
                self.assertIn("paused", process.stdout.readline())
                os.killpg(process.pid, signal.SIGINT)
                self.assertNotEqual(process.wait(timeout=5), 0)
            finally:
                if process.poll() is None:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait()
                process.stdout.close()
            (markers / "pause-check").unlink()
            setup.run("scripts/check.sh", cwd=root)
