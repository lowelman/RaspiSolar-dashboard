// RaspiSolar dashboard: reads the sensor data from Supabase and draws it with Chart.js.
//
// The key below is the *publishable* key: it is meant to be public. The database only
// allows reading with it (Row Level Security), so it cannot be used to change data.
const SUPABASE_URL = "https://tipbubttwihhyfivmnsw.supabase.co";
const SUPABASE_KEY = "sb_publishable_V1GFdeSSf149EAleAINo9A_sN3tQj6q";

const TZ = "Europe/Madrid";          // show all times in the Pi's local time
const STALE_MINUTES = 20;            // warn when the newest reading is older than this
const REFRESH_MS = 5 * 60 * 1000;    // reload everything every 5 minutes

// For each range: how far back, and how big each averaged block is (keeps charts at ≤ ~500 points)
const RANGES = {
  "24h": { ms: 24 * 3600e3,       bucket: "5 minutes",  bucketMs: 5 * 60e3,     note: "5-minute averages" },
  "7d":  { ms: 7 * 86400e3,       bucket: "30 minutes", bucketMs: 30 * 60e3,    note: "30-minute averages" },
  "30d": { ms: 30 * 86400e3,      bucket: "2 hours",    bucketMs: 2 * 3600e3,   note: "2-hour averages" },
  "1y":  { ms: 365 * 86400e3,     bucket: "1 day",      bucketMs: 86400e3,      note: "daily averages" },
  "all": { from: "2022-12-01T00:00:00Z", bucket: "3 days", bucketMs: 3 * 86400e3, note: "3-day averages" },
};

const MPPT_STATES = { 0: "Off", 1: "Limited", 2: "MPPT active" };

let currentRange = "24h";
const charts = {};   // Chart.js objects, by chart id

// ---------- talking to Supabase ----------

async function api(path, body) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: body ? "POST" : "GET",
    headers: { apikey: SUPABASE_KEY, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

const latest = (table) => api(`${table}?select=*&order=measured_at.desc&limit=1`).then((r) => r[0]);

// ---------- formatting helpers ----------

const fmtTime = (d, opts) => new Intl.DateTimeFormat("en-GB", { timeZone: TZ, ...opts }).format(d);
const fullTime = (d) => fmtTime(d, { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

function tickFormat(range) {
  if (range === "24h") return (v) => fmtTime(new Date(v), { hour: "2-digit", minute: "2-digit" });
  if (range === "7d") return (v) => fmtTime(new Date(v), { weekday: "short", day: "numeric" });
  if (range === "30d") return (v) => fmtTime(new Date(v), { day: "numeric", month: "short" });
  return (v) => fmtTime(new Date(v), { month: "short", year: "numeric" });
}

// Difference between Madrid time and UTC right now (1 h in winter, 2 h in summer)
function tzOffsetMs() {
  const now = new Date();
  const asIf = (tz) => Date.parse(now.toLocaleString("en-US", { timeZone: tz }));
  return asIf(TZ) - asIf("UTC");
}

// Axis labels at round moments in Madrid time: every 3 hours, every day, ..., every 3 months
function makeTicks(from, to, range) {
  const off = tzOffsetMs();
  const ticks = [];
  if (range === "1y" || range === "all") {
    const months = range === "1y" ? 1 : 6;
    const d = new Date(from + off);
    let y = d.getUTCFullYear(), m = Math.ceil((d.getUTCMonth() + 1) / months) * months;
    for (;;) {
      const t = Date.UTC(y, m, 1) - off;
      if (t > to) break;
      if (t >= from) ticks.push(t);
      m += months; if (m >= 12) { m -= 12; y += 1; }
    }
    return ticks;
  }
  const step = { "24h": 3 * 3600e3, "7d": 86400e3, "30d": 5 * 86400e3 }[range];
  for (let t = Math.ceil((from + off) / step) * step - off; t <= to; t += step) ticks.push(t);
  return ticks;
}

function num(v, digits) {
  return v === null || v === undefined ? "–" : Number(v).toFixed(digits);
}

function minutesAgo(d) {
  return Math.round((Date.now() - d.getTime()) / 60000);
}

function agoText(d) {
  const m = minutesAgo(d);
  if (m < 1) return "just now";
  if (m < 120) return `${m} min ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)} hours ago`;
  return `${Math.round(m / 1440)} days ago`;
}

// ---------- "Now" tiles ----------

function tile(label, value, unit) {
  const el = document.createElement("div");
  el.className = "tile";
  const l = document.createElement("div"); l.className = "label"; l.textContent = label;
  const v = document.createElement("div"); v.className = "value"; v.textContent = value;
  if (unit) { const u = document.createElement("span"); u.className = "unit"; u.textContent = unit; v.appendChild(u); }
  el.append(l, v);
  return el;
}

async function loadNow() {
  const [bat, chg] = await Promise.all([latest("bat_data"), latest("charger_data")]);
  const tiles = document.getElementById("tiles");
  tiles.replaceChildren(
    tile("Battery temp 1", num(bat?.temp1, 1), "°C"),
    tile("Battery temp 2", num(bat?.temp2, 1), "°C"),
    tile("Battery voltage", num(chg?.bat_v, 2), "V"),
    tile("Battery current", num(chg?.bat_a, 2), "A"),
    tile("Solar power", num(chg?.charge_p, 0), "W"),
    tile("Panel voltage", num(chg?.panel_v, 1), "V"),
    tile("Yield today", num(chg?.yield_today, 2), "kWh"),
    tile("Max power today", num(chg?.max_p, 0), "W"),
    tile("Charger", chg ? (MPPT_STATES[chg.mppt_state] ?? String(chg.mppt_state)) : "–"),
    tile("Load output", chg?.load_state ?? "–"),
    tile("Heater", bat ? (bat.hmode === "hon" ? "on" : "off") : "–"),
  );

  // status line + stale warning, per sensor
  const parts = [], stale = [];
  for (const [name, row] of [["temperature", bat], ["charger", chg]]) {
    if (!row) { stale.push(`No ${name} data found.`); continue; }
    const t = new Date(row.measured_at);
    parts.push(`${name}: ${fullTime(t)} (${agoText(t)})`);
    if (minutesAgo(t) > STALE_MINUTES) stale.push(`No new ${name} reading since ${fullTime(t)} – check the Raspberry Pi.`);
  }
  document.getElementById("status-line").textContent = "Last reading – " + parts.join(" · ");
  const warn = document.getElementById("stale-warning");
  warn.hidden = stale.length === 0;
  document.getElementById("stale-text").textContent = stale.join(" ");
}

// ---------- history charts ----------

const css = (name) => getComputedStyle(document.querySelector(".viz-root")).getPropertyValue(name).trim();

// Chart definitions: which function feeds it and which columns it shows.
// Each series: [column, label, color variable from style.css, optional extras]
// onOff: the column is 0/1 (heater) - drawn as steps and shown as "on"/"off"
const CHARTS = [
  { id: "temp",  title: "Battery temperature (°C) – shaded: heater on", fn: "bat_history", digits: 1,
    series: [["temp1", "Sensor 1", "--green"], ["temp2", "Sensor 2", "--orange"], ["heater", "Heater", "--blue", { onOff: true }]] },
  { id: "batv",  title: "Battery voltage (V)",      fn: "charger_history", series: [["bat_v", "Battery voltage", "--blue"]], digits: 2 },
  { id: "bata",  title: "Battery current (A)",      fn: "charger_history", series: [["bat_a", "Battery current", "--red"]], digits: 2 },
  { id: "power", title: "Solar charge power (W)",   fn: "charger_history", series: [["charge_p", "Solar power", "--blue"]], digits: 0 },
  { id: "panv",  title: "Solar panel voltage (V)",  fn: "charger_history", series: [["panel_v", "Panel voltage", "--blue"]], digits: 1 },
];

// How one value is written in tooltips and tables
function fmtValue(series, v, digits) {
  if (series[3]?.onOff) return v === null || v === undefined ? "–" : (v >= 1 ? "on" : "off");
  return num(v, digits);
}

function buildCards() {
  const wrap = document.getElementById("charts");
  for (const c of CHARTS) {
    const card = document.createElement("div");
    card.className = "card";
    card.innerHTML = `<h3></h3><div class="canvas-wrap"><canvas></canvas></div>
      <details><summary>Show as table</summary><div class="table-wrap"></div></details>`;
    card.querySelector("h3").textContent = c.title;
    card.querySelector("canvas").setAttribute("aria-label", c.title + " chart");
    wrap.appendChild(card);
    c.card = card;
  }
}

// Turn rows into chart points; insert a break (null) where the Pi was offline,
// so the line doesn't draw a misleading straight line across the gap.
function toPoints(rows, key, bucketMs) {
  const pts = [];
  let prev = null;
  for (const r of rows) {
    const x = new Date(r.bucket).getTime();
    if (prev !== null && x - prev > 2.5 * bucketMs) pts.push({ x: prev + bucketMs, y: null });
    pts.push({ x, y: r[key] });
    prev = x;
  }
  return pts;
}

function fillTable(c, rows) {
  const t = document.createElement("table");
  const head = ["Time", ...c.series.map(([, label]) => label)];
  t.innerHTML = "<thead><tr></tr></thead><tbody></tbody>";
  for (const h of head) { const th = document.createElement("th"); th.textContent = h; t.tHead.rows[0].appendChild(th); }
  for (const r of [...rows].reverse()) {
    const tr = t.tBodies[0].insertRow();
    tr.insertCell().textContent = fullTime(new Date(r.bucket));
    for (const s of c.series) tr.insertCell().textContent = fmtValue(s, r[s[0]], c.digits);
  }
  c.card.querySelector(".table-wrap").replaceChildren(t);
}

// "#338ced" + 0.25 -> "rgba(51,140,237,0.25)" (a see-through version of a color)
function withAlpha(hex, alpha) {
  const n = parseInt(hex.replace("#", ""), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

// Chart.js plugin: draws a shaded vertical band behind the lines for every time block
// in which an on/off series (the heater) was on.
const bandsPlugin = {
  id: "onOffBands",
  beforeDatasetsDraw(chart) {
    const { ctx, chartArea, scales } = chart;
    ctx.save();
    ctx.beginPath();
    ctx.rect(chartArea.left, chartArea.top, chartArea.width, chartArea.height);
    ctx.clip();   // never draw outside the plot area
    for (const ds of chart.data.datasets) {
      if (!ds.bandMs) continue;
      ctx.fillStyle = ds.backgroundColor;
      for (const p of ds.data) {
        if (p.y < 1) continue;
        const x1 = scales.x.getPixelForValue(p.x);
        const x2 = scales.x.getPixelForValue(p.x + ds.bandMs);
        ctx.fillRect(x1, chartArea.top, Math.max(x2 - x1, 1.5), chartArea.height);   // at least 1.5 px wide, so short "on" periods stay visible
      }
    }
    ctx.restore();
  },
};

function drawChart(c, rows, range, from, to) {
  const r = RANGES[range];
  const hasBands = c.series.some((s) => s[3]?.onOff);
  const datasets = c.series.map(([key, label, colorVar, extra]) => (extra?.onOff ? {
    // on/off series: not drawn as a line, but as shaded bands (see bandsPlugin).
    // It sits on its own hidden 0..1 scale so it doesn't change the °C axis.
    label: label + " on",
    data: toPoints(rows, key, r.bucketMs),   // same points as the lines, so hovering lines up
    bandMs: r.bucketMs,
    yAxisID: "bands",
    backgroundColor: withAlpha(css(colorVar), 0.22),
    borderColor: withAlpha(css(colorVar), 0.22),
    showLine: false,
    pointRadius: 0,
    pointHoverRadius: 0,
  } : {
    label,
    data: toPoints(rows, key, r.bucketMs),
    borderColor: css(colorVar),
    backgroundColor: css(colorVar),
    borderWidth: 2,
    pointRadius: 0,
    pointHoverRadius: 5,
    pointHoverBorderColor: css("--surface-1"),
    pointHoverBorderWidth: 2,
    spanGaps: false,
    tension: 0,
  }));

  const grid = css("--grid"), ink2 = css("--text-secondary");
  const options = {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    parsing: false,
    interaction: { mode: "index", intersect: false },   // hover anywhere on the x-axis
    plugins: {
      legend: { display: c.series.length > 1, align: "start", labels: { color: ink2, boxWidth: 12, boxHeight: hasBands ? 10 : 2 } },
      tooltip: {
        callbacks: {
          title: (items) => fullTime(new Date(items[0].parsed.x)),
          label: (item) => ` ${c.series[item.datasetIndex][1]}: ${fmtValue(c.series[item.datasetIndex], item.parsed.y, c.digits)}`,
        },
      },
    },
    scales: {
      x: {
        type: "linear",
        // "All" starts at the first data point; the other ranges show exactly the chosen period
        min: range === "all" && rows.length ? new Date(rows[0].bucket).getTime() : from,
        max: to,
        afterBuildTicks: (axis) => { axis.ticks = makeTicks(axis.min, axis.max, range).map((value) => ({ value })); },
        ticks: { color: ink2, callback: tickFormat(range), autoSkip: true, maxRotation: 0 },
        grid: { color: grid, drawTicks: false },
        border: { color: css("--axis") },
      },
      y: {
        ticks: { color: ink2, maxTicksLimit: 6 },
        grid: { color: grid, drawTicks: false },
        border: { display: false },
      },
      ...(hasBands ? { bands: { display: false, min: 0, max: 1 } } : {}),
    },
  };

  if (charts[c.id]) charts[c.id].destroy();
  charts[c.id] = new Chart(c.card.querySelector("canvas"), { type: "line", data: { datasets }, options, plugins: [bandsPlugin] });
}

async function loadHistory(range) {
  const r = RANGES[range];
  const to = new Date();
  const from = r.from ? new Date(r.from) : new Date(to.getTime() - r.ms);
  const args = { p_from: from.toISOString(), p_to: to.toISOString(), p_bucket: r.bucket };
  document.getElementById("bucket-note").textContent = `Showing ${r.note}. Hover a chart for exact values.`;

  const [batRows, chgRows] = await Promise.all([api("rpc/bat_history", args), api("rpc/charger_history", args)]);
  if (range !== currentRange) return;   // user clicked another range meanwhile
  for (const c of CHARTS) {
    const rows = c.fn === "bat_history" ? batRows : chgRows;
    drawChart(c, rows, range, from.getTime(), to.getTime());
    fillTable(c, rows);
  }
}

// ---------- startup ----------

function showError(err) {
  console.error(err);
  const s = document.getElementById("status-line");
  s.textContent = "Could not load data: " + err.message;
  s.classList.add("error");
}

async function refresh() {
  try {
    document.getElementById("status-line").classList.remove("error");
    await Promise.all([loadNow(), loadHistory(currentRange)]);
  } catch (err) {
    showError(err);
  }
}

document.addEventListener("DOMContentLoaded", () => {
  buildCards();
  document.getElementById("ranges").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-range]");
    if (!btn) return;
    currentRange = btn.dataset.range;
    for (const b of document.querySelectorAll("#ranges button")) b.setAttribute("aria-pressed", String(b === btn));
    loadHistory(currentRange).catch(showError);
  });
  // redraw in the right colors when the phone/PC switches between light and dark mode
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => loadHistory(currentRange).catch(showError));
  refresh();
  setInterval(refresh, REFRESH_MS);
});
