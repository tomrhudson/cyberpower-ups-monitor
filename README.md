# CyberPower UPS Monitor

A self-hosted, monitoring-only dashboard for multiple CyberPower UPS units.
Small read-only collectors forward telemetry from native macOS sensors or PowerPanel Personal on
USB-connected Macs or Network UPS Tools (NUT) on Linux to one responsive web
interface.

The monitor intentionally exposes no UPS command, battery-test, outlet-control,
or shutdown endpoint.

## Features

- Fleet-wide online, on-battery, warning, stale, and offline status
- Battery charge, estimated runtime, load, voltage, and frequency
- Named protection roles and power paths for each active UPS
- Inactive hardware separated from fleet health and alert counts
- Real power (W), load (%), apparent power (VA) and output voltage (V) with selectable history
- Separate labels for instantaneous readings and PowerPanel current-hour averages
- Collector identity and data freshness
- Deduplicated PowerPanel event history
- Six-hour, 24-hour, and seven-day trends
- Prometheus text metrics
- SQLite storage with configurable retention
- Python standard-library server and collector

PowerPanel's `EnergyConsumption` value is an hourly average, not an
instantaneous watt measurement. The dashboard labels it accordingly.

## Dashboard and wall view

Open the dashboard at `/` or use `/#wall` for a dedicated display. Select any UPS to see its history, or press Escape to leave wall view. The dashboard polls every 30 seconds. Wall view keeps total power history visible and skips individual device history and events. Pause motion keeps telemetry updates running. The initial motion setting follows the browser's reduced-motion preference.

When a refresh finds no active UPS units, the dashboard clears the selected device’s title, details and chart, even in wall view. Late replies cannot restore the old chart. When an active unit returns, the dashboard selects it automatically and loads its history. In wall view, history loads when you return to the dashboard.

Total output sums the latest fresh instantaneous watts from every active UPS. Both the receipt and measurement must be current. Inactive devices, VA ratings and hourly averages do not contribute. If a required reading is missing or stale, the total shows a dash and a coverage count. The sum describes monitored outputs. Cascaded UPS units can count the same load twice.

Power history shows total output in watts over 1 hour, 6 hours, 24 hours or 7 days. Each point uses the last fresh reading from every currently active UPS at that minute boundary. The graph starts at the first complete sample in range and leaves gaps when coverage drops. Average and peak cover complete points only. Hover over the chart for time and watts.

The room illustration appears for four active units matching Main Rack, RPS, AI Rack and Workstation by name. Other inventories retain the readings list. The illustration is schematic. Paths show status, and their animation speed is independent of wattage. A stale feed stops animating and its readings clear. A dash means unavailable. A measured zero remains visible.

### Runtime and real power

Send `runtime_minutes` and `power_watts` as finite, nonnegative JSON numbers. Zero is valid. Use null or omit a reading when it is unavailable. The monitor treats strings, booleans and other invalid readings as unavailable, including in older samples. It leaves stored history unchanged.

Prometheus omits only the affected metric. For example, if a UPS reports `"N/A"` for runtime and 150 W, the scrape still includes its power, charge and reporting status, along with readings from the other units.

### Battery and load percentages

Send percentages as JSON numbers. Battery charge must be between 0 and 100 inclusive. Load can exceed 100% during an overload. Both readings must be finite and nonnegative. Zero is a valid measurement.

An invalid percentage leaves the rest of the sample intact. The monitor returns null for unavailable readings, shows a dash on the card, leaves a gap in device history and omits unavailable battery readings from Prometheus. It applies the same checks to older samples without rewriting them.

PowerPanel estimates load from current-hour average watts and rated watts only when the load field is null or empty. A reported zero stays zero. An invalid reported load stays unavailable.

## Architecture

```text
PowerPanel Personal DB on each Mac or local NUT server on Linux
        |
        | read-only collector every 60 seconds
        v
UPS Monitor ingest API
        |
        +-- SQLite history and deduplicated PowerPanel events
        +-- responsive dashboard
        +-- Prometheus metrics endpoint
        +-- optional Homarr application link
```

The UPS serial number is used as the stable device identity. A UPS can move
between collector hosts without splitting its history.

## Quick start

The server and collector require Python 3.9 or newer and have no third-party
Python dependencies.

```bash
cp config/devices.example.json config/devices.json
mkdir -p data secrets
python3 -c 'import secrets; print(secrets.token_urlsafe(48))' \
  > secrets/ingest-token
chmod 600 secrets/ingest-token
docker compose up -d --build
```

Replace the example serial numbers and device metadata in
`config/devices.json`, then open `http://localhost:8787`.

For development without Docker:

```bash
export PYTHONPATH="$PWD/src"
export UPS_MONITOR_INGEST_TOKEN=development-only-token
export UPS_MONITOR_DEVICE_CONFIG="$PWD/config/devices.json"
python3 -m ups_monitor
```

The dashboard regression tests use Node.js 18 or newer and synthetic responses. They run as part of the Python suite when `node` is on the path. Without Node.js, the suite skips the dashboard tests.

Run the automated tests:

```bash
PYTHONPATH=src python3 -m unittest discover -s tests -v
```

## Linux installation

The included installer targets a small Debian-based VM or unprivileged LXC.
A practical starting size is 2 vCPU, 1 GB RAM, and 16 GB storage.

Stage this repository inside the guest and run:

```bash
sudo ./deploy/lxc/install.sh
```

The installer creates:

- `/opt/cyberpower-ups-monitor` — application
- `/etc/cyberpower-ups-monitor` — device inventory and ingest token
- `/var/lib/cyberpower-ups-monitor` — SQLite database
- `cyberpower-ups-monitor.service` — hardened systemd unit

The monitor listens on TCP 8787. Keep it on a trusted network or place it
behind an authenticated reverse proxy. Restrict the ingest route separately if
your proxy supports route-based access controls.

## Native USB collectors

A schema v1 sender can include `power_watts`, `load_percent`, `apparent_power_va`, `output_voltage`, `power_observed_at` and `power_measurement` in the sample. For instantaneous USB readings use the sample time and `HID instantaneous real power`. Use null or omit unavailable readings. Zero is a measured value. Device and history queries read VA from the stored sample JSON using SQLite JSON functions. No migration is required. PowerPanel is optional for native USB senders.

## macOS PowerPanel collector installation

PowerPanel Personal must be installed and actively recording the connected UPS.
Copy this repository and the central ingest-token file to the Mac, then run:

```zsh
./collector/macos/install.sh \
  https://ups.example.net \
  collector-hostname \
  /secure/path/to/ingest-token
```

The installer creates a user LaunchAgent that reads the PowerPanel SQLite
database once per minute and sends one authenticated sample to the monitor.
The collector opens the PowerPanel database in read-only mode.

Collector files:

- `~/Library/Application Support/CyberPower UPS Monitor/`
- `~/Library/LaunchAgents/io.github.cyberpower-ups-monitor.agent.plist`
- `~/Library/Logs/CyberPower UPS Monitor/`

## Linux NUT collector installation

Configure and verify the locally attached UPS in NUT first. Copy this
repository and the central ingest-token file to the Linux host, then run:

```bash
sudo ./collector/linux/install.sh \
  http://ups-monitor.internal:8787 \
  collector-hostname \
  local-ups@localhost \
  /secure/path/to/ingest-token
```

The installer creates a hardened systemd oneshot service and timer that query
the local NUT server once per minute. It reads telemetry only; it does not
expose UPS commands through the dashboard.

### NUT output measurements

Use `upsc <ups>@localhost` to check which values the running driver exposes. The Linux collector maps `ups.realpower` to watts, `ups.power` to apparent power in VA, `ups.load` to percent load and `output.voltage` to volts. Zero is a measurement. Missing, empty, malformed or nonfinite optional numeric readings become null. The collector still sends the rest of the sample. The `.nominal` variables describe equipment ratings only.

After a driver change, confirm the same device and collector, check driver CPU over multiple polls and compare successive NUT readings with the dashboard history. Preserve the existing polling mode and monitor service.

### CyberPower USB interrupt-loop troubleshooting

The NUT driver should consume negligible CPU between polls. If `usbhid-ups`
instead holds most of a CPU core and a short syscall trace shows a tight
`pselect`/`read` loop, the UPS may be returning broken USB interrupt reports.
Confirm the option against the installed `man usbhid-ups`, then add the
documented flag to that device's section in `/etc/nut/ups.conf`:

```ini
[local-ups]
  driver = usbhid-ups
  port = auto
  pollonly
```

Restart only that device's `nut-driver@...` unit. Verify that `ups.status`,
battery, runtime, voltage, and load still update; `nut-server` and `nut-monitor`
remain active; dashboard sample timestamps advance; and driver CPU stays near
zero over several polling cycles.

## Configuration

The device inventory is keyed by UPS serial number:

```json
{
  "EXAMPLE-SERIAL-001": {
    "order": 1,
    "name": "Rack UPS",
    "model": "CP1500PFCRM2U",
    "rated_va": 1500,
    "rated_watts": 1000,
    "location": "Network rack",
    "loads": "Network and storage equipment",
    "role": "Primary rack power",
    "power_path": "UPS → rack PDU → network and storage equipment",
    "runtime_note": "Optional context for interpreting the runtime estimate.",
    "active": true,
    "collectors": ["rack-mac"]
  }
}
```

Set `"active": false` to retain a disconnected or retired UPS in the inventory
without counting it as an offline fleet member. Inactive units remain visible
in a separate dashboard section and keep their stored history.

Do not commit a production `devices.json` if hostnames, serial numbers, or
location descriptions are private. It is ignored by the included `.gitignore`.

Server settings are documented in
`deploy/systemd/monitor.env.example`. Store the ingest token in a
root-readable file rather than directly in source or Compose configuration.

## API

| Endpoint | Method | Purpose |
|---|---|---|
| `/healthz` | GET | Service health |
| `/api/v1/summary` | GET | Fleet rollup |
| `/api/v1/devices` | GET | Current device readings and complete fleet power in watts |
| `/api/v1/power-history?hours=1` | GET | UTC start in Unix seconds, 60-second step and nullable totals for 1, 6, 24 or 168 hours |
| `/api/v1/devices/{serial}/history` | GET | Time-series history |
| `/api/v1/events` | GET | Deduplicated PowerPanel events |
| `/api/v1/metrics` | GET | Prometheus text format |
| `/api/v1/ingest` | POST | Authenticated collector ingestion |

Only ingestion requires the bearer token. The read API and UI should remain on
a trusted LAN or behind an authenticated reverse proxy.

## Optional dashboard integrations

The `deploy/npm` and `deploy/homarr` directories contain generic helper scripts
for Nginx Proxy Manager and Homarr installations that use SQLite internally.
They require environment variables rather than embedding deployment addresses.
Review them against your installed application version and back up the target
database before use.

For a normal Homarr application card, use:

- Name: `UPS Monitor`
- URL: your authenticated monitor URL
- Health URL: the same URL with `/healthz`

## Operations

```bash
systemctl status cyberpower-ups-monitor
journalctl -u cyberpower-ups-monitor --since today
curl -fsS http://127.0.0.1:8787/healthz
```

Back up `/var/lib/cyberpower-ups-monitor/ups-monitor.sqlite3` with the guest.
The default sample retention is 90 days.

## Security

See [SECURITY.md](SECURITY.md). In particular:

- Treat the ingest token as a secret.
- Do not expose the unauthenticated read API directly to the public internet.
- Review collected device metadata before sharing a database or diagnostics.

## License

MIT
