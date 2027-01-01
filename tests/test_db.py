from __future__ import annotations

import json
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from ups_monitor.db import Database, add_metric, validate_payload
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
            db.ingest(payload)
            self.assertIsNone(db.list_devices({}, 600)[0]["apparent_power_va"])
            for watts, va, load in [(240, 255, 24), (0, 0, 0)]:
                payload["sample"].update(power_watts=watts, apparent_power_va=va,
                                         load_percent=load, output_voltage=121,
                                         power_measurement="HID instantaneous real power")
                db.ingest(payload)
            latest = db.list_devices({}, 600)[0]
            self.assertEqual(latest["power_measurement"], "HID instantaneous real power")
            self.assertEqual(latest["apparent_power_va"], 0)
            history = db.device_history("TEST123", 6, 2)
            self.assertEqual([r["apparent_power_va"] for r in history], [255, 0])
            self.assertEqual([r["power_watts"] for r in history], [240, 0])
            self.assertEqual([r["load_percent"] for r in history], [24, 0])
            self.assertEqual([r["output_voltage"] for r in history], [121, 121])

    def test_invalid_percentages_leave_other_telemetry_intact(self) -> None:
        for invalid in [-1, float("nan"), float("inf"), True, False, "42", "N/A", {}, []]:
            with self.subTest(invalid=invalid):
                payload = sample_payload()
                payload["sample"].update(battery_charge=invalid, load_percent=invalid)
                validated = validate_payload(payload)
                self.assertIsNone(validated["sample"]["battery_charge"])
                self.assertIsNone(validated["sample"]["load_percent"])
                self.assertEqual(validated["sample"]["power_watts"], 378.5)
                self.assertEqual(validated["events"], payload["events"])
                json.dumps(validated, allow_nan=False)

    def test_omitted_percentages_remain_unavailable(self) -> None:
        payload = sample_payload()
        del payload["sample"]["battery_charge"]
        with tempfile.TemporaryDirectory() as folder:
            db = Database(Path(folder) / "test.sqlite3")
            db.ingest(payload)
            for row in (db.list_devices({}, 180)[0], db.device_history("TEST123", 6, 1)[0]):
                self.assertIsNone(row["battery_charge"])
                self.assertIsNone(row["load_percent"])
            self.assertNotIn("ups_battery_charge_percent{", db.metrics({}, 180))

    def test_direct_ingest_percentage_storage_history_and_metrics(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            db = Database(Path(folder) / "test.sqlite3")
            expected = []
            for charge, load, pair in [
                (0, 0, (0, 0)),
                (100, 115.5, (100, 115.5)),
                (48.5, -1, (48.5, None)),
                (150, 115, (None, 115)),
                (False, 0, (None, 0)),
                (0, True, (0, None)),
                ("75", "115", (None, None)),
                (float("nan"), 115.5, (None, 115.5)),
                (72.5, float("inf"), (72.5, None)),
                (None, None, (None, None)),
            ]:
                payload = sample_payload()
                payload["sample"].update(battery_charge=charge, load_percent=load,
                                         power_measurement="HID instantaneous real power")
                db.ingest(payload)
                expected.append(pair)
                device = db.list_devices({}, 180)[0]
                self.assertEqual((device["battery_charge"], device["load_percent"]), pair)
                metrics = [line.split()[-1] for line in db.metrics({}, 180).splitlines()
                           if line.startswith("ups_battery_charge_percent{")]
                self.assertEqual(metrics, [] if pair[0] is None else [str(float(pair[0]))])
            history = db.device_history("TEST123", 6, 10)
            self.assertEqual([(r["battery_charge"], r["load_percent"]) for r in history], expected)
            with closing(db.connect()) as conn:
                rows = conn.execute(
                    "SELECT battery_charge, load_percent, payload_json FROM samples ORDER BY id"
                ).fetchall()
                self.assertEqual(len(rows), len(expected))
                for row, pair in zip(rows, expected):
                    self.assertEqual(row[:2], pair)
                    sample = json.loads(row["payload_json"])["sample"]
                    self.assertEqual((sample["battery_charge"], sample["load_percent"]), pair)

    def test_direct_ingest_rejects_invalid_status_before_any_writes(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            db = Database(Path(folder) / "test.sqlite3")
            payload = sample_payload()
            payload["sample"]["status"] = "invalid"
            with self.assertRaisesRegex(ValueError, "invalid sample status"):
                db.ingest(payload)

            with closing(db.connect()) as conn:
                for table in ("collectors", "devices", "samples", "events"):
                    with self.subTest(table=table):
                        self.assertIsNone(conn.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone())

    def test_direct_ingest_clears_invalid_charge_and_recovers(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            db = Database(Path(folder) / "test.sqlite3")
            payload = sample_payload()
            db.ingest(payload)
            payload["sample"].update(battery_charge=150, power_watts=42, apparent_power_va=48)
            db.ingest(payload)

            with closing(db.connect()) as conn:
                row = conn.execute(
                    "SELECT battery_charge, payload_json FROM samples ORDER BY id DESC LIMIT 1"
                ).fetchone()
            self.assertIsNone(row["battery_charge"])
            self.assertIsNone(json.loads(row["payload_json"])["sample"]["battery_charge"])
            self.assertEqual(payload["sample"]["battery_charge"], 150)
            self.assertEqual(db.list_devices({}, 600)[0]["apparent_power_va"], 48)
            self.assertNotIn("ups_battery_charge_percent{", db.metrics({}, 600))

            payload["sample"]["battery_charge"] = 0
            db.ingest(payload)
            history = db.device_history("TEST123", 1, 3)
            self.assertEqual([s["battery_charge"] for s in history], [100, None, 0])
            self.assertEqual([s["power_watts"] for s in history], [378.5, 42, 42])
            self.assertIn("ups_battery_charge_percent{", db.metrics({}, 600))

    def test_legacy_bad_percentages_are_unavailable_on_read(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            db = Database(Path(folder) / "test.sqlite3")
            db.ingest(sample_payload())
            for charge, load, expected in [
                (150, 115, (None, 115)), ("N/A", -1, (None, None)),
                (True, "42", (None, None)), (0, 0, (0, 0)),
            ]:
                payload = sample_payload()
                payload["sample"].update(battery_charge=charge, load_percent=load)
                with closing(db.connect()) as conn, conn:
                    conn.execute("UPDATE samples SET battery_charge=?, load_percent=?, payload_json=?",
                                 (charge, load, json.dumps(payload)))
                for row in (db.list_devices({}, 180)[0], db.device_history("TEST123", 6, 1)[0]):
                    self.assertEqual((row["battery_charge"], row["load_percent"]), expected)
                if expected[0] is None:
                    self.assertNotIn("ups_battery_charge_percent{", db.metrics({}, 180))

    def test_bad_reading_only_omits_its_own_metric(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            db = Database(Path(folder) / "test.sqlite3")
            for serial in ("A", "B", "C"):
                peer = sample_payload()
                peer["device"]["serial"] = serial
                db.ingest(peer)

            payload = sample_payload()
            payload["device"]["serial"] = "D"
            for runtime, watts, missing in [
                ("N/A", 150, "ups_runtime_minutes"),
                (12, "N/A", "ups_power_watts"),
                (0, 0, None),
            ]:
                with self.subTest(runtime=runtime, watts=watts):
                    payload["sample"].update(runtime_minutes=runtime, power_watts=watts)
                    db.ingest(payload)
                    metrics = db.metrics({}, 180).splitlines()
                    for name, value in [
                        ("ups_monitor_up", 1),
                        ("ups_battery_charge_percent", 100),
                        ("ups_runtime_minutes", runtime),
                        ("ups_power_watts", watts),
                    ]:
                        lines = [line for line in metrics if line.startswith(name + "{")]
                        self.assertEqual(len(lines), 3 if name == missing else 4)
                        values = [float(line.split()[-1]) for line in lines if 'serial="D"' in line]
                        self.assertEqual(values, [] if name == missing else [value])

    def test_invalid_runtime_and_watts_are_null_before_storage(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            db = Database(Path(folder) / "test.sqlite3")
            for bad in ("N/A", "", "42", True, False, -1, float("nan"), float("inf"),
                        float("-inf"), 10**400, [], {}, None):
                with self.subTest(value=bad):
                    payload = sample_payload()
                    payload["sample"].update(runtime_minutes=bad, power_watts=bad, load_percent=115)
                    db.ingest(payload)
                    self.assertIs(payload["sample"]["power_watts"], bad)
                    with closing(db.connect()) as conn:
                        row = conn.execute(
                            "SELECT runtime_minutes, power_watts, payload_json FROM samples "
                            "ORDER BY id DESC LIMIT 1"
                        ).fetchone()
                    self.assertEqual(row[:2], (None, None))
                    stored = json.loads(row["payload_json"])
                    json.dumps(stored, allow_nan=False)
                    self.assertIsNone(stored["sample"]["runtime_minutes"])
                    self.assertIsNone(stored["sample"]["power_watts"])
                    self.assertEqual(stored["sample"]["load_percent"], 115)
                    self.assertEqual(stored["events"], payload["events"])

    def test_legacy_bad_readings_are_filtered_without_rewriting(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            db = Database(Path(folder) / "test.sqlite3")
            payload = sample_payload()
            db.ingest(payload)
            for bad in ("N/A", "42", True, False, -1, float("inf")):
                with self.subTest(value=bad):
                    payload["sample"].update(runtime_minutes=bad, power_watts=bad)
                    raw = json.dumps(payload)
                    with closing(db.connect()) as conn, conn:
                        conn.execute(
                            "UPDATE samples SET runtime_minutes=?, power_watts=?, payload_json=?",
                            (bad, bad, raw),
                        )
                    metrics = db.metrics({}, 180)
                    self.assertIn("ups_battery_charge_percent{", metrics)
                    self.assertNotIn("ups_runtime_minutes{", metrics)
                    self.assertNotIn("ups_power_watts{", metrics)
                    for row in (db.list_devices({}, 180)[0], db.device_history("TEST123", 1, 1)[0]):
                        self.assertIsNone(row["runtime_minutes"])
                        self.assertIsNone(row["power_watts"])
                        json.dumps(row, allow_nan=False)
                    with closing(db.connect()) as conn:
                        stored = conn.execute("SELECT payload_json FROM samples").fetchone()
                        self.assertEqual(stored[0], raw)

    def test_metric_writer_skips_invalid_values_and_preserves_zero(self) -> None:
        lines = []
        for value in (None, True, False, "87%", "42", -1, float("nan"), float("inf"),
                      float("-inf"), 10**400, [], {}, 0, 12.5):
            with self.subTest(value=value):
                add_metric(lines, "ups_power_watts", 'serial="A"', value)
        self.assertEqual(lines, ['ups_power_watts{serial="A"} 0.0',
                                 'ups_power_watts{serial="A"} 12.5'])

    def test_reject_invalid_apparent_power(self) -> None:
        for invalid in [-1, float("nan"), float("inf"), False, "12", {}]:
            payload = sample_payload()
            payload["sample"]["apparent_power_va"] = invalid
            with self.assertRaises(ValueError):
                validate_payload(payload)

    def test_ingest_and_list_devices(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            database = Database(Path(temporary) / "monitor.sqlite3")
            payload = sample_payload()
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
            database.ingest(sample_payload())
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
