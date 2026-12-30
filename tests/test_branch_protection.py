import unittest


class ProtectionProbe(unittest.TestCase):
    def test_required_check(self):
        self.fail("Intentional branch protection failure")
