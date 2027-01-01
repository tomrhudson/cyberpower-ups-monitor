from __future__ import annotations

import tempfile
import unittest
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from ups_monitor.db import Database, fleet_power
from tests.helpers import sample_payload


class FleetPowerTests(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.db = Database(Path(folder.name) / "test.sqlite3")
        self.now = datetime(2026, 9, 1, 12, 0, 45, tzinfo=timezone.utc)
        clock = patch("ups_monitor.db.datetime", wraps=datetime)
        clock.start().now.return_value = self.now
        self.addCleanup(clock.stop)
        self.inventory = {name: {} for name in ("A", "B", "C", "D")}
        self.inventory["retired"] = {"active": False}

    def add(self, serial, watts, age=50, mode="HID instantaneous real power", lag=0):
        payload = sample_payload()
        payload["device"]["serial"] = serial
        payload["events"] = []
        received = self.now - timedelta(seconds=age)
        sample = payload["sample"]
        sample["timestamp"] = received.isoformat()
        sample["power_observed_at"] = (received - timedelta(seconds=lag)).isoformat()
        sample["power_measurement"] = mode
        sample["power_watts"] = watts
        with patch("ups_monitor.db.utc_now", return_value=received.isoformat()):
            self.db.ingest(payload)

    def readings(self):
        devices = self.db.list_devices(self.inventory, 180)
        return fleet_power(devices, 180), self.db.power_history(devices, 1, 180)["watts"]

    def test_asynchronous_samples_and_zero(self):
        self.add("retired", 1000)
        self.add("A", 90, age=89)
        self.add("B", 0, age=67)
        self.add("C", 300, age=60, mode="NUT instantaneous real power")
        self.add("D", 101.5, age=50)
        self.add("A", 97, age=5)
        live, history = self.readings()
        self.assertEqual(live, {"watts": 498.5, "reporting": 4, "total": 4})
        self.assertEqual(len(history), 61)
        self.assertEqual(history[-2:], [None, 491.5])

    def test_missing_stale_average_and_delayed_samples(self):
        for unit in "ABC":
            self.add(unit, 10)
        for watts, age, lag, kind in [
            (23, 500, 0, "HID instantaneous real power"),
            (23, 70, 500, "HID instantaneous real power"),
            (23, 60, 0, "PowerPanel current-hour average"),
            (None, 50, 0, "NUT instantaneous real power"),
        ]:
            self.add("D", watts, age, kind, lag)
            live, history = self.readings()
            self.assertIsNone(live["watts"])
            self.assertEqual(live["reporting"], 3)
            self.assertIsNone(history[-1])

    def test_new_missing_sample_breaks_history_and_recovery_resumes_it(self):
        for unit in "ABCD":
            self.add(unit, 25, age=170)
        self.add("A", None, age=120)
        self.add("A", 30, age=50)
        live, history = self.readings()
        self.assertEqual(live["watts"], 105)
        self.assertEqual(history[-3:], [100, None, 105])

    def test_legacy_boolean_watts_do_not_count_as_power(self):
        for serial in "ABCD":
            self.add(serial, 25)
        with closing(self.db.connect()) as conn, conn:
            # SQLite stores JSON true as 1 in the REAL column.
            conn.execute(
                "UPDATE samples SET power_watts=1, "
                "payload_json=json_set(payload_json, '$.sample.power_watts', json('true')) "
                "WHERE serial='D'"
            )
        live, history = self.readings()
        self.assertEqual(live, {"watts": None, "reporting": 3, "total": 4})
        self.assertIsNone(history[-1])

    def test_empty_fleet_does_not_report_zero(self):
        self.inventory.clear()
        live, history = self.readings()
        self.assertIsNone(live["watts"])
        self.assertEqual(history, [None] * 61)
