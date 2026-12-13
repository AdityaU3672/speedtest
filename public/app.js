const MB = 1024 * 1024;
const BITS_PER_BYTE = 8;
const WARMUP_MS = 700;
const PING_SAMPLES = 5;

const CONFIG = {
  download: { streams: 6, perTask: 16 * MB, maxBytes: 256 * MB, maxMs: 5500 },
  upload: { streams: 4, perTask: 8 * MB, maxBytes: 128 * MB, maxMs: 5000 },
};

const el = {
  edge: document.getElementById("edge"),
  value: document.getElementById("value"),
  unit: document.getElementById("unit"),
  phase: document.getElementById("phase"),
  spark: document.getElementById("spark"),
  download: document.getElementById("download"),
  downloadUnit: document.getElementById("downloadUnit"),
  upload: document.getElementById("upload"),
  uploadUnit: document.getElementById("uploadUnit"),
  latency: document.getElementById("latency"),
  data: document.getElementById("data"),
  again: document.getElementById("again"),
};

let runId = 0;
let controller = null;
let dataTotal = 0;
let downloadMbps = 0;
let uploadMbps = 0;
let sparkValues = [];
let uploadBuffer = null;
let uploadBlob = null;

const ctx = el.spark.getContext("2d");

function speedParts(mbps) {
  if (!Number.isFinite(mbps) || mbps <= 0) return { number: "0", unit: "Mbps" };
  if (mbps >= 1000) return { number: (mbps / 1000).toFixed(2), unit: "Gbps" };
  if (mbps >= 100) return { number: Math.round(mbps).toString(), unit: "Mbps" };
  if (mbps >= 1) return { number: mbps.toFixed(1), unit: "Mbps" };
  return { number: Math.round(mbps * 1000).toString(), unit: "Kbps" };
}

function formatSpeed(mbps) {
  const parts = speedParts(mbps);
  return `${parts.number} ${parts.unit}`;
}

function showHero(mbps) {
  const parts = speedParts(mbps);
  el.value.textContent = parts.number;
  el.unit.textContent = parts.unit;
}

function showStat(name, mbps) {
  const parts = speedParts(mbps);
  el[name].textContent = parts.number;
  el[name + "Unit"].textContent = parts.unit;
}

function showLatency(ms) {
  el.latency.textContent = ms >= 100 ? Math.round(ms).toString() : ms.toFixed(1);
}

function renderData(phaseBytes = 0) {
  const total = dataTotal + phaseBytes;
  el.data.textContent =
    total >= 1024 * MB ? `${(total / (1024 * MB)).toFixed(2)} GB` : `${(total / MB).toFixed(1)} MB`;
}

function resizeSpark() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const rect = el.spark.getBoundingClientRect();
  const width = Math.max(1, Math.round(rect.width));
  const height = Math.max(1, Math.round(rect.height));
  const pixelWidth = Math.round(width * dpr);
  const pixelHeight = Math.round(height * dpr);
  if (el.spark.width !== pixelWidth || el.spark.height !== pixelHeight) {
    el.spark.width = pixelWidth;
    el.spark.height = pixelHeight;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { width, height };
}

function drawSpark() {
  const { width, height } = resizeSpark();
  ctx.clearRect(0, 0, width, height);

  ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, height - 0.5);
  ctx.lineTo(width, height - 0.5);
  ctx.stroke();

  if (sparkValues.length < 2) return;

  const max = Math.max(10, ...sparkValues);
  const logMax = Math.log10(max + 1);
  const points = sparkValues.map((value, index) => {
    const x = (index / (sparkValues.length - 1)) * width;
    const normalized = Math.min(1, Math.log10(value + 1) / logMax);
    const y = height - 6 - normalized * (height - 16);
    return [x, y];
  });

  const fill = ctx.createLinearGradient(0, 0, 0, height);
  fill.addColorStop(0, "rgba(56, 232, 178, 0.32)");
  fill.addColorStop(1, "rgba(56, 232, 178, 0)");

  ctx.beginPath();
  ctx.moveTo(points[0][0], height);
  for (const [x, y] of points) ctx.lineTo(x, y);
  ctx.lineTo(points[points.length - 1][0], height);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();

  ctx.beginPath();
  points.forEach(([x, y], index) => {
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = "#38e8b2";
  ctx.lineWidth = 2;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.stroke();
}

function resetSpark() {
  sparkValues = [];
  drawSpark();
}

function pushSpark(speed) {
  sparkValues.push(Math.max(0, speed));
  if (sparkValues.length > 60) sparkValues.shift();
  drawSpark();
}

function createTracker(onTick) {
  const tracker = {
    start: 0,
    bytes: 0,
    samples: [],
    timer: 0,
    uiTimer: 0,
    add(amount) {
      if (amount > 0) tracker.bytes += amount;
    },
    begin() {
      tracker.start = performance.now();
      tracker.bytes = 0;
      tracker.samples = [{ t: 0, b: 0 }];
      tracker.timer = setInterval(() => tracker.sample(), 100);
      tracker.uiTimer = setInterval(() => {
        const speed = tracker.live();
        if (speed !== null) onTick(speed, tracker.bytes);
      }, 100);
    },
    sample() {
      tracker.samples.push({ t: performance.now() - tracker.start, b: tracker.bytes });
      if (tracker.samples.length > 1200) tracker.samples.shift();
    },
    live() {
      if (tracker.samples.length < 2) return null;
      const now = performance.now() - tracker.start;
      const cutoff = now - 1000;
      let index = tracker.samples.length - 1;
      while (index > 0 && tracker.samples[index - 1].t > cutoff) index -= 1;
      const first = tracker.samples[index];
      const last = tracker.samples[tracker.samples.length - 1];
      const seconds = (last.t - first.t) / 1000;
      if (seconds < 0.15) return 0;
      return ((last.b - first.b) * BITS_PER_BYTE) / seconds / 1e6;
    },
    end() {
      clearInterval(tracker.timer);
      clearInterval(tracker.uiTimer);
      tracker.sample();
      const last = tracker.samples[tracker.samples.length - 1];
      if (!last) return 0;
      const warmup = Math.min(WARMUP_MS, last.t * 0.33);
      let index = tracker.samples.findIndex((sample) => sample.t >= warmup);
      if (index < 0) index = tracker.samples.length - 1;
      const first = tracker.samples[Math.max(0, index - 1)];
      const seconds = (last.t - first.t) / 1000;
      if (seconds < 0.1) return 0;
      return ((last.b - first.b) * BITS_PER_BYTE) / seconds / 1e6;
    },
  };
  return tracker;
}

function parseServerTiming(header) {
  if (!header) return 0;
  const match = /app;dur=([\d.]+)/i.exec(header);
  return match ? Number(match[1]) : 0;
}

function uploadBody(bytes) {
  if (!uploadBuffer) {
    uploadBuffer = new Uint8Array(CONFIG.upload.perTask);
    uploadBlob = new Blob([uploadBuffer]);
  }
  if (bytes === uploadBuffer.byteLength) return uploadBlob;
  return new Blob([uploadBuffer.slice(0, bytes)]);
}

async function downloadTask(bytes, tracker, signal) {
  const response = await fetch(`/api/download?bytes=${bytes}&cb=${Math.random()}`, {
    cache: "no-store",
    signal,
  });
  if (!response.ok || !response.body) throw new Error(`download failed: ${response.status}`);

  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    tracker.add(value.byteLength);
  }
}

function uploadOnce(blob, tracker, signal) {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    let last = 0;
    let settled = false;

    const onAbort = () => {
      try {
        xhr.abort();
      } catch {
        finish();
      }
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve();
    };

    xhr.open("POST", `/api/upload?cb=${Math.random()}`);
    xhr.upload.onprogress = (event) => {
      const delta = event.loaded - last;
      if (delta > 0) {
        last = event.loaded;
        tracker.add(delta);
      }
    };
    xhr.onload = () => {
      if (last < blob.size) tracker.add(blob.size - last);
      finish();
    };
    xhr.onerror = finish;
    xhr.onabort = finish;

    if (signal.aborted) {
      finish();
      return;
    }

    signal.addEventListener("abort", onAbort, { once: true });

    try {
      xhr.send(blob);
    } catch {
      finish();
    }
  });
}

function uploadTask(bytes, tracker, signal) {
  return uploadOnce(uploadBody(bytes), tracker, signal);
}

async function runPhase(id, config, makeTask, tracker) {
  const phaseController = new AbortController();
  controller = phaseController;
  const deadline = performance.now() + config.maxMs;
  const timer = setTimeout(() => phaseController.abort(), config.maxMs);
  let scheduled = 0;
  const active = new Set();

  const launch = () => {
    if (id !== runId) return false;
    if (scheduled >= config.maxBytes) return false;
    if (performance.now() >= deadline) return false;
    const bytes = Math.min(config.perTask, config.maxBytes - scheduled);
    scheduled += bytes;
    const task = Promise.resolve()
      .then(() => makeTask(bytes, tracker, phaseController.signal))
      .catch(() => {})
      .finally(() => active.delete(task));
    active.add(task);
    return true;
  };

  while (active.size < config.streams && launch()) {}

  while (active.size > 0) {
    await Promise.race(active);
    if (id !== runId) break;
    if (performance.now() >= deadline) phaseController.abort();
    while (active.size < config.streams && launch()) {}
  }

  clearTimeout(timer);
  const result = tracker.end();
  if (id !== runId) return null;
  return result;
}

async function measureLatency(id, signal) {
  el.phase.textContent = "Measuring latency";
  resetSpark();
  const samples = [];

  for (let index = 0; index <= PING_SAMPLES; index += 1) {
    const started = performance.now();
    const response = await fetch(`/api/ping?cb=${Math.random()}`, {
      cache: "no-store",
      signal,
    });
    await response.text();
    const elapsed = performance.now() - started;
    const edge = response.headers.get("x-colo");
    if (edge) el.edge.textContent = `Cloudflare edge · ${edge}`;
    if (index > 0) {
      samples.push(Math.max(0, elapsed - parseServerTiming(response.headers.get("server-timing"))));
    }
  }

  samples.sort((a, b) => a - b);
  const latency = samples[Math.floor(samples.length / 2)] ?? 0;
  showLatency(latency);
  return latency;
}

async function measureDownload(id) {
  el.phase.textContent = "Measuring download";
  resetSpark();
  const tracker = createTracker((speed, bytes) => {
    if (id !== runId) return;
    showHero(speed);
    pushSpark(speed);
    renderData(bytes);
  });
  tracker.begin();

  const result = await runPhase(id, CONFIG.download, downloadTask, tracker);
  if (id !== runId) return null;

  downloadMbps = result ?? 0;
  dataTotal += tracker.bytes;
  showStat("download", downloadMbps);
  showHero(downloadMbps);
  renderData();
  return downloadMbps;
}

async function measureUpload(id) {
  el.phase.textContent = "Measuring upload";
  resetSpark();
  const tracker = createTracker((speed, bytes) => {
    if (id !== runId) return;
    showHero(speed);
    pushSpark(speed);
    renderData(bytes);
  });
  tracker.begin();

  const result = await runPhase(id, CONFIG.upload, uploadTask, tracker);
  if (id !== runId) return null;

  uploadMbps = result ?? 0;
  dataTotal += tracker.bytes;
  showStat("upload", uploadMbps);
  showHero(uploadMbps);
  renderData();
  return uploadMbps;
}

function resetUI() {
  el.phase.textContent = "Starting";
  el.edge.textContent = "Cloudflare edge";
  showHero(0);
  el.download.textContent = "—";
  el.downloadUnit.textContent = "Mbps";
  el.upload.textContent = "—";
  el.uploadUnit.textContent = "Mbps";
  el.latency.textContent = "—";
  el.data.textContent = "0.0 MB";
  resetSpark();
}

async function runTest() {
  const id = ++runId;
  if (controller) controller.abort();
  controller = null;
  dataTotal = 0;
  downloadMbps = 0;
  uploadMbps = 0;
  resetUI();

  try {
    const pingController = new AbortController();
    controller = pingController;
    await measureLatency(id, pingController.signal);
    if (id !== runId) return;

    await measureDownload(id);
    if (id !== runId) return;

    await measureUpload(id);
    if (id !== runId) return;

    el.phase.textContent = `Complete · ${formatSpeed(uploadMbps)} upload`;
    showHero(downloadMbps);
  } catch (error) {
    if (id !== runId || error?.name === "AbortError") return;
    console.error(error);
    el.phase.textContent = "Test failed — press Test again";
  }
}

el.again.addEventListener("click", () => {
  runTest();
});

window.addEventListener("resize", drawSpark);

resetSpark();
setTimeout(runTest, 150);
