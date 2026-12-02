/* =========================================================
   FireGuard AIoT - dashboard
   MQTT (HiveMQ) <-> ESP32 Wokwi + layanan ML
   ========================================================= */
const PREFIX = "fireguard-uas-unesa-24c";
const T = {
  sensor: PREFIX + "/sensor",
  alarm: PREFIX + "/alarm",
  cmd: PREFIX + "/cmd",
  status: PREFIX + "/status",
};
const BROKERS = [
  "wss://broker.hivemq.com:8884/mqtt",
  "ws://broker.hivemq.com:8000/mqtt",
];
let brokerIdx = 0;
let watchdog = null;

const $ = (id) => document.getElementById(id);
const scene = $("scene");

const LEVEL = [
  {
    name: "AMAN", s: "ok", risk: "NORMAL", badge: "KLASIFIKASI: AMAN / NORMAL",
    title: "Kondisi Ruangan Aman",
    desc: "Kualitas udara dan suhu berada dalam kondisi normal.",
  },
  {
    name: "ASAP", s: "warn", risk: "WASPADA", badge: "KLASIFIKASI: ASAP / WASPADA",
    title: "Asap atau Gas Terdeteksi",
    desc: "Kadar gas meningkat. Jendela dibuka dan peringatan menyala.",
  },
  {
    name: "API", s: "bad", risk: "BAHAYA", badge: "KLASIFIKASI: API / BAHAYA",
    title: "Kebakaran Terdeteksi",
    desc: "Suhu dan gas melewati batas. Alarm dan sprinkler aktif.",
  },
];

let client = null;
let dev = { level: 0, window: "closed", sprinkler: false, buzzer: false, mode: "-" };
let soundOn = true;
let audioCtx = null;
let osc = null;
let gainNode = null;
let lastStatusMs = 0;
let simSupported = false;
let simRunning = false;
let wantManual = false;
let lastData = null; // data sensor terakhir {temp, hum, ppm, raw}
let lastProb = null; // keyakinan ML 0..1
let sendTimer = null;

const winText = { open: "terbuka", opening: "membuka", closing: "menutup", closed: "tertutup" };
const setS = (el, s) => el && el.setAttribute("data-s", s);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const pad2 = (n) => String(n).padStart(2, "0");
const hms = (d = new Date()) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;

function log(html) {
  const d = document.createElement("div");
  d.innerHTML = `<i>[${new Date().toLocaleTimeString("id-ID")}]</i> ${html}`;
  $("log").prepend(d);
  while ($("log").children.length > 50) $("log").lastChild.remove();
}

function visualLevel() {
  return dev.level || 0;
}

function isOnline() {
  return Date.now() - lastStatusMs < 12000;
}

function soundMode() {
  if (!dev.buzzer) return "off";
  if (dev.mode === "manual" || dev.level === 2) return "steady";
  return "pulse";
}

/* ---------- Jam & status koneksi ---------- */
function tickClock() {
  const d = new Date();
  const tgl = d.toLocaleDateString("id-ID", { day: "2-digit", month: "short", year: "numeric" });
  $("clock").textContent = `${tgl} • ${hms(d)}`;
}
setInterval(tickClock, 1000);
tickClock();

function setDev(id, text, on, warn) {
  const e = $(id);
  if (!e) return;
  e.textContent = text;
  e.className = on ? (warn ? "warn" : "on") : "";
}

let wasOnline = false;
function updateConn() {
  const online = isOnline();
  if (!online && wasOnline) {
    log("ESP32 offline, animasi memakai simulasi lokal dashboard");
    localLvl = -1;
    localSync();
  }
  wasOnline = online;
  setDev("dEsp", online ? "online" : "offline", online);
  setDev("dWokwi", online ? "Terhubung" : "Menunggu", online);
  $("pillEsp").classList.toggle("on", online);
  $("pillEspText").textContent = "ESP32: " + (online ? "Online" : "Offline");
  $("pillWokwi").classList.toggle("on", online);
  $("pillWokwiText").textContent = "Wokwi: " + (online ? "Live" : "Idle");
}
setInterval(updateConn, 1000);
updateConn();

/* ---------- Nilai simulasi (pengganti slider) ---------- */
const RANGE = {
  temp: { min: 0, max: 100, step: 1 },
  hum: { min: 0, max: 100, step: 5 },
  raw: { min: 0, max: 4095, step: 100 },
};
const PRESETS = [
  { temp: 29, hum: 62, raw: 600 }, // aman
  { temp: 36, hum: 48, raw: 2000 }, // asap / gas
  { temp: 68, hum: 24, raw: 3000 }, // api
];
let sim = { ...PRESETS[0] };
let scenario = 0;
let sendDebounce = null;

const rawToPpm = (raw) => 400 + Math.floor((raw * 4600) / 4095);

function readSim() {
  return { temp: sim.temp, hum: sim.hum, raw: sim.raw };
}

function matchScenario() {
  return PRESETS.findIndex((p) => p.temp === sim.temp && p.hum === sim.hum && p.raw === sim.raw);
}

function meter(id, val, r, warnAt, badAt) {
  const el = $(id);
  el.style.width = ((val - r.min) / (r.max - r.min)) * 100 + "%";
  el.className = badAt !== undefined && val >= badAt ? "bad" : warnAt !== undefined && val >= warnAt ? "warn" : "";
}

function updateSimUI() {
  const s = readSim();
  $("vTemp").textContent = s.temp + " °C";
  $("vHum").textContent = s.hum + " %";
  $("vGas").textContent = s.raw;
  $("vPpm").textContent = "≈ " + rawToPpm(s.raw) + " ppm";
  meter("mTemp", s.temp, RANGE.temp, 45, 60);
  meter("mHum", s.hum, RANGE.hum);
  meter("mGas", s.raw, RANGE.raw, 1500, 3000);
  scenario = matchScenario();
  document.querySelectorAll(".scn-btn").forEach((b) => {
    b.setAttribute("aria-pressed", String(+b.dataset.scn === scenario));
  });
  localSync();
}

function sendSoon() {
  if (!sendTimer) return;
  clearTimeout(sendDebounce);
  sendDebounce = setTimeout(sendSensor, 500);
}

function nudge(key, dir) {
  const r = RANGE[key];
  sim[key] = clamp(+(sim[key] + dir * r.step).toFixed(1), r.min, r.max);
  updateSimUI();
  sendSoon();
}

function applyPreset(i) {
  sim = { ...PRESETS[i] };
  updateSimUI();
  sendSoon();
}

/* tombol + / - : klik, tahan untuk mengulang */
document.querySelectorAll(".step").forEach((b) => {
  let t = null, iv = null;
  const go = () => nudge(b.dataset.k, +b.dataset.d);
  const stop = () => { clearTimeout(t); clearInterval(iv); };
  b.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    go();
    t = setTimeout(() => { iv = setInterval(go, 90); }, 380);
  });
  ["pointerup", "pointerleave", "pointercancel", "blur"].forEach((ev) => b.addEventListener(ev, stop));
  b.addEventListener("click", (e) => { if (e.detail === 0) go(); }); // keyboard
});

document.querySelectorAll(".scn-btn").forEach((b) => {
  b.onclick = () => applyPreset(+b.dataset.scn);
});

/* klik objek di animasi dapur */
function hitAction(el, fn) {
  el.onclick = fn;
  el.onkeydown = (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fn(); }
  };
}
hitAction($("panHit"), () => applyPreset(1));
hitAction($("fireHit"), () => applyPreset(2));

/* ---------- Kirim ke broker ---------- */
function pub(topic, obj, opts) {
  if (!client || !client.connected) {
    log("Broker belum terhubung, pesan tidak terkirim");
    return false;
  }
  client.publish(topic, JSON.stringify(obj), opts || {});
  return true;
}

function sendSensor() {
  const s = readSim();
  return pub(T.sensor, {
    device_id: "game-dashboard",
    temperature: s.temp,
    humidity: s.hum,
    ppm: rawToPpm(s.raw),
    mq2_raw: s.raw,
  });
}

function startSending() {
  if (!sendSensor()) return false;
  clearInterval(sendTimer);
  sendTimer = setInterval(sendSensor, 4000);
  $("sendNote").textContent = "Mengirim tiap 4 detik dari dashboard, data Wokwi diabaikan bridge";
  $("btnSend").classList.add("sending");
  log("Dashboard mengirim data ke <b>/sensor</b>");
  return true;
}

function stopSending() {
  clearInterval(sendTimer);
  clearTimeout(sendDebounce);
  sendTimer = null;
  $("sendNote").textContent = "Berhenti. Data kembali dari Wokwi";
  $("btnSend").classList.remove("sending");
}

$("btnSend").onclick = startSending;
$("btnStop").onclick = stopSending;

/* ---------- Auto demo: Aman -> Asap -> Api ---------- */
let demoTimer = null;
let demoIdx = 0;

function stepDemo() {
  applyPreset(demoIdx % 3);
  demoIdx++;
}
function setDemoUI(on) {
  const b = $("btnDemo");
  b.setAttribute("aria-pressed", String(on));
  $("demoText").textContent = "Auto Demo: " + (on ? "Jalan" : "Jeda");
  b.querySelector("use").setAttribute("href", on ? "#i-play" : "#i-pause");
}
function startDemo() {
  demoIdx = 0;
  if (!sendTimer) startSending();
  stepDemo();
  demoTimer = setInterval(stepDemo, 15000); // ESP32 butuh 2 siklus yang sama
  setDemoUI(true);
}
function stopDemo() {
  clearInterval(demoTimer);
  demoTimer = null;
  setDemoUI(false);
}
$("btnDemo").onclick = () => (demoTimer ? stopDemo() : startDemo());

$("btnReset").onclick = () => {
  stopDemo();
  stopSending();
  applyPreset(0);
  log("Simulasi direset ke kondisi aman");
};

/* ---------- Mode lokal ----------
   Kalau ESP32 belum online (misalnya Wokwi masih mencari WiFi), animasi
   dapur digerakkan langsung dari nilai simulasi dengan aturan yang sama:
   suhu >= 60 atau gas >= 3500 -> api, gas tinggi -> asap. */
let localLvl = -1;
let localTimers = [];

function localLevel() {
  const s = readSim();
  if (s.temp >= 60 || s.raw >= 3500) return 2;
  if (s.raw >= 1500 || s.temp >= 45) return 1;
  return 0;
}

function localSync() {
  if (isOnline()) return;
  const s = readSim();
  onSensor({
    device_id: "dashboard-lokal",
    temperature: s.temp,
    humidity: s.hum,
    ppm: rawToPpm(s.raw),
    mq2_raw: s.raw,
  });
  const lv = localLevel();
  if (lv === localLvl) return;
  localLvl = lv;
  localTimers.forEach(clearTimeout);
  localTimers = [];
  const later = (ms, fn) => localTimers.push(setTimeout(() => { if (!isOnline()) { fn(); render(); } }, ms));

  dev.level = lv;
  dev.mode = "lokal";
  dev.buzzer = lv > 0;
  lastProb = null;
  $("probVal").textContent = "-- %";

  if (lv > 0) {
    if (dev.window !== "open") { dev.window = "opening"; later(2500, () => (dev.window = "open")); }
  } else if (dev.window === "open" || dev.window === "opening") {
    dev.window = "closing";
    later(2500, () => (dev.window = "closed"));
  } else dev.window = "closed";

  if (lv === 2) later(2000, () => (dev.sprinkler = true));
  else dev.sprinkler = false;

  $("dSrc").textContent = "simulasi lokal";
  $("srcNote").textContent = "lokal";
  render();
}

/* ---------- Render status perangkat ---------- */
let recovered = false;
let prevLevel = 0;
const tlOn = {};

function tl(key, active) {
  const li = $("tl-" + key);
  if (active && !tlOn[key]) li.querySelector("time").textContent = hms();
  tlOn[key] = active;
  li.classList.toggle("active", active);
}

function render() {
  const lv = visualLevel();
  const info = LEVEL[lv];

  setS($("level"), info.s);
  $("levelText").textContent = info.name;
  $("levelTitle").textContent = info.title;
  $("levelDesc").textContent = info.desc;
  setS($("liveDot"), info.s);
  setS($("stateChip"), info.s);
  $("stateChip").textContent = `STATE ${lv + 1}: ${info.name}`;

  const winOpen = dev.window === "open" || dev.window === "opening";
  scene.classList.toggle("win-open", winOpen);
  $("winLabel").textContent = "Jendela: " + (winText[dev.window] ? winText[dev.window].replace("tertutup", "tutup") : "tutup");

  $("fire").classList.toggle("show", lv === 2);
  $("fire").classList.toggle("wet", dev.sprinkler);
  $("water").classList.toggle("show", dev.sprinkler);
  $("sprLabel").textContent = "Sprinkler: " + (dev.sprinkler ? "on" : "off");
  $("buzzLabel").textContent = "Buzzer: " + (dev.buzzer ? "on" : "off");
  scene.classList.toggle("alert", lv > 0 || dev.buzzer);

  $("haze").setAttribute("fill", lv === 1 ? "#84cc16" : "#4b4b5c");
  const base = lv === 2 ? 0.5 : lv === 1 ? 0.2 : 0;
  $("haze").setAttribute("opacity", winOpen ? base * 0.35 : base);

  $("dMode").textContent = dev.mode;

  /* output perangkat keras */
  const led = $("hwLed").parentElement;
  const ledName = ["Hijau", "Kuning", "Merah"][lv];
  $("hwLed").textContent = lv === 0 ? ledName : ledName + " berkedip";
  setS($("hwLedDot"), info.s);
  led.classList.toggle("on", true);
  setS(led, info.s);
  led.classList.toggle("blink", lv > 0);

  const buzz = $("hwBuzz").parentElement;
  const steady = dev.mode === "manual" || lv === 2;
  $("hwBuzz").textContent = !dev.buzzer ? "Diam" : steady ? "Menerus" : "Putus-putus";
  buzz.classList.toggle("on", dev.buzzer);
  setS(buzz, "bad");
  $("hwBuzzIc").querySelector("use").setAttribute("href", dev.buzzer ? "#i-volume" : "#i-bell-off");

  const spr = $("hwSpr").parentElement;
  $("hwSpr").textContent = dev.sprinkler ? "Sprinkler menyala" : "Sprinkler mati";
  spr.classList.toggle("on", dev.sprinkler);
  setS(spr, "ok");

  const win = $("hwWin").parentElement;
  $("hwWin").textContent = "Jendela " + (winText[dev.window] || "tertutup").replace("tertutup", "tutup");
  win.classList.toggle("on", winOpen);
  setS(win, "warn");

  /* timeline */
  if (lv > 0) recovered = false;
  else if (prevLevel > 0) recovered = true;
  prevLevel = lv;
  tl("normal", lv === 0 && !recovered);
  tl("smoke", lv === 1);
  tl("window", winOpen);
  tl("fire", lv === 2);
  tl("spr", dev.sprinkler);
  tl("back", lv === 0 && recovered);

  updateAI();
}

/* ---------- Analisis AI ---------- */
function updateAI() {
  const lv = visualLevel();
  const info = LEVEL[lv];
  const d = lastData;

  let pct = null;
  if (lastProb !== null) pct = Math.round((lv === 0 ? 1 - lastProb : lastProb) * 100);
  else if (d) {
    const raw = d.raw !== undefined ? d.raw : ((d.ppm - 400) * 4095) / 4600;
    pct = Math.round(100 * Math.max(clamp((d.temp - 30) / 30, 0, 1), clamp(raw / 3500, 0, 1)));
  }
  pct = pct === null ? null : clamp(pct, 0, 100);

  const pctText = pct === null ? "--" : pct + "%";
  const conf = lastProb === null ? "--" : Math.round(lastProb * 100) + "%";

  $("riskPct").textContent = pctText;
  setS($("riskPct"), info.s);
  setS($("riskBar"), info.s);
  $("riskBar").style.width = (pct || 0) + "%";
  $("aiBadge").textContent = info.badge;
  setS($("aiBadge"), info.s);

  $("riskLabel").textContent = info.risk;
  setS($("riskLabel"), info.s);
  setS($("riskDot"), info.s);
  $("riskNote").textContent = `Risiko ${pctText} • Conf ${conf}`;

  const ctx = d
    ? `suhu (${d.temp.toFixed(1)} °C), kelembaban (${Math.round(d.hum)}%), dan kadar gas MQ-2 (${Math.round(d.ppm)} ppm)`
    : "data sensor";
  let text;
  if (!d && lastStatusMs === 0) {
    text = "Menunggu data sensor dari ESP32 atau dashboard.";
  } else if (lv === 0) {
    text = `AI mendeteksi ${ctx} berada dalam batas normal. Tidak ada indikasi potensi kebakaran.`;
  } else if (lv === 1) {
    text = `AI mendeteksi ${ctx} menyimpang dari kondisi normal, indikasi kebocoran gas atau asap. Rekomendasi: jendela dibuka untuk ventilasi, periksa sumber gas.`;
  } else {
    text = `AI mendeteksi ${ctx} membentuk pola kebakaran. Rekomendasi: alarm dan sprinkler diaktifkan, segera evakuasi ruangan.`;
  }
  $("aiText").textContent = text;
}

function pulse(i) {
  const el = $("pipe" + i);
  if (!el) return;
  el.classList.remove("pulse");
  void el.offsetWidth;
  el.classList.add("pulse");
}
const pulseSeq = (list) => list.forEach((i, k) => setTimeout(() => pulse(i), k * 180));

/* ---------- Asap & gas di animasi ---------- */
function spawnGas() {
  const lv = visualLevel();
  if (lv === 0) return;
  const open = dev.window === "open" || dev.window === "opening";
  const layer = $("smokeLayer");
  const c = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  const x = lv === 2 ? 340 + Math.random() * 130 : 598 + Math.random() * 34;
  const y = lv === 2 ? 290 : 232;
  const r = 12 + Math.random() * 12;
  c.setAttribute("cx", x);
  c.setAttribute("cy", y);
  c.setAttribute("r", r);
  c.setAttribute("fill", lv === 2 ? "#3d3d4d" : "#bef264");
  layer.appendChild(c);
  const dx = open ? -(x - 150) * (0.6 + Math.random() * 0.4) : (Math.random() - 0.5) * 220;
  const dy = open ? -(y - 160) : -(y - 40);
  const anim = c.animate(
    [
      { transform: "translate(0,0) scale(.6)", opacity: lv === 2 ? 0.75 : 0.6 },
      { transform: `translate(${dx}px,${dy}px) scale(${2.4 + Math.random()})`, opacity: 0 },
    ],
    { duration: open ? 3600 : 4600, easing: "ease-out" },
  );
  anim.onfinish = () => c.remove();
}
setInterval(spawnGas, 260);

/* ---------- Suara alarm ---------- */
function ensureAudio() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (!osc) {
    osc = audioCtx.createOscillator();
    gainNode = audioCtx.createGain();
    osc.type = "square";
    gainNode.gain.value = 0;
    osc.connect(gainNode);
    gainNode.connect(audioCtx.destination);
    osc.start();
  }
  if (audioCtx.state === "suspended") audioCtx.resume();
}

function soundTick() {
  if (!osc) return;
  let g = 0, f = 1000;
  if (soundOn) {
    const m = soundMode();
    if (m === "steady") { g = 0.04; f = 1000; }
    else if (m === "pulse") { f = 600; g = Date.now() % 1000 < 150 ? 0.04 : 0; }
  }
  osc.frequency.value = f;
  gainNode.gain.setTargetAtTime(g, audioCtx.currentTime, 0.01);
}
setInterval(soundTick, 50);

function updateSoundButton() {
  const b = $("btnSound");
  b.classList.toggle("sound-on", soundOn);
  b.setAttribute("aria-pressed", String(soundOn));
  b.title = "Suara alarm: " + (soundOn ? "hidup" : "mati");
}
$("btnSound").onclick = () => {
  soundOn = !soundOn;
  updateSoundButton();
  if (soundOn) ensureAudio();
};
updateSoundButton();
try { ensureAudio(); } catch (e) {}
["pointerdown", "keydown", "touchstart"].forEach((evt) => {
  document.addEventListener(evt, function unlock() {
    if (soundOn) {
      try { ensureAudio(); } catch (e) {}
    }
    if (audioCtx && audioCtx.state === "running") {
      ["pointerdown", "keydown", "touchstart"].forEach((e2) => document.removeEventListener(e2, unlock));
    }
  });
});

/* ---------- Pesan MQTT masuk ---------- */
function badge(id, text, s) {
  const el = $(id);
  el.textContent = text;
  setS(el, s);
}

function onSensor(d) {
  const temp = Number(d.temperature), hum = Number(d.humidity), ppm = Number(d.ppm);
  const raw = d.mq2_raw !== undefined ? Number(d.mq2_raw) : undefined;

  if (!Number.isNaN(temp)) {
    $("tempVal").textContent = temp.toFixed(1) + " °C";
    if (temp >= 60) badge("tempNote", "Kritis", "bad");
    else if (temp > 45) badge("tempNote", "Tinggi", "warn");
    else badge("tempNote", "Normal", "ok");
  }
  if (!Number.isNaN(hum)) {
    $("humVal").textContent = hum.toFixed(0) + " %";
    if (hum < 30) badge("humNote", "Kering", "warn");
    else if (hum > 70) badge("humNote", "Lembap", "warn");
    else badge("humNote", "Ideal", "ok");
  }
  if (!Number.isNaN(ppm)) $("ppmVal").textContent = Math.round(ppm) + " ppm";
  if (raw !== undefined && !Number.isNaN(raw)) {
    $("rawNote").textContent = "Raw ADC: " + raw;
    if (raw >= 3000) badge("gasNote", "Bahaya", "bad");
    else if (raw >= 1500) badge("gasNote", "Waspada", "warn");
    else badge("gasNote", "Bersih", "ok");
  }
  if (d.device_id) $("devNote").textContent = "ID Node: " + d.device_id;

  if (!Number.isNaN(temp) && !Number.isNaN(hum) && !Number.isNaN(ppm)) {
    lastData = { temp, hum, ppm, raw: raw !== undefined && !Number.isNaN(raw) ? raw : undefined };
    updateAI();
  }
  pulseSeq([0, 1, 2]);
}

function setProb(p) {
  lastProb = clamp(Number(p), 0, 1);
  $("probVal").textContent = (lastProb * 100).toFixed(1) + " %";
}

function onAlarm(d) {
  if (d.source === "game-dashboard") return;
  if (d.probability !== undefined && d.probability !== null) setProb(d.probability);
  if (d.source) $("srcNote").textContent = d.source;
  updateAI();
  pulseSeq([3, 4]);
}

function onStatus(d) {
  lastStatusMs = Date.now();
  localTimers.forEach(clearTimeout);
  localTimers = [];
  localLvl = -1;
  simSupported = d.sim !== undefined;
  simRunning = !!d.sim;
  dev.level = Number(d.level) || 0;
  dev.window = d.window || "closed";
  dev.sprinkler = !!d.sprinkler;
  dev.buzzer = !!d.buzzer;
  dev.mode = d.mode || "-";
  if (wantManual && dev.mode === "auto") {
    wantManual = false;
    log("ESP32 kembali ke mode auto karena suhu atau gas melewati batas keras (fail-safe)");
  }
  $("dSrc").textContent =
    d.source === "ml" ? "model ML" : d.source === "game" ? "simulasi dashboard" : "logika lokal ESP32";
  $("srcNote").textContent = d.source || "-";
  setDev("dSim", simSupported ? (simRunning ? "berjalan" : "berhenti") : "belum aktif", simSupported && simRunning);
  if (d.ml_prob !== undefined) setProb(d.ml_prob);
  render();
  updateConn();
  pulse(5);
}

/* ---------- Koneksi broker ---------- */
function setConn(text, cls) {
  $("dot").className = "dot" + (cls ? " " + cls : "");
  $("connText").textContent = "Broker: " + text;
}

function connect() {
  if (typeof mqtt === "undefined") {
    setConn("library gagal dimuat", "off");
    log("Library mqtt.js gagal dimuat dari unpkg. Cek koneksi internet atau CSP hosting");
    return;
  }
  if (client) {
    try { client.end(true); } catch (e) {}
  }
  const url = BROKERS[brokerIdx % BROKERS.length];
  log("Menghubungkan ke " + url);
  setConn("menghubungkan...");
  clearTimeout(watchdog);
  watchdog = setTimeout(() => {
    if (client && client.connected) return;
    log("Timeout 7 detik, mencoba alamat broker lain");
    brokerIdx++;
    connect();
  }, 7000);
  client = mqtt.connect(url, {
    clientId: "fireguard-game-" + Math.random().toString(16).slice(2, 8),
    clean: true,
    reconnectPeriod: 3000,
  });

  client.on("connect", () => {
    clearTimeout(watchdog);
    setConn("HiveMQ terhubung", "on");
    client.subscribe([T.sensor, T.alarm, T.status]);
    log("Subscribe ke <b>" + PREFIX + "/*</b>");
  });
  client.on("reconnect", () => setConn("menghubungkan ulang..."));
  client.on("offline", () => setConn("terputus", "off"));
  client.on("error", (e) => log("Error MQTT: " + (e && e.message ? e.message : e)));
  client.on("close", () => log("Koneksi ke broker tertutup"));

  client.on("message", (topic, msg) => {
    const raw = msg.toString();
    if (!raw.trim()) return;
    let d;
    try { d = JSON.parse(raw); } catch (e) { log("Pesan bukan JSON: " + raw); return; }
    if (topic === T.sensor) {
      onSensor(d);
      if (d.device_id !== "game-dashboard") log(`<b>sensor</b> ${raw}`);
    } else if (topic === T.alarm) {
      onAlarm(d);
      if (d.source !== "game-dashboard") log(`<b>alarm</b> ${raw}`);
    } else if (topic === T.status) {
      onStatus(d);
      log(`<b>status</b> ${raw}`);
    }
  });
}

/* ---------- Tema & SDGs ---------- */
const THEMES = {
  disaster: {
    label: "Smart Disaster Mitigation",
    scope: "Deteksi dini dan peringatan potensi bencana, dalam proyek ini kebakaran dapur dan rumah.",
    sdgs: [
      { no: 11, name: "Kota dan Permukiman Berkelanjutan", color: "#fd9d24",
        target: "11.5 Mengurangi korban jiwa dan kerugian ekonomi akibat bencana." },
      { no: 13, name: "Penanganan Perubahan Iklim", color: "#3f7e44",
        target: "13.1 Memperkuat ketahanan dan kapasitas adaptasi terhadap bahaya dan bencana." },
    ],
  },
  env: {
    label: "Smart Environment",
    scope: "Pemanfaatan teknologi AIoT untuk memantau kualitas udara dan mendeteksi dini potensi kebakaran di lingkungan dalam ruangan.",
    sdgs: [
      { no: 3, name: "Kehidupan Sehat dan Sejahtera", color: "#4c9f38",
        target: "3.9 Mengurangi dampak kesehatan dari polusi udara dan zat berbahaya." },
      { no: 11, name: "Kota dan Permukiman Berkelanjutan", color: "#fd9d24",
        target: "11.6 Mengurangi dampak lingkungan perkotaan, termasuk kualitas udara." },
      { no: 13, name: "Penanganan Perubahan Iklim", color: "#3f7e44",
        target: "13.1 Memperkuat ketahanan terhadap bahaya terkait iklim." },
    ],
  },
};
let theme = "env";

function renderTheme() {
  const t = THEMES[theme];
  $("themeScope").textContent = t.scope;
  $("footTheme").textContent = t.label;
  $("sdgGrid").innerHTML = t.sdgs
    .map(
      (g) => `<article class="card sdg">
        <div class="sdg-top"><div class="sdg-no" style="background:${g.color}">${pad2(g.no)}</div><span>SDG ${g.no}</span></div>
        <h3>${g.name}</h3><p>${g.target}</p></article>`,
    )
    .join("");
  document.querySelectorAll(".seg button").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.theme === theme));
  });
}
document.querySelectorAll(".seg button").forEach((b) => {
  b.onclick = () => { theme = b.dataset.theme; renderTheme(); };
});

/* ---------- Navigasi sidebar (sorot bagian yang terlihat) ---------- */
const sections = ["overview", "live", "sensor", "ai", "sdg", "about"];
const crumbs = { overview: "Overview", live: "Live Monitoring", sensor: "Sensor Control", ai: "AI Analysis", sdg: "SDGs & Project", about: "About Project" };
function setActiveNav(id) {
  document.querySelectorAll(".nav a").forEach((a) => a.classList.toggle("active", a.getAttribute("href") === "#" + id));
  $("crumb").textContent = crumbs[id];
}
let navLock = 0;
const topOf = (id) => $(id).getBoundingClientRect().top + window.scrollY;
function spy() {
  if (Date.now() < navLock) return;
  const y = window.scrollY + 140;
  let cur = "overview";
  sections.forEach((id) => {
    // di layar lebar kartu Sensor sebaris dengan Live; sorot lewat klik menu saja
    if (id === "sensor" && Math.abs(topOf("sensor") - topOf("live")) < 60) return;
    if (topOf(id) <= y) cur = id;
  });
  if (window.innerHeight + window.scrollY >= document.body.scrollHeight - 4) cur = "about";
  setActiveNav(cur);
}
document.querySelectorAll(".nav a").forEach((a) => {
  a.addEventListener("click", () => {
    navLock = Date.now() + 900;
    setActiveNav(a.getAttribute("href").slice(1));
  });
});
window.addEventListener("scroll", spy, { passive: true });

/* ---------- Mulai ---------- */
updateSimUI();
renderTheme();
render();
spy();
connect();
