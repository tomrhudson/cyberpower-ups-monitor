const state = {
  devices: [],
  selectedSerial: null,
  hours: 24,
  history: [],
  request: 0,
  eventsRequest: 0,
};

const elements = {
  heroTitle: document.querySelector("#heroTitle"),
  onlineCount: document.querySelector("#onlineCount"),
  batteryCount: document.querySelector("#batteryCount"),
  offlineCount: document.querySelector("#offlineCount"),
  deviceGrid: document.querySelector("#deviceGrid"),
  inactiveSection: document.querySelector("#inactiveSection"),
  inactiveList: document.querySelector("#inactiveList"),
  eventList: document.querySelector("#eventList"),
  chartTitle: document.querySelector("#chartTitle"),
  metric: document.querySelector("#metric"),
  metricLegend: document.querySelector("#metricLegend"),
  chart: document.querySelector("#historyChart"),
  emptyChart: document.querySelector("#emptyChart"),
  refreshLabel: document.querySelector("#refreshLabel"),
  refreshButton: document.querySelector("#refreshButton"),
};

async function getJSON(url) {
  const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error(`Request failed: ${response.status}`);
  return response.json();
}

function health(device) {
  if (device.stale || device.online === false) return "offline";
  return ["online", "on_battery", "offline", "warning"].includes(device.status)
    ? device.status : "unknown";
}

const trend = {
  hours: 1, data: null, request: 0, cursor: null,
  canvas: document.querySelector("#powerChart"),
  caption: document.querySelector("#trendCaption"),
  empty: document.querySelector("#trendEmpty"),
};
const wattsText = value => `${value.toLocaleString(undefined, {maximumFractionDigits: 1})} W`;

function showPower(power) {
  const complete = Number.isFinite(power?.watts);
  document.querySelector("#totalWatts").textContent = complete ? wattsText(power.watts) : "— W";
  document.querySelector("#powerLabel").textContent = complete || !power
    ? "Total output" : `Watts available · ${power.reporting}/${power.total}`;
}

async function loadTrend() {
  const request = ++trend.request;
  try {
    const data = await getJSON(`/api/v1/power-history?hours=${trend.hours}`);
    if (request !== trend.request) return;
    trend.data = data;
    trend.empty.textContent = "Waiting for a complete minute of UPS readings";
  } catch {
    if (request !== trend.request) return;
    trend.data = null;
    trend.empty.textContent = "Power history unavailable";
  }
  drawTrend();
}

function drawTrend() {
  const { canvas, data, caption, empty } = trend;
  const values = data?.watts || [];
  const first = values.findIndex(Number.isFinite);
  const valid = values.filter(Number.isFinite);
  empty.hidden = first >= 0;
  canvas.hidden = first < 0;
  caption.textContent = "";
  if (first < 0) return;

  const {width, height} = canvas.getBoundingClientRect();
  if (!width || !height) return;
  const scale = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext("2d");
  ctx.scale(scale, scale);
  const peak = Math.max(...valid);
  const low = Math.min(...valid);
  const mean = valid.reduce((sum, n) => sum + n, 0) / valid.length;
  const subtitle = `Avg ${wattsText(mean)} · Peak ${wattsText(peak)}`;
  const end = values.length - 1;
  const start = Math.min(first, end - 1);
  const span = end - start;
  const time = i => new Date((data.start + i * data.step) * 1000).toLocaleString([], {
    ...(span >= 1440 ? {month: "short", day: "numeric"} : {}),
    hour: "numeric", minute: "2-digit",
  });
  canvas.setAttribute("aria-label",
    `Total UPS output from ${time(start)} to ${time(end)}. ${subtitle}. Gaps indicate incomplete readings.`);
  caption.textContent = subtitle;
  const floor = Math.max(0, Math.floor((low - 4) / 10) * 10);
  const ceiling = Math.ceil((peak + 4) / 10) * 10;
  const bottom = height - 20;
  ctx.font = "12px ui-monospace, monospace";
  const left = Math.ceil(ctx.measureText(wattsText(ceiling)).width) + 12;
  const right = width - 6;
  const x = i => left + (i - start) * (right - left) / span;
  const y = w => bottom - (w - floor) * (bottom - 9) / (ceiling - floor);
  ctx.fillStyle = "#a3b5ce";
  ctx.strokeStyle = "#2c405a";
  for (const w of [ceiling, floor]) {
    ctx.fillText(wattsText(w), 1, y(w) + 4);
    ctx.beginPath();
    ctx.moveTo(left, y(w));
    ctx.lineTo(right, y(w));
    ctx.stroke();
  }
  for (const i of [start, end]) {
    const label = time(i);
    ctx.fillText(label, i === start ? left : right - ctx.measureText(label).width, height - 2);
  }

  const fill = ctx.createLinearGradient(0, 0, 0, bottom);
  fill.addColorStop(0, "rgba(101,241,204,.32)");
  fill.addColorStop(1, "rgba(101,241,204,.015)");
  ctx.strokeStyle = "#65f1cc";
  ctx.lineWidth = 2;
  ctx.lineJoin = "round";
  // Close each contiguous area independently so gaps never look like zero load.
  for (let i = start; i <= end; i++) {
    if (!Number.isFinite(values[i])) continue;
    const from = i;
    ctx.beginPath();
    ctx.moveTo(x(i), y(values[i]));
    while (i < end && Number.isFinite(values[i + 1])) {
      i++;
      ctx.lineTo(x(i), y(values[i]));
    }
    ctx.stroke();
    ctx.lineTo(x(i), bottom);
    ctx.lineTo(x(from), bottom);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    if (i === end || i === from) {
      ctx.beginPath();
      ctx.arc(x(i), y(values[i]), 3, 0, 2 * Math.PI);
      ctx.fillStyle = "#65f1cc";
      ctx.fill();
    }
  }
  if (trend.cursor !== null) {
    const i = start + Math.round(Math.max(0, Math.min(1, (trend.cursor - left) / (right - left))) * span);
    caption.textContent = `${time(i)} · ${Number.isFinite(values[i]) ? wattsText(values[i]) : "Incomplete"}`;
    ctx.strokeStyle = "#d9e9ff";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x(i), 4);
    ctx.lineTo(x(i), bottom);
    ctx.stroke();
  }
}

trend.canvas.addEventListener("pointermove", event => {
  trend.cursor = event.clientX - trend.canvas.getBoundingClientRect().left;
  drawTrend();
});
trend.canvas.addEventListener("pointerleave", () => {
  trend.cursor = null;
  drawTrend();
});
new ResizeObserver(drawTrend).observe(trend.canvas.parentElement);
const ranges = document.querySelectorAll("[data-fleet-hours]");
ranges.forEach(button => button.addEventListener("click", () => {
  trend.hours = Number(button.dataset.fleetHours);
  ranges.forEach(item => item.setAttribute("aria-pressed", String(item === button)));
  trend.data = null;
  trend.cursor = null;
  trend.empty.textContent = "Loading power history…";
  drawTrend();
  loadTrend();
}));

async function refresh() {
  if (elements.refreshButton.disabled) return;
  elements.refreshButton.disabled = true;
  try {
    const fleet = await getJSON("/api/v1/devices");
    const active = fleet.devices.filter(d => d.active !== false);
    state.devices = fleet.devices;
    showPower(fleet.power);
    loadTrend();
    if (!active.some(d => d.serial === state.selectedSerial)) {
      state.selectedSerial = (active.find(d => d.online) || active[0])?.serial ?? null;
    }
    renderDevices(active);
    renderInactiveDevices();
    const statuses = active.map(health);
    const offline = statuses.filter(s => s === "offline").length;
    const battery = statuses.filter(s => s === "on_battery").length;
    const warning = statuses.some(s => s === "unknown" || s === "warning");
    elements.onlineCount.textContent = `${active.length - offline}/${active.length}`;
    elements.offlineCount.textContent = offline;
    elements.batteryCount.textContent = battery;
    elements.heroTitle.className = offline ? "offline" : battery || warning ? "warning" : "";
    elements.heroTitle.textContent = !active.length ? "Waiting for collectors"
      : battery ? `${battery} ${battery === 1 ? "UPS" : "UPS units"} on battery`
      : offline ? "Telemetry interrupted"
      : warning ? "Check UPS status" : "Utility power steady";
    elements.refreshLabel.textContent = `Updated ${formatTime(new Date())}`;
  } catch {
    showPower(null);
    trend.request++;
    trend.data = null;
    trend.empty.textContent = "Power history unavailable";
    drawTrend();
    elements.heroTitle.textContent = "Monitor unavailable";
    elements.heroTitle.className = "offline";
    elements.refreshLabel.textContent = "Retrying in 30s";
    renderDevices(state.devices.filter(d => d.active !== false).map(d => ({...d, stale: true})));
    for (const el of [elements.onlineCount, elements.batteryCount, elements.offlineCount]) {
      el.textContent = "—";
    }
    return;
  } finally {
    elements.refreshButton.disabled = false;
  }
  if (!document.body.classList.contains("wall")) refreshDetails();
  // With no selection, loadHistory clears hidden details and invalidates pending replies without fetching.
  else if (state.selectedSerial === null) loadHistory();
}

async function refreshDetails() {
  loadHistory();
  const request = ++state.eventsRequest;
  try {
    const payload = await getJSON("/api/v1/events?limit=30");
    if (request === state.eventsRequest) renderEvents(payload.events);
  } catch {
    if (request === state.eventsRequest) elements.eventList.textContent = "Event log unavailable";
  }
}

function renderDevices(active) {
  const mapped = roomOrder(active);
  const map = document.querySelector("#map");
  const signature = mapped?.map(health).join("/") || "";
  // Keep the SVG alive across polls so the current animation stays continuous.
  if (map.dataset.signature !== signature) {
    map.innerHTML = mapped ? rackDrawing(mapped) : "";
    map.dataset.signature = signature;
  }
  map.hidden = !mapped;
  document.querySelector("#title").textContent = mapped ? "Cabin power" : "UPS Monitor";
  const focused = document.activeElement?.dataset.serial;
  const devices = mapped || active;
  elements.deviceGrid.replaceChildren(...devices.map(createDeviceCard));
  const index = devices.findIndex(d => d.serial === focused);
  if (index >= 0) elements.deviceGrid.children[index].focus({preventScroll:true});
}

function createDeviceCard(device, i) {
  const card = document.createElement("button");
  card.type = "button";
  const status = health(device);
  card.className = `device-card path-${i % 4} ${status}`;
  card.dataset.serial = device.serial;
  card.setAttribute("aria-pressed", String(device.serial === state.selectedSerial));
  const age = device.received_at ? relativeTime(device.received_at) : "No report";
  const collector = device.collector || (device.expected_collectors || []).join(" / ") || "Pending";
  const average = device.power_measurement === "PowerPanel current-hour average";
  const metric = (key, unit) => status === "offline" ? "—" : formatMetric(reading(device, key), unit);
  const runtime = status === "offline" ? "—" : formatRuntime(device.runtime_minutes);
  const idleRPS = /\bRPS\b/i.test(device.name) && status === "online" &&
    numberOrNull(device.power_watts) === 0 && numberOrNull(device.runtime_minutes) !== null;
  const observed = device.power_observed_at ? `Observed ${formatDateTime(device.power_observed_at)}` : "";
  card.innerHTML = `
    <span class="device-heading">
      <strong>${escapeHTML(device.name.replace(/ UPS$/i, ""))}</strong>
      <span class="status">${statusText(status)}</span>
    </span>
    <span class="readings">
      <span title="${escapeHTML(observed)}"><small>${average ? "Hour avg" : "Power"}</small>${metric("power_watts", "W")}</span>
      <span><small>Load</small>${metric("load_percent", "%")}</span>
      <span><small>Apparent</small>${metric("apparent_power_va", "VA")}</span>
      <span><small>Output</small>${metric("output_voltage", "V")}</span>
    </span>
    <span class="device-footer">
      <span>Battery <b>${metric("battery_charge", "%")}</b></span>
      <span title="${escapeHTML(device.runtime_note || "Estimated battery runtime at current load")}">${idleRPS ? "Idle runtime" : "Runtime"} <b>${runtime}</b></span>
      <span>${escapeHTML(collector)} · ${escapeHTML(age)}</span>
    </span>`;
  card.addEventListener("click", () => {
    state.selectedSerial = device.serial;
    for (const row of elements.deviceGrid.children) {
      row.setAttribute("aria-pressed", String(row === card));
    }
    if (document.body.classList.contains("wall")) setWall(false);
    else loadHistory();
    document.querySelector(".chart-panel").scrollIntoView({block: "nearest"});
  });
  return card;
}

// This is a logical view. Only draw physical groups for an unambiguous inventory.
function roomOrder(devices) {
  const patterns = [/\bmain rack\b/i, /\brps\b/i, /\bai rack\b/i, /\bworkstation\b/i];
  const mapped = patterns.map(pattern => devices.find(d => pattern.test(d.name)));
  return devices.length === 4 && mapped.every(Boolean) && new Set(mapped).size === 4
    ? mapped : null;
}

function rackDrawing(devices) {
  const repeat = (n, fn) => Array.from({length: n}, (_, i) => fn(i)).join("");
  const line = (d, stroke, width = 1) =>
    `<path d="${d}" stroke="${stroke}" stroke-width="${width}" fill="none"/>`;
  const box = (x,y,w,h,fill,r=0,edge="none") =>
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}" stroke="${edge}"/>`;
  const tone = i => `path-${i} ${health(devices[i])}`;
  function rack(x,y,w,h,rows,lights) {
    const pitch = (h - 18) / rows;
    const face = repeat(rows, i => {
      const unit = lights[i];
      const ups = unit !== undefined;
      const f = pitch - 4;
      const light = ups ? "currentColor" : "#73a3cd";
      const vents = repeat(13, j => line(`M${16 + j * 4} 6v${f - 12}`, "#425573", 1.7));
      const ports = repeat(8, j => box(14 + j * 13, 6, 10, f - 12, "#0b172a", 1, "#4c6280")
        + box(15 + j * 13, 7, 3, 2, j % 3 ? "#689ece" : "#72dece"));
      return `<g transform="translate(9 ${9 + pitch * i})" class="${ups ? tone(unit) : ""}">
        ${box(0,0,w-18,f,"url(#panel)",2,"#4a6080")}
        ${box(4,3,w-26,f-6,"#0c1526",2)}
        ${!ups && w > 155 && i % 4 === 1 ? ports : vents}
        ${box(w-61,5,28,f-10,light,2)}
        ${line(`M${w-57} ${f/2}h6l3 -3 3 6 3 -3h5`, "#152840", 1.3)}
        <circle cx="${w-25}" cy="${f/2}" r="2" fill="${light}"/>
        ${ups ? box(0,0,4,f,light,1) : ""}
      </g>`;
    });
    return `<g transform="translate(${x} ${y})">
      <path d="M-13 ${h+6}l65 -34h${w+17}l-65 34Z" fill="#060c18" opacity=".8"/>
      <path d="M0 0l50 -27h${w}l-50 27Z" fill="url(#lid)" stroke="#657b9b"/>
      <path d="M${w} 0l50 -27v${h}l-50 27Z" fill="url(#side)" stroke="#4b607c"/>
      ${repeat(8,i=>line(`M${w+9+i*4.6} ${22-i*2.48}v${h-44}`, "#354969", 2))}
      ${box(0,0,w,h,"#0b1628",3,"#7086a3")}
      ${box(3,3,w-6,h-6,"none",2,"#273b55")}
      ${face}
    </g>`;
  }
  const paths = [
    "M207 366 C313 366 214 70 388 70 H702",
    "M207 396 C340 396 247 210 399 210 H702",
    "M457 398 C531 397 497 350 592 350 H702",
    "M550 507 C610 507 584 490 664 490 H702",
  ];
  const ribbons = paths.map((d,i) => `<g class="wire ${tone(i)}">
    <path class="sheath" d="${d}"/>
    ${[-6,-2,2,6].map(offset => `<g transform="translate(0 ${offset})">
      <path class="strand" d="${d}"/><path class="charge" d="${d}"/>
    </g>`).join("")}
    <circle cx="${[207,207,457,550][i]}" cy="${[366,396,398,507][i]}" r="5" fill="currentColor"/>
    <text class="map-label" x="704" y="${48+140*i}" fill="currentColor" text-anchor="end">${["Main rack","RPS","AI rack","Desk"][i]}</text>
    <circle cx="702" cy="${70+140*i}" r="9" stroke="currentColor" stroke-width="2" fill="#0d1424"/>
    <circle cx="702" cy="${70+140*i}" r="4" fill="currentColor"/>
  </g>`).join("");
  return `<svg viewBox="0 0 720 560" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="lid" x2="0" y2="1"><stop stop-color="#546b8d"/><stop offset="1" stop-color="#293c58"/></linearGradient>
      <linearGradient id="side"><stop stop-color="#19283f"/><stop offset="1" stop-color="#112038"/></linearGradient>
      <linearGradient id="panel" x2="0" y2="1"><stop stop-color="#354b69"/><stop offset="1" stop-color="#1c2d47"/></linearGradient>
      <pattern id="tiles" width="104" height="56" patternUnits="userSpaceOnUse">
        ${line("M0 28 52 0 104 28 52 56Z","#2c4260")}
      </pattern>
      <radialGradient id="fade"><stop stop-color="white"/><stop offset="1" stop-color="white" stop-opacity="0"/></radialGradient>
      <mask id="floorMask">${box(-140,-50,925,720,"url(#fade)")}</mask>
    </defs>
    ${box(0,0,720,560,"url(#tiles)").replace("<rect",'<rect mask="url(#floorMask)"')}
    ${rack(39,94,168,318,10,{8:0,9:1})}
    ${rack(318,258,139,164,6,{5:2})}
    ${rack(404,476,146,62,1,{0:3})}
    <g fill="#bdcde3" font-size="17" font-weight="600">
      <text x="42" y="48">Main rack</text>
      <text x="522" y="249">AI rack</text>
      <text x="565" y="442">Workstation</text>
    </g>
    ${ribbons}
  </svg>`;
}


function renderInactiveDevices() {
  const inactiveDevices = state.devices.filter((device) => device.active === false);
  elements.inactiveSection.hidden = inactiveDevices.length === 0;
  if (!inactiveDevices.length) {
    elements.inactiveList.replaceChildren();
    return;
  }

  elements.inactiveList.replaceChildren(
    ...inactiveDevices.map((device) => {
      const item = document.createElement("article");
      item.className = "inactive-device";
      const lastSeen = device.received_at
        ? `Last report ${relativeTime(device.received_at)}`
        : "No collector report";
      item.innerHTML = `
        <div>
          <span class="inactive-pill">Inactive</span>
          <h3>${escapeHTML(device.name)}</h3>
          <p>${escapeHTML(device.model || "Unknown model")} · ${escapeHTML(
            device.location || "Location not recorded",
          )}</p>
        </div>
        <div>
          <strong>${escapeHTML(device.role || "Retired UPS")}</strong>
          <span>${escapeHTML(device.loads || "No active load")} · ${escapeHTML(lastSeen)}</span>
        </div>
      `;
      return item;
    }),
  );
}

function renderEvents(events) {
  if (!events.length) {
    elements.eventList.innerHTML =
      '<li class="event-empty">No events have been received.</li>';
    return;
  }
  const deviceNames = new Map(
    state.devices.map((device) => [device.serial, device.name]),
  );
  elements.eventList.replaceChildren(
    ...events.map((event) => {
      const item = document.createElement("li");
      item.className = event.severity || "info";
      const title = document.createElement("strong");
      title.textContent = event.description;
      const details = document.createElement("span");
      details.textContent = `${deviceNames.get(event.serial) || event.serial} · ${formatDateTime(
        event.event_time,
      )}`;
      item.append(title, details);
      return item;
    }),
  );
}

async function loadHistory() {
  const request = ++state.request;
  const selected = state.devices.find(d => d.active !== false && d.serial === state.selectedSerial);
  const key = `${state.selectedSerial}/${state.hours}`;
  if (state.historyKey !== key || !selected) {
    state.history = [];
    state.historyKey = key;
    drawChart();
  }
  elements.chartTitle.textContent = selected?.name || "Select a UPS";
  document.querySelector("#context").textContent = selected ? [
    selected.model, selected.location, selected.role, selected.power_path || selected.loads,
    selected.runtime_note
  ].filter(Boolean).join(" · ") : "";
  elements.emptyChart.textContent = selected ? "Waiting for history samples." : "No active UPS.";
  if (!selected) return;
  try {
    const payload = await getJSON(
      `/api/v1/devices/${encodeURIComponent(selected.serial)}/history?hours=${state.hours}&limit=10000`,
    );
    if (request !== state.request || selected.serial !== state.selectedSerial) return;
    state.history = payload.samples;
  } catch {
    if (request !== state.request) return;
    state.history = [];
    elements.emptyChart.textContent = "History unavailable";
  }
  drawChart();
}

function drawChart() {
  const canvas = elements.chart;
  const samples = state.history;
  const field = elements.metric.value;
  const unit = {power_watts: "W", load_percent: "%", apparent_power_va: "VA", output_voltage: "V"}[field];
  const label = elements.metric.selectedOptions[0].textContent;
  const available = samples.some(item => reading(item, field) !== null);
  elements.metricLegend.textContent = available ? label : label + " unavailable";
  canvas.setAttribute("aria-label", "Battery charge and " + elements.metricLegend.textContent);
  elements.emptyChart.hidden = samples.length > 1;
  canvas.hidden = samples.length <= 1;
  if (samples.length <= 1) return;

  const ratio = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  canvas.width = Math.round(rect.width * ratio);
  canvas.height = Math.round(rect.height * ratio);
  const context = canvas.getContext("2d");
  context.scale(ratio, ratio);

  const width = rect.width;
  const height = rect.height;
  const padding = { top: 14, right: 58, bottom: 28, left: 36 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const timestamps = samples.map((item) => new Date(item.received_at).getTime());
  const minTime = Math.min(...timestamps);
  const maxTime = Math.max(...timestamps);
  const powerValues = samples
    .map((item) => reading(item, field))
    .filter((value) => value !== null);
  const maxPower = Math.max(field === "load_percent" ? 100 : 1, Math.ceil(Math.max(0, ...powerValues) * 1.1));

  context.strokeStyle = "rgba(143, 165, 183, 0.12)";
  context.fillStyle = "#71889a";
  context.font = "10px ui-sans-serif, system-ui";
  context.lineWidth = 1;

  for (let index = 0; index <= 4; index += 1) {
    const y = padding.top + (plotHeight / 4) * index;
    context.beginPath();
    context.moveTo(padding.left, y);
    context.lineTo(width - padding.right, y);
    context.stroke();
    context.fillText(`${100 - index * 25}%`, 3, y + 3);
  }

  const xFor = (time) =>
    padding.left +
    ((time - minTime) / Math.max(maxTime - minTime, 1)) * plotWidth;
  const batteryY = value => padding.top + (1 - value / 100) * plotHeight;
  const powerY = (value) =>
    padding.top + (1 - Math.max(0, value) / maxPower) * plotHeight;

  drawLine(context, samples, timestamps, "battery_charge", xFor, batteryY, "#42d392");
  drawLine(context, samples, timestamps, field, xFor, powerY, "#55b9ff");

  const startLabel = new Date(minTime).toLocaleString([], {
    ...(state.hours > 24 ? {month:"short", day:"numeric"} : {}),
    hour: "numeric",
    minute: "2-digit",
  });
  const endLabel = new Date(maxTime).toLocaleString([], {
    ...(state.hours > 24 ? {month:"short", day:"numeric"} : {}),
    hour: "numeric",
    minute: "2-digit",
  });
  context.fillText(startLabel, padding.left, height - 7);
  const endWidth = context.measureText(endLabel).width;
  context.fillText(endLabel, width - padding.right - endWidth, height - 7);
  context.fillText(
    `${maxPower}${unit}`,
    width - padding.right + 8,
    padding.top + 3,
  );
}

function drawLine(context, samples, timestamps, field, xFor, yFor, color) {
  context.beginPath();
  context.strokeStyle = color;
  context.lineWidth = 2;
  context.lineJoin = "round";
  context.lineCap = "round";
  let drawing = false;
  let lastPoint;
  samples.forEach((sample, index) => {
    const value = reading(sample, field);
    if (value === null) {
      drawing = false;
      return;
    }
    if (index && timestamps[index] - timestamps[index - 1] > 360000) drawing = false;
    const x = xFor(timestamps[index]);
    const y = yFor(value);
    lastPoint = [x, y];
    if (!drawing) {
      context.moveTo(x, y);
      drawing = true;
    } else {
      context.lineTo(x, y);
    }
  });
  context.stroke();
  if (lastPoint) {
    context.beginPath();
    context.arc(...lastPoint, 2.5, 0, Math.PI * 2);
    context.fillStyle = color;
    context.fill();
    context.fillStyle = "#91aabd";
  }
}

function formatRuntime(value) {
  const minutes = numberOrNull(value);
  if (minutes === null) return "—";
  if (minutes >= 120) {
    return `${(minutes / 60).toFixed(minutes >= 600 ? 0 : 1)} <small>hr</small>`;
  }
  return `${Math.round(minutes)} <small>min</small>`;
}

function formatMetric(number, unit) {
  if (number === null) return "—";
  const digits = Number.isInteger(number) ? 0 : 1;
  return `${number.toFixed(digits)}${unit}`;
}

function statusText(status) {
  return {
    online: "Utility",
    on_battery: "On battery",
    warning: "Warning",
    unknown: "Unknown",
    offline: "Offline",
  }[status] || status;
}

function relativeTime(value) {
  const date = new Date(value);
  const seconds = Math.max(0, Math.round((Date.now() - date.getTime()) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
}

function formatDateTime(value) {
  return new Date(value).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function formatTime(date) {
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function reading(sample, field) {
  const value = sample[field];
  if (field === "battery_charge" || field === "load_percent") {
    if (!Number.isFinite(value) || value < 0) return null;
    if (field === "battery_charge" && value > 100) return null;
    return value;
  }
  return numberOrNull(value);
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function escapeHTML(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

document.querySelectorAll("[data-hours]").forEach((button) => {
  button.addEventListener("click", async () => {
    state.hours = Number(button.dataset.hours);
    document
      .querySelectorAll("[data-hours]")
      .forEach((item) => {
        item.classList.toggle("active", item === button);
        item.setAttribute("aria-pressed", String(item === button));
      });
    await loadHistory();
  });
});

elements.metric.addEventListener("change", drawChart);
elements.refreshButton.addEventListener("click", refresh);
window.addEventListener("resize", () => {
  if (state.history.length > 1) drawChart();
});

const wall = document.querySelector("#wall");
const motion = document.querySelector("#motion");
function setWall(enabled) {
  document.body.classList.toggle("wall", enabled);
  wall.setAttribute("aria-pressed", String(enabled));
  wall.querySelector("span").textContent = enabled ? "Exit wall" : "Wall view";
  if ((location.hash === "#wall") !== enabled) {
    history.replaceState(null, "", enabled ? "#wall" : location.pathname + location.search);
  }
  if (!enabled && state.devices.length) refreshDetails();
}

function setPaused(paused) {
  document.body.classList.toggle("paused", paused);
  motion.setAttribute("aria-pressed", String(paused));
  motion.title = paused ? "Resume motion" : "Pause motion";
  motion.setAttribute("aria-label", motion.title);
  motion.querySelector("path").setAttribute("d", paused ? "M6 4v16l13-8Z" : "M8 5v14M16 5v14");
}

const reduced = matchMedia("(prefers-reduced-motion: reduce)");
setPaused(reduced.matches);
reduced.addEventListener("change", e => setPaused(e.matches));
motion.addEventListener("click", () => setPaused(!document.body.classList.contains("paused")));
wall.addEventListener("click", () => setWall(!document.body.classList.contains("wall")));
window.addEventListener("hashchange", () => setWall(location.hash === "#wall"));
window.addEventListener("keydown", e => {
  if (e.key === "Escape" && document.body.classList.contains("wall")) setWall(false);
});
setWall(location.hash === "#wall");

refresh();
setInterval(refresh, 30_000);
