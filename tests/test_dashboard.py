import shutil
import subprocess
import unittest
from pathlib import Path


class DashboardTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "Dashboard tests require Node.js 18+")
    def test_device_history(self):
        script = Path(__file__).with_name("dashboard.test.js")
        result = subprocess.run(
            ["node", "--test", str(script)], capture_output=True, text=True, timeout=15
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
