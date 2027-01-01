const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const {setImmediate: settle} = require("node:timers/promises");
const {test} = require("node:test");
const vm = require("node:vm");

const app = readFileSync(join(__dirname, "../src/ups_monitor/static/app.js"), "utf8");
const ups = {serial: "A", name: "Test UPS", model: "Test model", active: true, online: true};
const samples = [0, 60000].map(received_at => ({received_at, battery_charge: 99, power_watts: 40}));

// Run the dashboard including its initial poll, with no network or real timers.
function dashboard() {
  const classes = new Set();
  const nodes = {};
  const noop = () => {};
  const element = () => ({
    dataset: {}, setAttribute: noop, addEventListener: noop, querySelector: element,
    replaceChildren(...children) { this.children = children; },
  });
  const find = selector => nodes[selector] ??= element();
  Object.assign(find("#metric"), {value: "power_watts", selectedOptions: [{textContent: "W"}]});
  Object.assign(find("#historyChart"), {
    getBoundingClientRect: () => ({width: 600, height: 240}),
    getContext: () => ({
      scale: noop, beginPath: noop, moveTo: noop, lineTo: noop, stroke: noop,
      fillText: noop, arc: noop, fill: noop, measureText: () => ({width: 20}),
    }),
  });

  const api = {devices: [ups], history: {samples}, requests: []};
  const context = vm.createContext({
    document: {
      querySelector: find, querySelectorAll: () => [], createElement: element,
      body: {classList: {
        contains: name => classes.has(name),
        toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name),
      }},
    },
    window: {addEventListener: noop}, location: {hash: ""}, history: {replaceState: noop},
    matchMedia: element, ResizeObserver: class { observe() {} }, setInterval: noop,
    AbortSignal: {timeout: noop},
    async fetch(url) {
      api.requests.push(url);
      const routes = {
        "/api/v1/devices": {devices: api.devices},
        "/api/v1/devices/A/history": api.history,
        "/api/v1/events": {events: []},
        "/api/v1/power-history": {watts: []},
      };
      return {ok: true, json: () => routes[url.split("?")[0]]};
    },
  });
  vm.runInContext(app, context);
  return {api, find, context};
}

test("cards and chart preserve zero and overloads, leaving gaps for bad percentages", async () => {
  const {api, context, find} = dashboard();
  await settle();
  const card = (battery_charge, load_percent) =>
    context.createDeviceCard({...ups, status: "online", battery_charge, load_percent}, 0).innerHTML;
  assert.match(card(0, 0), /Battery <b>0%/);
  assert.match(card(0, 0), /Load<\/small>0%/);
  assert.match(card(150, 115), /Load<\/small>115%/);
  for (const invalid of [150, -1, null, undefined, true, "42"]) {
    assert.match(card(invalid, 0), /Battery <b>—/);
  }
  assert.match(card(100, -1), /Load<\/small>—/);

  const chart = find("#historyChart");
  const ctx = chart.getContext();
  const paths = [];
  let path;
  ctx.beginPath = () => { path = []; };
  ctx.moveTo = (x, y) => path.push(["move", y]);
  ctx.lineTo = (x, y) => path.push(["line", y]);
  ctx.stroke = () => { if (ctx.lineWidth === 2) paths.push(path); };
  chart.getContext = () => ctx;
  find("#metric").value = "load_percent";
  api.history = {samples: [[0, 0], [150, -1], [100, 100], [50, 115]].map(
    ([battery_charge, load_percent], i) => ({received_at: i * 60000, battery_charge, load_percent})
  )};
  await context.loadHistory();
  assert.equal(paths.length, 2);
  for (const line of paths) {
    assert.deepEqual(line.map(point => point[0]), ["move", "move", "line"]);
  }
  assert.ok(paths[1][2][1] < paths[1][1][1], "115% plots above 100%");
});

for (const [scenario, wall, devices] of [
  ["inactive UPS on dashboard", false, [{...ups, active: false}]],
  ["inactive UPS in wall view", true, [{...ups, active: false}]],
  ["empty fleet in wall view", true, []],
]) {
  test(scenario + " clears history and ignores a late reply", async () => {
    const {api, find, context} = dashboard();
    await settle();
    assert.equal(find("#chartTitle").textContent, ups.name);
    assert.equal(find("#context").textContent, ups.model);
    assert.equal(find("#historyChart").hidden, false);

    let release;
    api.history = new Promise((resolve, reject) => {
      release = devices.length ? () => resolve({samples}) : () => reject(new Error("late failure"));
    });
    const pending = context.loadHistory();
    if (wall) context.setWall(true);
    api.requests.length = 0;
    api.devices = devices;
    await context.refresh();
    assert.equal(find("#deviceGrid").children.length, 0);
    assert.equal(find("#inactiveList").children.length, devices.length);
    assert.equal(api.requests.some(url => url.includes("/history?")), false);
    if (wall) assert.equal(api.requests.some(url => url.includes("/events?")), false);

    function checkCleared() {
      assert.equal(find("#chartTitle").textContent, "Select a UPS");
      assert.equal(find("#context").textContent, "");
      assert.equal(find("#historyChart").hidden, true);
      assert.equal(find("#emptyChart").hidden, false);
      assert.equal(find("#emptyChart").textContent, "No active UPS.");
      assert.equal(vm.runInContext("state.history.length", context), 0);
    }
    checkCleared();
    release();
    await pending;
    if (wall) context.setWall(false);
    checkCleared();
  });
}

test("a late reply cannot overwrite fresh history for the same UPS after recovery", async () => {
  const {api, find, context} = dashboard();
  await settle();
  let release;
  api.history = new Promise(resolve => { release = resolve; });
  const pending = context.loadHistory();
  context.setWall(true);
  api.devices = [];
  await context.refresh();

  api.devices = [ups];
  api.history = {samples: samples.map(sample => ({...sample, power_watts: 91}))};
  await context.refresh();
  context.setWall(false);
  await settle();
  assert.equal(find("#historyChart").hidden, false);
  assert.equal(find("#chartTitle").textContent, ups.name);
  release({samples});
  await pending;
  assert.equal(vm.runInContext("state.history[0].power_watts", context), 91);
});
