const PREFIX = "fireguard-uas-unesa-24c";
const T = { sensor: PREFIX + "/sensor", alarm: PREFIX + "/alarm", cmd: PREFIX + "/cmd", status: PREFIX + "/status" };
const BROKERS = ["wss://broker.hivemq.com:8884/mqtt", "ws://broker.hivemq.com:8000/mqtt"];
let brokerIdx = 0;
let watchdog = null;

const SIM = [
  { temp: 29, hum: 62, raw: 600, prob: 0.04 },
  { temp: 36, hum: 48, raw: 2000, prob: 0.62 },
  { temp: 68, hum: 24, raw: 3000, prob: 0.96 }
];

const $ = id => document.getElementById(id);
const scene = $("scene");
const levelNames = ["AMAN", "GAS", "API"];

let client = null;
let spawn = 0;
let engaged = false;
let dev = { level: 0, window: "closed", sprinkler: false, buzzer: false, mode: "-" };
let heartbeat = null;
let soundOn = true; // suara alarm menyala secara default
let audioCtx = null;

function log(html) {
  const d = document.createElement("div");
  d.innerHTML = `<i>[${new Date().toLocaleTimeString("id-ID")}]</i> ${html}`;
  $("log").prepend(d);
  while ($("log").children.length > 50) $("log").lastChild.remove();
}

function visualLevel() {
  return Math.max(spawn, dev.level || 0);
}

function render() {
  const lv = visualLevel();
  const el = $("level");
  el.className = "level l" + lv;
  el.textContent = levelNames[lv];

  const winOpen = dev.window === "open" || dev.window === "opening";
  scene.classList.toggle("win-open", winOpen);
  $("winLabel").textContent = "Jendela: " + ({ open: "terbuka", opening: "membuka", closing: "menutup", closed: "tutup" }[dev.window] || "tutup");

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
  $("dWin").textContent = ({ open: "terbuka", opening: "membuka", closing: "menutup", closed: "tertutup" }[dev.window]) || "-";
  setDev("dSpr", dev.sprinkler ? "menyala" : "mati", dev.sprinkler);
  setDev("dBuz", dev.buzzer ? "berbunyi" : "mati", dev.buzzer, true);
}

function setDev(id, text, on, warn) {
  const e = $(id);
  e.textContent = text;
  e.className = on ? (warn ? "warn" : "on") : "";
}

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
      { transform: `translate(${dx}px,${dy}px) scale(${2.4 + Math.random()})`, opacity: 0 }
    ],
    { duration: open ? 3600 : 4600, easing: "ease-out" }
  );
  anim.onfinish = () => c.remove();
}
setInterval(spawnGas, 260);

function pub(topic, obj, opts) {
  if (!client || !client.connected) {
    log("Broker belum terhubung, pesan tidak terkirim");
    return false;
  }
  client.publish(topic, JSON.stringify(obj), opts || {});
  return true;
}

function sendAlarm() {
  const s = SIM[spawn];
  pub(T.alarm, {
    fire_alarm: spawn === 2 ? 1 : 0,
    level: spawn,
    probability: s.prob,
    label: levelNames[spawn].toLowerCase(),
    source: "game-dashboard"
  });
}

function sendSim() {
  const sims = [
    { reset: 1, sim: { temp: 29, hum: 62, gas: 600 } },
    { sim: { temp: 36, hum: 48, gas: 2000 } },
    { sim: { temp: 68, hum: 24, gas: 3000 } }
  ];
  pub(T.cmd, sims[spawn]);
}

function startHeartbeat() {
  if (heartbeat) return;
  heartbeat = setInterval(() => {
    if (!engaged || simSupported) return;
    sendAlarm();
  }, 2500);
}

let lastTemp = "-";
let lastRaw = "-";
let lastSrc = "-";

function clearRetained() {
  if (!client || !client.connected) return;
  [T.alarm, T.cmd, T.status].forEach(t => client.publish(t, "", { retain: true }));
}

function checkAck(level) {
  setTimeout(() => {
    if (spawn !== level) return;
    if (Date.now() - lastStatusMs >= 12000) log("ESP32 belum mengirim status. Pastikan simulasi Wokwi sudah di-play");
    else if (!simSupported) log("ESP32 belum mendukung mode simulasi. Upload kode ESP32 terbaru ke Wokwi");
    else if (dev.level !== level) log(`ESP32 masih level ${levelNames[dev.level]} (sumber: ${lastSrc}, suhu ${lastTemp}, gas ${lastRaw}). Cek nilai sensor di Wokwi`);
    else log(level === 0 ? "Dapur bersih: ESP32 memakai nilai aman simulasi" : "ESP32 menerapkan simulasi: " + levelNames[level]);
  }, 6000);
}

setInterval(() => {
  const online = Date.now() - lastStatusMs < 12000;
  setDev("dEsp", online ? "online" : "offline", online);
  setDev("dSim", simRunning ? "aktif" : simSupported ? "tidak aktif" : "belum aktif", simRunning);
}, 1000);

function setSpawn(level) {
  spawn = level;
  engaged = true;
  if (level === 0) { dev.level = 0; wantManual = false; clearRetained(); }
  sendSim();
  checkAck(level);
  if (!simSupported) sendAlarm();
  startHeartbeat();
  log(`Dapur diubah ke level <b>${levelNames[level]}</b>, nilai sensor simulasi dikirim ke ESP32`);
  if (level === 0) {
    setTimeout(() => { engaged = false; }, 8000);
  }
  render();
}

function toggleSpawn(level) {
  setSpawn(spawn === level ? 0 : level);
}

$("btnSmoke").onclick = () => setSpawn(1);
$("btnFire").onclick = () => setSpawn(2);
$("btnClear").onclick = () => setSpawn(0);
$("panHit").onclick = () => toggleSpawn(1);
$("fireHit").onclick = () => toggleSpawn(2);

let wantManual = false;

let osc = null;
let gainNode = null;
let lastStatusMs = 0;
let simSupported = false;
let simRunning = false;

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

function soundMode() {
  if (Date.now() - lastStatusMs < 12000) {
    if (!dev.buzzer) return "off";
    if (dev.mode === "manual" || dev.level === 2) return "steady";
    return "pulse";
  }
  return spawn === 2 ? "steady" : spawn === 1 ? "pulse" : "off";
}

function soundTick() {
  if (!osc) return;
  let g = 0, f = 1000;
  if (soundOn) {
    const m = soundMode();
    if (m === "steady") { g = 0.04; f = 1000; }
    else if (m === "pulse") { f = 600; g = (Date.now() % 1000) < 150 ? 0.04 : 0; }
  }
  osc.frequency.value = f;
  gainNode.gain.setTargetAtTime(g, audioCtx.currentTime, 0.01);
}
setInterval(soundTick, 50);

function updateSoundButton() {
  $("btnSound").textContent = "Suara alarm: " + (soundOn ? "hidup" : "mati");
  $("btnSound").classList.toggle("active", soundOn);
}

$("btnSound").onclick = () => {
  soundOn = !soundOn;
  updateSoundButton();
  if (soundOn) ensureAudio();
};

// Status awal: suara menyala. Browser memblokir audio sebelum ada interaksi
// pengguna, jadi audio diaktifkan pada interaksi pertama (klik/sentuh/tombol).
updateSoundButton();
try { ensureAudio(); } catch (e) { }
["pointerdown", "keydown", "touchstart"].forEach(evt => {
  document.addEventListener(evt, function unlock() {
    if (soundOn) { try { ensureAudio(); } catch (e) { } }
    if (audioCtx && audioCtx.state === "running") {
      ["pointerdown", "keydown", "touchstart"].forEach(e2 => document.removeEventListener(e2, unlock));
    }
  });
});

function onSensor(d) {
  const temp = Number(d.temperature), hum = Number(d.humidity), ppm = Number(d.ppm);
  if (!Number.isNaN(temp)) {
    $("tempVal").textContent = temp.toFixed(1) + " °C";
    $("tempNote").textContent = temp >= 60 ? "Batas keras terlewati" : temp > 45 ? "Suhu tinggi" : "Suhu normal";
  }
  if (!Number.isNaN(hum)) $("humVal").textContent = hum.toFixed(1) + " %";
  if (!Number.isNaN(ppm)) $("ppmVal").textContent = Math.round(ppm) + " ppm";
  if (d.mq2_raw !== undefined) $("rawNote").textContent = "ADC: " + d.mq2_raw;
  if (d.device_id === "wokwi-esp32") { lastTemp = temp.toFixed(1) + " °C"; lastRaw = d.mq2_raw; }
  if (d.device_id) $("devNote").textContent = "Device: " + d.device_id;
}

function onAlarm(d) {
  // Abaikan pesan buatan dashboard sendiri (probabilitas tetap 4/62/96%),
  // supaya kotak Keyakinan ML hanya berisi hasil model sungguhan.
  if (d.source === "game-dashboard") return;
  if (d.probability !== undefined && d.probability !== null) {
    $("probVal").textContent = (Number(d.probability) * 100).toFixed(1) + " %";
  }
  if (d.source) $("srcNote").textContent = "Sumber: " + d.source;
}

function onStatus(d) {
  lastStatusMs = Date.now();
  lastSrc = d.source || "-";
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
  $("sourceHint").textContent = "Sumber keputusan: " + (d.source === "ml" ? "model ML" : d.source === "game" ? "simulasi dashboard" : "logika lokal ESP32");
  if (d.ml_prob !== undefined) $("probVal").textContent = (Number(d.ml_prob) * 100).toFixed(1) + " %";
  render();
}

function connect() {
  if (typeof mqtt === "undefined") {
    $("dot").className = "dot off";
    $("connText").textContent = "Library MQTT gagal dimuat";
    log("Library mqtt.js gagal dimuat dari unpkg. Cek koneksi internet atau CSP hosting");
    return;
  }
  if (client) { try { client.end(true); } catch (e) { } }
  const url = BROKERS[brokerIdx % BROKERS.length];
  log("Menghubungkan ke " + url);
  $("connText").textContent = "Menghubungkan...";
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
    reconnectPeriod: 3000
  });

  client.on("connect", () => {
    clearTimeout(watchdog);
    $("dot").className = "dot on";
    $("connText").textContent = "Terhubung ke HiveMQ";
    client.subscribe([T.sensor, T.alarm, T.status]);
    log("Subscribe ke <b>" + PREFIX + "/*</b>");
  });
  client.on("reconnect", () => { $("dot").className = "dot"; $("connText").textContent = "Menghubungkan ulang..."; });
  client.on("offline", () => { $("dot").className = "dot off"; $("connText").textContent = "Terputus dari broker"; });
  client.on("error", e => log("Error MQTT: " + (e && e.message ? e.message : e)));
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

const THEMES = {
  disaster: {
    scope: "Deteksi dini dan peringatan potensi bencana, dalam proyek ini kebakaran dapur dan rumah.",
    sdgs: [
      { no: 11, name: "Kota dan Permukiman Berkelanjutan", color: "#fd9d24", target: "11.5 Mengurangi korban jiwa dan kerugian ekonomi akibat bencana." },
      { no: 13, name: "Penanganan Perubahan Iklim", color: "#3f7e44", target: "13.1 Memperkuat ketahanan dan kapasitas adaptasi terhadap bahaya dan bencana." }
    ]
  },
  env: {
    scope: "Pemantauan kondisi lingkungan, dalam proyek ini suhu dan kualitas udara dalam ruangan.",
    sdgs: [
      { no: 3, name: "Kehidupan Sehat dan Sejahtera", color: "#4c9f38", target: "3.9 Mengurangi dampak kesehatan dari polusi udara dan zat berbahaya." },
      { no: 11, name: "Kota dan Permukiman Berkelanjutan", color: "#fd9d24", target: "11.6 Mengurangi dampak lingkungan perkotaan, termasuk kualitas udara." },
      { no: 13, name: "Penanganan Perubahan Iklim", color: "#3f7e44", target: "13.1 Memperkuat ketahanan terhadap bahaya terkait iklim." }
    ]
  }
};

function renderTheme() {
  const t = THEMES[$("themeSel").value];
  $("themeInfo").innerHTML = `<p>${t.scope}</p><div class="chips">` +
    t.sdgs.map(g => `<div class="chip"><b style="background:${g.color}">SDG ${g.no}</b><span><b style="all:unset;font-weight:600">${g.name}</b><br>${g.target}</span></div>`).join("") + "</div>";
}
$("themeSel").onchange = renderTheme;
renderTheme();

render();
connect();