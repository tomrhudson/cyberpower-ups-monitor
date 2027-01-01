from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from ups_monitor.db import Database, validate_payload
from ups_monitor.server import build_summary

from tests.helpers import sample_payload


class DatabaseTests(unittest.TestCase):
    def test_accepts_numeric_schema_version_one(self) -> None:
        for token in ("1", "1.0", "1e0"):
            with self.subTest(token=token):
                payload = sample_payload()
                payload["schema_version"] = json.loads(token)
                self.assertEqual(validate_payload(payload)["schema_version"], 1)

    def test_rejects_invalid_schema_versions(self) -> None:
        for invalid in (True, False, 0, 2, 1.5, "1", None, [], {}):
            with self.subTest(version=invalid):
                payload = sample_payload()
                payload["schema_version"] = invalid
                with self.assertRaisesRegex(ValueError, "unsupported schema_version"):
                    validate_payload(payload)

    def test_rejects_missing_schema_version(self) -> None:
        payload = sample_payload()
        del payload["schema_version"]
        with self.assertRaisesRegex(ValueError, "unsupported schema_version"):
            validate_payload(payload)

    def test_hid_samples_and_legacy_history(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            db = Database(Path(folder) / "test.sqlite3")
            payload = sample_payload()
            db.ingest(validate_payload(payload))
            self.assertIsNone(db.list_devices({}, 600)[0]["apparent_power_va"])
            for watts, va, load in [(240, 255, 24), (0, 0, 0)]:
                payload["sample"].update(power_watts=watts, apparent_power_va=va,
                                         load_percent=load, output_voltage=121,
                                         power_measurement="HID instantaneous real power")
                db.ingest(validate_payload(payload))
            latest = db.list_devices({}, 600)[0]
            self.assertEqual(latest["power_measurement"], "HID instantaneous real power")
            self.assertEqual(latest["apparent_power_va"], 0)
            history = db.device_history("TEST123", 6, 2)
            self.assertEqual([r["apparent_power_va"] for r in history], [255, 0])
            self.assertEqual([r["power_watts"] for r in history], [240, 0])
            self.assertEqual([r["load_percent"] for r in history], [24, 0])
            self.assertEqual([r["output_voltage"] for r in history], [121, 121])

    def test_reject_invalid_apparent_power(self) -> None:
        for invalid in [-1, float("nan"), float("inf"), False, "12", {}]:
            payload = sample_payload()
            payload["sample"]["apparent_power_va"] = invalid
            with self.assertRaises(ValueError):
                validate_payload(payload)

    def test_ingest_and_list_devices(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            database = Database(Path(temporary) / "monitor.sqlite3")
            payload = validate_payload(sample_payload())
            database.ingest(payload)
            database.ingest(payload)

            devices = database.list_devices(
                {
                    "TEST123": {
                        "name": "Main Rack UPS",
                        "location": "Rack",
                        "order": 1,
                    },
                    "PENDING": {
                        "name": "Office UPS",
                        "model": "AVRG750U",
                        "order": 2,
                    },
                    "RETIRED": {
                        "name": "Legacy UPS",
                        "model": "OR700LCDRM1U",
                        "active": False,
                        "order": 3,
                    },
                },
                stale_after_seconds=999999999,
            )
            events = database.recent_events(10)
            metrics = database.metrics(
                {
                    "TEST123": {"name": "Main Rack UPS"},
                    "RETIRED": {
                        "name": "Legacy UPS",
                        "model": "OR700LCDRM1U",
                        "active": False,
                    },
                },
                stale_after_seconds=999999999,
            )

        self.assertEqual(len(devices), 3)
        self.assertEqual(devices[0]["name"], "Main Rack UPS")
        self.assertTrue(devices[0]["online"])
        self.assertEqual(devices[1]["status"], "offline")
        self.assertFalse(devices[2]["active"])
        self.assertEqual(len(events), 1)
        self.assertIn('serial="TEST123"', metrics)
        self.assertNotIn('serial="RETIRED"', metrics)

        summary = build_summary(devices)
        self.assertEqual(summary["total"], 2)
        self.assertEqual(summary["online"], 1)
        self.assertEqual(summary["offline"], 1)
        self.assertEqual(summary["inactive"], 1)

    def test_device_configuration_exposes_power_role_metadata(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            database = Database(Path(temporary) / "monitor.sqlite3")
            database.ingest(validate_payload(sample_payload()))
            devices = database.list_devices(
                {
                    "TEST123": {
                        "name": "Dedicated RPS UPS",
                        "role": "SmartPower backup",
                        "power_path": "UPS → UniFi RPS AC input",
                        "runtime_note": "Runtime reflects the RPS idle state.",
                    }
                },
                stale_after_seconds=999999999,
            )

        self.assertEqual(devices[0]["role"], "SmartPower backup")
        self.assertEqual(
            devices[0]["power_path"], "UPS → UniFi RPS AC input"
        )
        self.assertEqual(
            devices[0]["runtime_note"], "Runtime reflects the RPS idle state."
        )
        self.assertTrue(devices[0]["active"])

    def test_rejects_control_like_or_invalid_status(self) -> None:
        payload = sample_payload()
        payload["sample"]["status"] = "shutdown"
        with self.assertRaisesRegex(ValueError, "invalid sample status"):
            validate_payload(payload)


if __name__ == "__main__":
    unittest.main()
