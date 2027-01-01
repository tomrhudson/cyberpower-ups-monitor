from __future__ import annotations

import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from ups_monitor.agent import map_nut_status, parse_nut_output, read_powerpanel

from tests.helpers import create_powerpanel_database


class AgentTests(unittest.TestCase):
    def test_reads_powerpanel_database(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            database_path = Path(temporary) / "PowerPanel.sqlite3"
            create_powerpanel_database(database_path)

            payload = read_powerpanel(database_path, "test-collector")

        self.assertEqual(payload["schema_version"], 1)
        self.assertEqual(payload["collector"]["name"], "test-collector")
        self.assertEqual(payload["device"]["serial"], "TEST123")
        self.assertEqual(payload["device"]["rated_watts"], 1000)
        self.assertEqual(payload["sample"]["status"], "online")
        self.assertEqual(payload["sample"]["battery_charge"], 100)
        self.assertEqual(payload["sample"]["power_watts"], 378.5)
        self.assertEqual(payload["sample"]["load_percent"], 37.9)
        self.assertEqual(payload["events"][0]["severity"], "warning")

    def test_parses_nut_output(self) -> None:
        payload = parse_nut_output(
            """
battery.charge: 100
battery.runtime: 1260
battery.voltage: 13.7
device.model: AVRG750U
device.serial: QGRJW2003974
input.voltage: 116.0
output.voltage: 116.0
ups.load: 34
ups.realpower.nominal: 450
ups.status: OL
""",
            "Columbia",
        )

        self.assertEqual(payload["collector"]["name"], "Columbia")
        self.assertEqual(payload["device"]["serial"], "QGRJW2003974")
        self.assertEqual(payload["device"]["model"], "AVRG750U")
        self.assertEqual(payload["device"]["rated_watts"], 450)
        self.assertEqual(payload["sample"]["runtime_minutes"], 21)
        self.assertEqual(payload["sample"]["load_percent"], 34)
        self.assertEqual(payload["sample"]["status"], "online")
        self.assertIsNone(payload["sample"]["power_watts"])

    def test_nut_output_power_is_independent_of_ratings_and_load(self) -> None:
        base = ("device.model: Test UPS\ndevice.serial: TEST1\nups.load: 36\n"
                "ups.power.nominal: 1500\nups.realpower.nominal: 1000\n")
        for watts, va in [(338, 359), (0, 0), (None, None), (None, 91), (50, None)]:
            with self.subTest(watts=watts, va=va):
                data = base
                if watts is not None:
                    data += f"ups.realpower: {watts}\n"
                if va is not None:
                    data += f"ups.power: {va}\n"
                payload = parse_nut_output(data, "test-collector")
                sample = payload["sample"]
                self.assertEqual(sample["power_watts"], watts)
                self.assertEqual(sample["apparent_power_va"], va)
                self.assertEqual(payload["device"]["rated_va"], 1500)
                self.assertEqual(payload["device"]["rated_watts"], 1000)
                self.assertEqual(sample["power_observed_at"] is None, watts is None)

    def test_nut_optional_readings_preserve_the_sample(self) -> None:
        base = (
            "device.model: Test UPS\ndevice.serial: TEST1\nups.status: OL\n"
            "ups.realpower: 150\nbattery.charge: 90\nups.load: 15\n"
        )
        for key, section, field in [
            ("input.voltage", "sample", "input_voltage"),
            ("input.frequency", "sample", "input_frequency"),
            ("output.voltage", "sample", "output_voltage"),
            ("output.frequency", "sample", "output_frequency"),
            ("output.current", "sample", "output_current"),
            ("battery.voltage", "sample", "battery_voltage"),
            ("battery.runtime", "sample", "runtime_minutes"),
            ("ups.power", "sample", "apparent_power_va"),
            ("ups.power.nominal", "device", "rated_va"),
            ("ups.realpower.nominal", "device", "rated_watts"),
        ]:
            for value in ("N/A", "", "  ", "nan", "inf", "-Infinity", "1e999", "0"):
                with self.subTest(key=key, value=value):
                    payload = parse_nut_output(base + f"{key}: {value}\n", "test")
                    json.dumps(payload, allow_nan=False)
                    self.assertEqual(payload[section][field], 0 if value == "0" else None)
                    sample = payload["sample"]
                    self.assertEqual(sample["status"], "online")
                    self.assertEqual(sample["battery_charge"], 90)
                    self.assertEqual(sample["load_percent"], 15)
                    self.assertEqual(sample["power_watts"], 150)
                    self.assertEqual(sample["power_observed_at"], sample["timestamp"])
                    self.assertEqual(sample["power_measurement"], "NUT instantaneous real power")

    def test_nut_power_metadata_requires_a_valid_reading(self) -> None:
        base = (
            "device.model: Test UPS\ndevice.serial: TEST1\nups.status: OB LB\n"
            "ups.power: 180\nbattery.runtime: 90\n"
        )
        for value in ("unknown", "", "NaN", "+inf", "-inf", "0"):
            with self.subTest(value=value):
                payload = parse_nut_output(base + f"ups.realpower: {value}\n", "test")
                json.dumps(payload, allow_nan=False)
                sample = payload["sample"]
                self.assertEqual(sample["status"], "on_battery")
                self.assertEqual(sample["apparent_power_va"], 180)
                self.assertEqual(sample["runtime_minutes"], 1.5)
                if value == "0":
                    self.assertEqual(sample["power_watts"], 0)
                    self.assertEqual(sample["power_observed_at"], sample["timestamp"])
                    self.assertEqual(sample["power_measurement"], "NUT instantaneous real power")
                else:
                    self.assertIsNone(sample["power_watts"])
                    self.assertIsNone(sample["power_observed_at"])
                    self.assertIsNone(sample["power_measurement"])

    def test_nut_requires_model_and_serial(self) -> None:
        for identity in ("device.model: Test UPS", "device.serial: TEST1"):
            with self.subTest(identity=identity), self.assertRaisesRegex(
                RuntimeError, "missing model or serial"
            ):
                parse_nut_output(f"{identity}\nups.status: OL\nups.realpower: 150\n", "test")

    def test_nut_percentages(self) -> None:
        base = "device.model: Test\ndevice.serial: A\nups.status: OL OVER\n"
        missing = parse_nut_output(base, "test")["sample"]
        self.assertIsNone(missing["battery_charge"])
        self.assertIsNone(missing["load_percent"])
        for charge, load, expected in [
            ("150", "115.5", (None, 115.5)),
            ("-1", "-1", (None, None)),
            ("N/A", "unknown", (None, None)),
            ("NaN", "Inf", (None, None)),
            ("", "", (None, None)),
            ("0", "0", (0, 0)),
            ("99.5", "100", (99.5, 100)),
        ]:
            with self.subTest(charge=charge, load=load):
                data = base + f"battery.charge: {charge}\nups.load: {load}\n"
                sample = parse_nut_output(data, "test")["sample"]
                self.assertEqual((sample["battery_charge"], sample["load_percent"]), expected)
                self.assertEqual(sample["status"], "warning")

    def test_powerpanel_percentages_and_missing_load_estimate(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "PowerPanel.sqlite3"
            create_powerpanel_database(path)
            for charge, load, watts, expected in [
                (255, 115, 300, (None, 115)),
                ("N/A", -1, 300, (None, None)),
                (100, "N/A", 300, (100, None)),
                (0, 0, 300, (0, 0)),
                (None, None, 1150, (None, 115)),
                ("", "", 0, (None, 0)),
                (50, None, -10, (50, None)),
                (50, None, None, (50, None)),
            ]:
                with self.subTest(charge=charge, load=load, watts=watts):
                    with closing(sqlite3.connect(path)) as conn, conn:
                        conn.execute("UPDATE DeviceLog SET BatCap=?, DevLoad=?", (charge, load))
                        conn.execute("UPDATE EnergyConsumption SET consumption=?", (watts,))
                    sample = read_powerpanel(path, "test")["sample"]
                    self.assertEqual((sample["battery_charge"], sample["load_percent"]), expected)

    def test_maps_nut_status(self) -> None:
        self.assertEqual(map_nut_status("OL"), "online")
        self.assertEqual(map_nut_status("OB DISCHRG"), "on_battery")
        self.assertEqual(map_nut_status("OL LB"), "warning")
        self.assertEqual(map_nut_status(""), "unknown")


if __name__ == "__main__":
    unittest.main()
