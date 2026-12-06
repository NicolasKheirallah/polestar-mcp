/**
 * MCP Apps (io.modelcontextprotocol/ui) inline widgets for flagship tools.
 *
 * Each widget is a self-contained HTML document (zero external network calls,
 * zero CDN dependencies) served as a `ui://` resource with MIME type
 * `text/html;profile=mcp-app`. Hosts that support MCP Apps render the widget
 * inside a sandboxed iframe and deliver the tool's `structuredContent` via
 * JSON-RPC over `postMessage` (`ui/notifications/tool-result`). Hosts without
 * MCP Apps support ignore `_meta.ui` and display the humanized prose as before.
 */

export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

export const CAR_STATUS_UI_URI = 'ui://polestar/car-status';
export const CHARGE_PLAN_UI_URI = 'ui://polestar/charge-plan';
export const BATTERY_HEALTH_UI_URI = 'ui://polestar/battery-health';

export interface UiAppResource {
  uri: string;
  name: string;
  title: string;
  description: string;
  mimeType: string;
  html: string;
}

const SHARED_STYLE = `
:root {
  color-scheme: light dark;
  --bg: #f7f7f5;
  --card: #ffffff;
  --border: rgba(0,0,0,0.09);
  --text: #111111;
  --muted: #5c5c5c;
  --accent: #e87722;
  --ok: #1b7f4b;
  --warn: #b45309;
  --danger: #b91c1c;
  --bar-bg: rgba(0,0,0,0.08);
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #111214;
    --card: #1a1c1f;
    --border: rgba(255,255,255,0.1);
    --text: #f3f4f6;
    --muted: #9ca3af;
    --accent: #f59e0b;
    --ok: #34d399;
    --warn: #fbbf24;
    --danger: #f87171;
    --bar-bg: rgba(255,255,255,0.1);
  }
}
* { box-sizing: border-box; margin: 0; padding: 0; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  background: var(--bg);
  color: var(--text);
  padding: 14px;
  font-size: 13px;
  line-height: 1.45;
}
.card {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 14px 16px;
}
.header {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 12px;
}
.title { font-size: 15px; font-weight: 600; letter-spacing: -0.01em; }
.muted { color: var(--muted); font-size: 12px; }
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: 10px;
  margin: 12px 0;
}
.stat {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px;
}
.stat-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
.stat-value { font-size: 18px; font-weight: 600; margin-top: 2px; }
.bar-track {
  height: 8px;
  border-radius: 999px;
  background: var(--bar-bg);
  overflow: hidden;
  margin: 8px 0 4px;
}
.bar-fill { height: 100%; background: var(--accent); border-radius: 999px; transition: width 0.25s ease; }
.pills { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.pill {
  font-size: 11px;
  font-weight: 500;
  padding: 3px 8px;
  border-radius: 999px;
  border: 1px solid var(--border);
}
.pill-ok { color: var(--ok); border-color: var(--ok); }
.pill-warn { color: var(--warn); border-color: var(--warn); }
.pill-danger { color: var(--danger); border-color: var(--danger); }
.chart { display: flex; align-items: flex-end; gap: 6px; height: 110px; margin: 14px 0 8px; padding-top: 10px; }
.col { flex: 1; min-width: 24px; display: flex; flex-direction: column; align-items: center; gap: 4px; height: 100%; justify-content: flex-end; }
.col-bar { width: 100%; border-radius: 4px 4px 0 0; background: var(--accent); min-height: 4px; }
.col-lbl { font-size: 10px; color: var(--muted); }
.col-val { font-size: 10px; font-weight: 500; }
.list { margin-top: 10px; padding-left: 16px; color: var(--muted); font-size: 12px; }
.list li { margin-bottom: 3px; }
`;

const BRIDGE_JS = `
(function initBridge(onResult) {
  window.addEventListener('message', function (ev) {
    var msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.method === 'ui/notifications/tool-result' && msg.params) {
      onResult(msg.params);
    }
  });
  try {
    window.parent.postMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'ui/initialize',
      params: { appInfo: { name: 'polestar-mcp', version: '0.3.0' }, capabilities: {} }
    }, '*');
  } catch (e) {}
})
`;

const CAR_STATUS_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Polestar Status</title>
<style>${SHARED_STYLE}</style>
</head>
<body>
<div class="card" id="root">
  <div class="header">
    <div class="title" id="heading">Polestar Status</div>
    <div class="muted" id="sub">Waiting for vehicle telemetry...</div>
  </div>
  <div class="bar-track"><div class="bar-fill" id="soc-bar" style="width:0%"></div></div>
  <div class="grid" id="stats"></div>
  <div class="pills" id="pills"></div>
  <ul class="list" id="notes"></ul>
</div>
<script>
function el(tag, cls, text) {
  var node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = String(text);
  return node;
}
function addStat(parent, label, value) {
  var box = el('div', 'stat');
  box.appendChild(el('div', 'stat-label', label));
  box.appendChild(el('div', 'stat-value', value));
  parent.appendChild(box);
}
${BRIDGE_JS}(function (params) {
  var sc = params.structuredContent || {};
  var data = sc.data || {};
  var bat = data.battery || {};
  var ext = data.exterior || {};
  var health = data.health || {};
  var avail = data.availability || {};

  document.getElementById('heading').textContent = sc.vin ? 'Polestar ' + sc.vin : 'Polestar Status';
  document.getElementById('sub').textContent = avail.status ? avail.status + (avail.usageMode ? ' · ' + avail.usageMode : '') : 'Read-only M2M telemetry';

  var soc = typeof bat.chargePct === 'number' ? Math.max(0, Math.min(100, bat.chargePct)) : 0;
  document.getElementById('soc-bar').style.width = soc + '%';

  var stats = document.getElementById('stats');
  stats.textContent = '';
  addStat(stats, 'Battery', bat.chargePct != null ? bat.chargePct + '%' : 'n/a');
  addStat(stats, 'Range', bat.rangeKm != null ? Math.round(bat.rangeKm) + ' km' : 'n/a');
  addStat(stats, 'Odometer', data.odometerMeters != null ? Math.round(data.odometerMeters / 1000).toLocaleString() + ' km' : 'n/a');
  addStat(stats, 'Service', health.daysToService != null ? health.daysToService + ' d' : 'n/a');

  var pills = document.getElementById('pills');
  pills.textContent = '';
  if (bat.connection) pills.appendChild(el('span', 'pill', bat.connection + (bat.chargingStatus ? ' · ' + bat.chargingStatus : '')));
  if (ext.lockState) {
    var cls = ext.lockState === 'locked' ? 'pill pill-ok' : ext.lockState === 'unlocked' ? 'pill pill-warn' : 'pill';
    pills.appendChild(el('span', cls, 'Locks: ' + ext.lockState));
  }
  if (ext.alarmState) {
    var acls = ext.alarmState === 'triggered' ? 'pill pill-danger' : 'pill';
    pills.appendChild(el('span', acls, 'Alarm: ' + ext.alarmState));
  }
  var warnings = Array.isArray(health.warnings) ? health.warnings : [];
  pills.appendChild(el('span', warnings.length ? 'pill pill-warn' : 'pill pill-ok', warnings.length ? warnings.length + ' warning(s)' : 'No warnings'));

  var notes = document.getElementById('notes');
  notes.textContent = '';
  if (Array.isArray(ext.openItems) && ext.openItems.length > 0) {
    notes.appendChild(el('li', '', 'Open: ' + ext.openItems.join(', ')));
  }
  if (warnings.length > 0) {
    notes.appendChild(el('li', '', 'Warnings: ' + warnings.join(', ')));
  }
});
</script>
</body>
</html>`;

const CHARGE_PLAN_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Polestar Charge Plan</title>
<style>${SHARED_STYLE}</style>
</head>
<body>
<div class="card" id="root">
  <div class="header">
    <div class="title" id="heading">Cheapest Charge Plan</div>
    <div class="muted" id="sub">Waiting for charge schedule...</div>
  </div>
  <div class="grid" id="stats"></div>
  <div class="chart" id="chart"></div>
  <ul class="list" id="assumptions"></ul>
</div>
<script>
function el(tag, cls, text) {
  var node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = String(text);
  return node;
}
function addStat(parent, label, value) {
  var box = el('div', 'stat');
  box.appendChild(el('div', 'stat-label', label));
  box.appendChild(el('div', 'stat-value', value));
  parent.appendChild(box);
}
${BRIDGE_JS}(function (params) {
  var sc = params.structuredContent || {};
  var data = sc.data || {};
  var steps = Array.isArray(data.steps) ? data.steps : [];

  document.getElementById('heading').textContent = sc.vin ? 'Charge Plan · ' + sc.vin : 'Cheapest Charge Plan';
  document.getElementById('sub').textContent = data.feasible === false ? (data.reason || 'Not feasible') : (steps.length + ' scheduled hour(s) · read-only advice');

  var stats = document.getElementById('stats');
  stats.textContent = '';
  addStat(stats, 'Est. Cost', data.totalCost != null ? Number(data.totalCost).toFixed(2) : 'n/a');
  addStat(stats, 'Grid Energy', data.totalGridEnergyKwh != null ? data.totalGridEnergyKwh + ' kWh' : 'n/a');
  addStat(stats, 'Battery Added', data.energyNeededKwh != null ? data.energyNeededKwh + ' kWh' : 'n/a');
  addStat(stats, 'Hours', data.hoursNeeded != null ? data.hoursNeeded + ' h' : 'n/a');

  var chart = document.getElementById('chart');
  chart.textContent = '';
  var maxPrice = 0.01;
  for (var i = 0; i < steps.length; i++) {
    var p = Math.abs(Number(steps[i].price || 0));
    if (p > maxPrice) maxPrice = p;
  }
  for (var j = 0; j < steps.length; j++) {
    var s = steps[j];
    var col = el('div', 'col');
    col.appendChild(el('div', 'col-val', Number(s.price).toFixed(2)));
    var pct = Math.max(8, Math.round((Math.abs(Number(s.price || 0)) / maxPrice) * 70));
    var bar = el('div', 'col-bar');
    bar.style.height = pct + 'px';
    col.appendChild(bar);
    var hour = typeof s.startsAt === 'string' ? s.startsAt.slice(11, 16) : String(j + 1);
    col.appendChild(el('div', 'col-lbl', hour));
    chart.appendChild(col);
  }

  var list = document.getElementById('assumptions');
  list.textContent = '';
  var assumptions = Array.isArray(data.assumptions) ? data.assumptions : [];
  for (var k = 0; k < assumptions.length; k++) {
    list.appendChild(el('li', '', assumptions[k]));
  }
});
</script>
</body>
</html>`;

const BATTERY_HEALTH_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Polestar Battery Health</title>
<style>${SHARED_STYLE}</style>
</head>
<body>
<div class="card" id="root">
  <div class="header">
    <div class="title" id="heading">Battery Health</div>
    <div class="muted" id="sub">Waiting for degradation data...</div>
  </div>
  <div class="chart" id="chart"></div>
  <ul class="list" id="notes"></ul>
</div>
<script>
function el(tag, cls, text) {
  var node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = String(text);
  return node;
}
${BRIDGE_JS}(function (params) {
  var sc = params.structuredContent || {};
  var data = sc.data || {};
  var points = Array.isArray(data.points) ? data.points : [];
  document.getElementById('heading').textContent = sc.vin ? 'Battery Health · ' + sc.vin : 'Battery Health';
  document.getElementById('sub').textContent = data.sampleCount != null ? (data.sampleCount + ' samples over ' + (data.spanDays != null ? data.spanDays : '?') + ' days') : 'Estimates, not verdicts';
  var chart = document.getElementById('chart');
  chart.textContent = '';
  var vals = [];
  for (var i = 0; i < points.length; i++) {
    if (typeof points[i].impliedFullRangeKm === 'number') vals.push(points[i].impliedFullRangeKm);
  }
  var max = vals.length ? Math.max.apply(null, vals) : 1;
  var min = vals.length ? Math.min.apply(null, vals) : 0;
  var span = Math.max(1, max - min);
  for (var j = 0; j < points.length; j++) {
    var col = el('div', 'col');
    var h = 12 + Math.round(((Number(points[j].impliedFullRangeKm || 0) - min) / span) * 88);
    var bar = el('div', 'col-bar');
    bar.style.height = h + 'px';
    col.appendChild(bar);
    var d = typeof points[j].observedAt === 'number' ? new Date(points[j].observedAt) : null;
    col.appendChild(el('div', 'col-lbl', d ? (d.getUTCMonth() + 1) + '/' + d.getUTCDate() : ''));
    chart.appendChild(col);
  }
  var notes = document.getElementById('notes');
  notes.textContent = '';
  notes.appendChild(el('li', '', 'Range is conditions-dependent; a step can be a software range-model change, not degradation.'));
});
</script>
</body>
</html>`;

export const UI_APP_RESOURCES: readonly UiAppResource[] = [
  {
    uri: CAR_STATUS_UI_URI,
    name: 'polestar-car-status-ui',
    title: 'Polestar car status card',
    description: 'Interactive inline status card for get_car_status (MCP Apps UI extension).',
    mimeType: MCP_APP_MIME_TYPE,
    html: CAR_STATUS_HTML,
  },
  {
    uri: CHARGE_PLAN_UI_URI,
    name: 'polestar-charge-plan-ui',
    title: 'Polestar charge plan chart',
    description: 'Interactive hourly price and schedule chart for plan_cheapest_charge (MCP Apps UI extension).',
    mimeType: MCP_APP_MIME_TYPE,
    html: CHARGE_PLAN_HTML,
  },
  {
    uri: BATTERY_HEALTH_UI_URI,
    name: 'polestar-battery-health-ui',
    title: 'Polestar battery health chart',
    description: 'Implied full-charge range series for get_degradation_report (MCP Apps UI extension).',
    mimeType: MCP_APP_MIME_TYPE,
    html: BATTERY_HEALTH_HTML,
  },
];
