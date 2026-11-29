// VIDEOSQUEEZE — local video compressor / converter (MP4 · GIF)
// FFmpeg compiled to WebAssembly runs entirely in the browser. No upload.

// Vendored locally (in ./vendor) so the library's internal worker is same-origin —
// cross-origin workers are blocked under the COOP/COEP isolation we need for the
// fast multithreaded core. See README.
import { FFmpeg } from "./vendor/ffmpeg/index.js";
import { fetchFile, toBlobURL } from "./vendor/util/index.js";

// ─────────────────────────── state ───────────────────────────
const S = {
  ffmpeg: null,
  ready: false,
  file: null,
  meta: null,          // { width, height, duration }  — from <video> or ffmpeg probe
  format: "mp4",       // mp4 | gif
  mode: "quality",     // quality | target   (mp4 only)
  audio: "keep",       // keep | mute        (mp4 only)
  lastOutURL: null,
  // Cut editor model: only the KEPT segments live in `segs`; cutting a segment
  // removes it from the bar entirely and pushes a snapshot for Undo.
  trimDur: null,       // source duration backing the timeline (seconds)
  segs: [],            // [{ start, end, speed, mute }] — kept source ranges, in order
  selSeg: 0,           // index of the selected segment
  playT: 0,            // playhead position (source seconds)
  undoStack: [],       // snapshots of segs before each cut
  thumbCache: new Map(), // segment thumbnail data URLs, keyed by source range
  sheet: null,         // contact-sheet canvas built from the source thumbnails
  globalSpeed: 1,      // continuous multiplier applied to every clip
  previewAudio: false, // the user turned the source monitor's sound on
  _lastMuteAt: 0,      // ignores volumechange events we caused ourselves
  loadToken: 0,        // guards async thumbnail builds against stale files
  srcURL: null,        // object URL holding the source preview
};

// ─────────────────────────── dom ─────────────────────────────
const $ = (id) => document.getElementById(id);
const drop = $("drop"), fileInput = $("fileInput");
const sourceCard = $("sourceCard"), srcVideo = $("srcVideo");
const srcRes = $("srcRes"), srcDur = $("srcDur"), srcSize = $("srcSize"), srcName = $("srcName");
const engine = $("engine"), engineText = $("engineText");
const convertBtn = $("convertBtn"), goSub = $("goSub");
const progress = $("progress"), pfill = $("pfill"), pPct = $("pPct"), pLabel = $("pLabel");
const logEl = $("log"), logToggle = $("logToggle");
const resultPanel = $("resultPanel"), resultFrame = $("resultFrame");
const outSize = $("outSize"), outDelta = $("outDelta"), downloadBtn = $("downloadBtn"), reuseBtn = $("reuseBtn");
const scaleSel = $("scaleSel"), scaleCustom = $("scaleCustom"), fpsSel = $("fpsSel");
const globalSpeed = $("globalSpeed"), globalSpeedNum = $("globalSpeedNum"), globalSpeedVal = $("globalSpeedVal");
const speedHint = $("speedHint");
const clipSpeed = $("clipSpeed"), clipSpeedNum = $("clipSpeedNum");
const clipMuteBtn = $("clipMuteBtn"), clipMuteLbl = $("clipMuteLbl"), ciOut = $("ciOut"), ciEffective = $("ciEffective");
const crf = $("crf"), crfVal = $("crfVal"), preset = $("preset");
const targetMB = $("targetMB"), targetBitrate = $("targetBitrate");
const modeField = $("modeField"), qualityBox = $("qualityBox"), targetBox = $("targetBox"), audioField = $("audioField");
const toast = $("toast");
const trimEmpty = $("trimEmpty"), trimWrap = $("trimWrap");
const segLayer = $("segLayer"), playhead = $("playhead"), trimTools = $("trimTools");
const splitBtn = $("splitBtn"), cutBtn = $("cutBtn"), undoBtn = $("undoBtn"), tlTotal = $("tlTotal");
const previewBar = $("previewBar"), previewBtn = $("previewBtn"), previewClock = $("previewClock");
const clipInspector = $("clipInspector"), trimStartLbl = $("trimStartLbl"), trimEndLbl = $("trimEndLbl"), trimSelLbl = $("trimSelLbl");

// ─────────────────────── helpers ─────────────────────────────
const fmtBytes = (b) => {
  if (b == null) return "—";
  if (b < 1024) return b + " B";
  const u = ["KB", "MB", "GB"]; let i = -1, n = b;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return n.toFixed(n < 10 ? 2 : 1) + " " + u[i];
};
const fmtDur = (s) => {
  if (!isFinite(s)) return "—";
  const m = Math.floor(s / 60), sec = Math.floor(s % 60);
  return `${m}:${String(sec).padStart(2, "0")}`;
};
const parseTime = (str) => {
  if (!str) return null;
  str = str.trim();
  if (!str) return null;
  if (str.includes(":")) {
    const p = str.split(":").map(Number);
    if (p.some(isNaN)) return null;
    return p.reduce((a, v) => a * 60 + v, 0);
  }
  const n = Number(str);
  return isNaN(n) ? null : n;
};
const evenDown = (n) => Math.max(2, Math.floor(n / 2) * 2);
const finiteDur = () => (S.meta && isFinite(S.meta.duration) && S.meta.duration > 0) ? S.meta.duration : null;
const showToast = (msg, ms = 3800) => {
  toast.textContent = msg; toast.classList.add("show");
  clearTimeout(showToast._t); showToast._t = setTimeout(() => toast.classList.remove("show"), ms);
};
const log = (line, isErr = false) => {
  const span = document.createElement("span");
  if (isErr) span.className = "err";
  span.textContent = line + "\n";
  logEl.appendChild(span);
  logEl.scrollTop = logEl.scrollHeight;
};

// ─────────────────────── ffmpeg boot ─────────────────────────
async function boot() {
  // Single-threaded core: rock-solid and works even if the tab is backgrounded.
  // (The multithreaded core is faster but stalls in background tabs and crashes
  //  with "function signature mismatch" on some inputs, so we don't use it.)
  engineText.textContent = "engine · loading";
  try {
    const base = "./vendor/core";
    const ff = new FFmpeg();
    ff.on("log", ({ message }) => log(message));
    ff.on("progress", ({ progress: p }) => updateProgress(p));
    await ff.load({
      coreURL: await toBlobURL(`${base}/ffmpeg-core.js`, "text/javascript"),
      wasmURL: await toBlobURL(`${base}/ffmpeg-core.wasm`, "application/wasm"),
    });
    S.ffmpeg = ff;
  } catch (e) {
    engine.className = "engine error";
    engineText.textContent = "engine · failed";
    log("ffmpeg failed to load: " + e, true);
    showToast("Engine failed to load. Open this page through serve.py (not as a file).");
    return;
  }
  S.ready = true;
  S.mt = false;
  engine.className = "engine ready";
  engineText.textContent = "engine · ready";
  refreshButton();
}

// ─────────────────────── file loading ────────────────────────
function loadFile(file) {
  if (!file) return;
  if (!file.type.startsWith("video/") && !/\.(mov|mp4|webm|mkv|avi|m4v|m4p)$/i.test(file.name)) {
    showToast("That doesn't look like a video file."); return;
  }
  S.file = file;
  S.meta = null;
  document.body.classList.add("has-source");
  S.trimDur = null; S.segs = []; S.selSeg = 0; S.playT = 0;
  S.undoStack = []; S.thumbCache.clear(); S.sheet = null;
  undoBtn.disabled = true;
  previewBtn.textContent = "▶ Preview edit";
  S.previewAudio = false;
  try { srcVideo.pause(); srcVideo.muted = true; } catch (_) {}
  const token = ++S.loadToken;
  syncGlobalSpeedUI(1);
  clipMuteBtn.classList.remove("on");
  clipMuteLbl.textContent = "Audio on";
  trimTools.hidden = true; clipInspector.hidden = true; trimEmpty.hidden = false;
  previewBar.hidden = true;
  trimEmpty.textContent = "building timeline…"; trimWrap.hidden = true;
  if (S.srcURL) URL.revokeObjectURL(S.srcURL);
  const url = URL.createObjectURL(file);
  S.srcURL = url;
  srcVideo.src = url;
  srcName.textContent = file.name;
  srcSize.textContent = fmtBytes(file.size);
  srcRes.textContent = "…"; srcDur.textContent = "…";
  // <video> metadata is a fast path; ffmpeg probe is the reliable fallback.
  srcVideo.onloadedmetadata = () => {
    if (srcVideo.videoWidth) {
      // Merge, don't replace: ffmpeg's probe may already have added fps/hasAudio.
      const m = S.meta || {};
      S.meta = {
        width: m.width || srcVideo.videoWidth,
        height: m.height || srcVideo.videoHeight,
        duration: (m.duration && isFinite(m.duration)) ? m.duration : srcVideo.duration,
        fps: m.fps || 0,
        hasAudio: m.hasAudio ?? null,
      };
      srcRes.textContent = `${S.meta.width}×${S.meta.height}`;
      srcDur.textContent = fmtDur(S.meta.duration);
      updateTargetBitrate();
    }
  };
  $("srcIdx").textContent = `loaded · 01`;
  drop.style.display = "none";
  sourceCard.classList.add("show");
  resultPanel.style.display = "none";
  refreshButton();
  buildTrimmer(file, token); // async — fills the scrub timeline when frames are decoded
}

drop.addEventListener("click", () => fileInput.click());
$("changeFile").addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", (e) => loadFile(e.target.files[0]));
["dragenter", "dragover"].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach(ev => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
drop.addEventListener("drop", (e) => loadFile(e.dataTransfer.files[0]));
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => { e.preventDefault(); if (e.target.closest("#controlPanel")) return; if (e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]); });

// ─────────────────────── control wiring ──────────────────────
$("fmtSeg").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  S.format = b.dataset.fmt;
  [...e.currentTarget.children].forEach(x => x.classList.toggle("on", x === b));
  applyFormatUI();
});
$("modeSeg").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  S.mode = b.dataset.mode;
  [...e.currentTarget.children].forEach(x => x.classList.toggle("on", x === b));
  qualityBox.classList.toggle("hidden", S.mode !== "quality");
  targetBox.classList.toggle("hidden", S.mode !== "target");
  refreshButton();
});
$("audioSeg").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  S.audio = b.dataset.audio;
  [...e.currentTarget.children].forEach(x => x.classList.toggle("on", x === b));
  updateTargetBitrate();
  refreshButton();
});
crf.addEventListener("input", () => { crfVal.textContent = "CRF " + crf.value; paintRange(crf); });
scaleSel.addEventListener("change", () => {
  scaleCustom.classList.toggle("hidden", scaleSel.value !== "custom");
});
[targetMB, fpsSel, scaleSel, scaleCustom].forEach(el => el.addEventListener("input", updateTargetBitrate));

// global speed: slider + number stay in sync; both apply to every clip
globalSpeed.addEventListener("input", () => setGlobalSpeed(posToSpeed(globalSpeed.value), "slider"));
globalSpeedNum.addEventListener("input", () => {
  const raw = String(globalSpeedNum.value).trim();
  if (!raw || raw.endsWith(".")) return; // mid-typing
  const n = Number(raw);
  if (!isFinite(n) || n < 0.05) return;
  const v = Math.min(20, n);
  if (v !== n) globalSpeedNum.value = String(v);
  setGlobalSpeed(v, "num");
});
globalSpeedNum.addEventListener("change", () => {
  globalSpeedNum.value = String(+clampSpeed(S.globalSpeed).toFixed(2));
});

// per-clip speed (selected clip only)
clipSpeed.addEventListener("input", () => setClipSpeed(posToSpeed(clipSpeed.value), "slider"));
clipSpeedNum.addEventListener("input", () => {
  const raw = String(clipSpeedNum.value).trim();
  if (!raw || raw.endsWith(".")) return;
  const n = Number(raw);
  if (!isFinite(n) || n < 0.05) return;
  const v = Math.min(20, n);
  if (v !== n) clipSpeedNum.value = String(v);
  setClipSpeed(v, "num");
});
clipSpeedNum.addEventListener("change", () => {
  const s = S.segs[S.selSeg];
  if (s) clipSpeedNum.value = String(+clampSpeed(s.speed).toFixed(2));
});
clipMuteBtn.addEventListener("click", toggleClipMute);

// ─────────────────── cut / speed model ──────────────────────
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const MIN_SEG = 0.08; // seconds — splits closer than this are ignored

const fmtSpeed = (v) => {
  const n = Number(v) || 1;
  return (Math.abs(n - Math.round(n)) < 1e-6 ? String(Math.round(n)) : String(+n.toFixed(2))) + "×";
};

const clampSpeed = (v) => clamp(Number(v) || 1, 0.05, 20);
const SPEED_MIN = 0.05, SPEED_MAX = 20;
// logarithmic slider position 0–1000 ⇄ speed; 1× sits near the centre
const speedToPos = (v) => Math.round(1000 * Math.log(clampSpeed(v) / SPEED_MIN) / Math.log(SPEED_MAX / SPEED_MIN));
const posToSpeed = (p) => SPEED_MIN * Math.pow(SPEED_MAX / SPEED_MIN, clamp(Number(p) || 0, 0, 1000) / 1000);
const effSpeed = (s) => clamp((s.speed || 1) * (S.globalSpeed || 1), 0.05, 100);

// paint the filled part of a range input (CSS reads --p)
function paintRange(el) {
  if (!el) return;
  const min = Number(el.min) || 0, max = Number(el.max) || 100, v = Number(el.value) || 0;
  const p = max > min ? clamp((v - min) / (max - min) * 100, 0, 100) : 0;
  el.style.setProperty("--p", p.toFixed(2) + "%");
}

function syncGlobalSpeedUI(v) {
  S.globalSpeed = clampSpeed(v);
  globalSpeed.value = String(speedToPos(S.globalSpeed));
  globalSpeedNum.value = String(+S.globalSpeed.toFixed(2));
  globalSpeedVal.textContent = S.globalSpeed.toFixed(2) + "×";
  paintRange(globalSpeed);
}

function setGlobalSpeed(v, source) {
  S.globalSpeed = clampSpeed(v);
  globalSpeed.value = String(speedToPos(S.globalSpeed));
  if (source !== "num") globalSpeedNum.value = String(+S.globalSpeed.toFixed(2));
  globalSpeedVal.textContent = S.globalSpeed.toFixed(2) + "×";
  paintRange(globalSpeed);
  renderTrimmer();
  updateTargetBitrate();
  refreshButton();
}

function syncClipSpeedUI(v) {
  const val = clampSpeed(v);
  clipSpeed.value = String(speedToPos(val));
  if (document.activeElement !== clipSpeedNum) clipSpeedNum.value = String(+val.toFixed(2));
  paintRange(clipSpeed);
}

function setClipSpeed(v, source) {
  const s = S.segs[S.selSeg];
  if (!s) return;
  s.speed = clampSpeed(v);
  renderTrimmer();
  updateTargetBitrate();
  refreshButton();
}

function toggleClipMute() {
  const s = S.segs[S.selSeg];
  if (!s) return;
  s.mute = !s.mute;
  renderTrimmer();
  refreshButton();
  showToast(s.mute ? "Clip muted — global audio unchanged." : "Clip audio on.");
}

// ffmpeg atempo only accepts 0.5–2.0 per stage; chain stages for anything outside that.
function atempoChain(speed) {
  let s = speed; const parts = [];
  while (s > 2.0) { parts.push("atempo=2.0"); s /= 2.0; }
  while (s < 0.5) { parts.push("atempo=0.5"); s /= 0.5; }
  parts.push("atempo=" + s.toFixed(6));
  return parts.join(",");
}

function segsReady() { return !!(S.trimDur && S.segs.length); }

const segOutLen = (s) => (s.end - s.start) / effSpeed(s);
const totalOut = () => S.segs.reduce((a, s) => a + segOutLen(s), 0);
const keptSource = () => S.segs.reduce((a, s) => a + (s.end - s.start), 0);
const removedTime = () => (S.trimDur ? Math.max(0, S.trimDur - keptSource()) : 0);

function resetSegs(speed = 1) {
  if (!S.trimDur) { S.segs = []; return; }
  S.segs = [{ start: 0, end: S.trimDur, speed, mute: false }];
  S.selSeg = 0;
  S.playT = 0;
  S.undoStack = [];
  S.thumbCache.clear();
}

// index of the kept segment containing source time t; -1 = inside a cut gap
function segIndexAtSource(t) {
  for (let i = 0; i < S.segs.length; i++) {
    const s = S.segs[i];
    if (t >= s.start - 1e-6 && t <= s.end + 1e-6) return i;
  }
  return -1;
}

function segIndexAtOutput(u) {
  let acc = 0;
  for (let i = 0; i < S.segs.length; i++) {
    const L = segOutLen(S.segs[i]);
    if (u <= acc + L + 1e-9) return i;
    acc += L;
  }
  return S.segs.length - 1;
}

// source time -> output time (a cut gap collapses to the junction)
function sourceToOutput(t) {
  let acc = 0;
  for (const s of S.segs) {
    if (t < s.start) return acc;
    if (t <= s.end) return acc + (t - s.start) / effSpeed(s);
    acc += segOutLen(s);
  }
  return acc;
}

// output time -> source time
function outputToSource(u) {
  const T = totalOut();
  u = clamp(u, 0, T);
  let acc = 0;
  for (const s of S.segs) {
    const L = segOutLen(s);
    if (u <= acc + L) return s.start + (u - acc) * effSpeed(s);
    acc += L;
  }
  const last = S.segs[S.segs.length - 1];
  return last ? last.end : 0;
}

function splitAt(t) {
  if (!segsReady()) return false;
  const i = segIndexAtSource(t);
  if (i < 0) return false;
  const s = S.segs[i];
  if (t - s.start < MIN_SEG || s.end - t < MIN_SEG) return false;
  S.segs.splice(i + 1, 0, { start: t, end: s.end, speed: s.speed, mute: !!s.mute });
  s.end = t;
  S.selSeg = i + 1;
  return true;
}

// remove the selected segment from the bar; a snapshot keeps it undoable
function cutSelected() {
  if (!segsReady()) return false;
  if (S.segs.length <= 1) {
    showToast("The last clip stays — Reset restores the full clip.");
    return false;
  }
  const i = S.selSeg;
  const s = S.segs[i];
  if (!s) return false;
  S.undoStack.push({ seg: { ...s }, index: i, playT: S.playT });
  if (S.undoStack.length > 50) S.undoStack.shift();
  S.segs.splice(i, 1);
  S.selSeg = Math.min(i, S.segs.length - 1);

  // if the playhead was inside the removed range, land on the next kept piece
  if (S.playT >= s.start - 1e-6 && S.playT <= s.end + 1e-6) {
    const nxt = S.segs.findIndex(x => x.start >= s.end - 1e-6);
    if (nxt >= 0) { S.selSeg = nxt; S.playT = S.segs[nxt].start; }
    else { S.selSeg = S.segs.length - 1; S.playT = S.segs[S.selSeg].end; }
    try { srcVideo.currentTime = S.playT; } catch (_) {}
  }

  renderTrimmer(); updateTargetBitrate(); refreshButton();
  showToast(`Cut ${fmtClock(s.start)}–${fmtClock(s.end)} · Undo to restore`);
  return true;
}

function undoCut() {
  const snap = S.undoStack.pop();
  if (!snap) return false;
  const at = clamp(snap.index, 0, S.segs.length);
  S.segs.splice(at, 0, snap.seg);
  S.selSeg = at;
  renderTrimmer(); updateTargetBitrate(); refreshButton();
  showToast("Restored the last cut.");
  return true;
}

// first kept segment starting after t — used to skip cut gaps during preview
function nextSegStart(t) {
  const seg = S.segs.find(s => s.start > t + 1e-4);
  return seg ? seg.start : null;
}

function applyFormatUI() {
  const gif = S.format === "gif";
  modeField.classList.toggle("hidden", gif);
  audioField.classList.toggle("hidden", gif);
  if (gif) {
    qualityBox.classList.add("hidden");
    targetBox.classList.add("hidden");
    if (scaleSel.value === "source") { scaleSel.value = "480"; scaleCustom.classList.add("hidden"); }
    if (fpsSel.value === "source") fpsSel.value = "12";
  } else {
    qualityBox.classList.toggle("hidden", S.mode !== "quality");
    targetBox.classList.toggle("hidden", S.mode !== "target");
  }
  refreshButton();
  updateTargetBitrate();
}

function updateTargetBitrate() {
  if (S.format !== "mp4" || S.mode !== "target") { targetBitrate.textContent = "—"; return; }
  const mb = Number(targetMB.value);
  const outDur = totalOut();
  if (!mb || !outDur) { targetBitrate.textContent = outDur ? "—" : "needs duration"; return; }
  const totalBits = mb * 8 * 1024 * 1024 * 0.97;
  const audioBits = (S.audio === "mute" ? 0 : 128000) * outDur;
  const vK = Math.max(50, Math.floor((totalBits - audioBits) / outDur / 1000));
  targetBitrate.textContent = "≈ " + vK + "k video";
}

// target width (never upscales), even. null = keep source
function targetWidth() {
  let w;
  if (scaleSel.value === "custom") w = Number(scaleCustom.value);
  else if (scaleSel.value === "source") return null;
  else w = Number(scaleSel.value);
  if (!w || w <= 0) return null;
  if (S.meta && S.meta.width && w >= S.meta.width) return null; // don't upscale
  return evenDown(w);
}

function refreshButton() {
  const can = S.ready && !!S.file;
  convertBtn.disabled = !can;
  if (!S.ready) goSub.textContent = "engine still loading…";
  else if (!S.file) goSub.textContent = "load a video first";
  else {
    const base = S.format === "gif" ? "→ animated GIF" : (S.mode === "target" ? "→ MP4 at target size" : "→ compressed MP4");
    const bits = [base];
    if (S.audio === "mute") bits.push("· all muted");
    else if (S.segs.some(s => s.mute)) bits.push("· clip mute");
    const removed = removedTime();
    if (removed > 0.01) bits.push(`· removed ${fmtClock(removed)} → ${fmtClock(totalOut())}`);
    goSub.textContent = bits.join(" ");
  }
}

// ─────────────────────── progress ────────────────────────────
function updateProgress(p) {
  const pct = Math.max(0, Math.min(100, Math.round((p || 0) * 100)));
  pfill.style.width = pct + "%";
  pPct.textContent = pct + "%";
  S._lastPts = performance.now();
}

// read width/height/duration/fps from ffmpeg itself (reliable; independent of browser decode)
// fps = the *average* frame rate. We must capture it because screen recordings are often
// variable-frame-rate with an inflated r_frame_rate tag (e.g. 120) that, left unconstrained,
// makes the encoder emit a 120fps file that plays as slow-motion on 60Hz players.
async function probeMeta(ff, inName) {
  if (S.meta && S.meta.width && isFinite(S.meta.duration) && S.meta.fps && S.meta.hasAudio != null) return;
  const before = logEl.textContent.length;
  try { await ff.exec(["-hide_banner", "-i", inName]); } catch (_) {} // -i with no output exits non-zero by design
  const txt = logEl.textContent.slice(before);
  const dm = txt.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const rm = txt.match(/Video:.*?,\s*(\d{2,5})x(\d{2,5})/);
  const fm = txt.match(/,\s*([\d.]+)\s*fps\b/); // average fps from the Video: stream line
  const hasAudio = /Stream #\d+:\d+.*Audio:/.test(txt);
  let width = S.meta?.width, height = S.meta?.height, duration = S.meta?.duration, fps = S.meta?.fps;
  if (rm) { width = +rm[1]; height = +rm[2]; }
  if (dm) duration = (+dm[1]) * 3600 + (+dm[2]) * 60 + parseFloat(dm[3]);
  if (fm && parseFloat(fm[1]) > 0) fps = parseFloat(fm[1]);
  if (width || (duration && isFinite(duration)) || fps || hasAudio) {
    S.meta = {
      width: width || 0, height: height || 0,
      duration: (duration && isFinite(duration)) ? duration : 0,
      fps: fps || 0, hasAudio,
    };
    if (width) srcRes.textContent = `${width}×${height || "?"}`;
    if (duration && isFinite(duration)) srcDur.textContent = fmtDur(duration);
  }
}

// ─────────────────────── visual trimmer ──────────────────────
// Grab `count` thumbnails by seeking an offscreen <video> and drawing each frame.
function grabThumbs(file, count) {
  return new Promise((resolve, reject) => {
    const v = document.createElement("video");
    v.preload = "auto"; v.muted = true; v.playsInline = true;
    const thumbURL = URL.createObjectURL(file);
    v.src = thumbURL;
    let done = false;
    const fail = (e) => {
      if (!done) {
        done = true;
        URL.revokeObjectURL(thumbURL);
        reject(e || new Error("decode failed"));
      }
    };
    v.onerror = () => fail(v.error || new Error("video error"));
    v.onloadedmetadata = async () => {
      try {
        const dur = v.duration;
        if (!isFinite(dur) || dur <= 0) return fail(new Error("no duration"));
        const cw = 168, ch = Math.max(2, Math.round(cw * (v.videoHeight / v.videoWidth || 0.56)));
        const cv = document.createElement("canvas"); cv.width = cw; cv.height = ch;
        const ctx = cv.getContext("2d");
        const seek = (t) => new Promise((res, rej) => {
          const to = setTimeout(() => rej(new Error("seek timeout")), 8000);
          v.onseeked = () => { clearTimeout(to); res(); };
          try { v.currentTime = t; } catch (e) { clearTimeout(to); rej(e); }
        });
        const thumbs = [];
        for (let i = 0; i < count; i++) {
          await seek(Math.min(dur - 0.04, dur * (i + 0.5) / count));
          ctx.drawImage(v, 0, 0, cw, ch);
          thumbs.push(cv.toDataURL("image/jpeg", 0.6));
        }
        done = true;
        URL.revokeObjectURL(thumbURL);
        resolve({ thumbs, dur });
      } catch (e) { fail(e); }
    };
  });
}

// turn the sampled frames into one wide contact sheet we can slice per segment
function buildSheet(thumbs) {
  return Promise.all(thumbs.map(src => new Promise((res, rej) => {
    const im = new Image();
    im.onload = () => res(im);
    im.onerror = () => rej(new Error("thumb load failed"));
    im.src = src;
  }))).then(ims => {
    const w = ims[0].naturalWidth || 168;
    const h = ims[0].naturalHeight || 94;
    const cv = document.createElement("canvas");
    cv.width = w * ims.length; cv.height = h;
    const ctx = cv.getContext("2d");
    ims.forEach((im, i) => ctx.drawImage(im, i * w, 0, w, h));
    return cv;
  });
}

async function buildTrimmer(file, token) {
  S.trimDur = null; S.segs = []; S.selSeg = 0; S.playT = 0;
  S.sheet = null; S.thumbCache.clear(); S.undoStack = [];
  trimHint.textContent = "click to seek · split · cut · drag seams";
  trimEmpty.hidden = false; trimEmpty.textContent = "building timeline…";
  previewBar.hidden = true;
  trimWrap.hidden = true; trimTools.hidden = true; clipInspector.hidden = true; playhead.hidden = true;
  const fail = (e) => {
    log("timeline thumbnails unavailable: " + e, true);
    // Even without thumbnails, the cut editor is usable if we know the duration.
    const dur = finiteDur() || (isFinite(srcVideo.duration) ? srcVideo.duration : 0);
    if (!dur) {
      trimEmpty.hidden = false;
      trimEmpty.textContent = "timeline unavailable — this file can still be encoded as a whole";
      return;
    }
    if (token !== S.loadToken) return;
    S.sheet = null;
    S.trimDur = dur;
    resetSegs(1);
    trimEmpty.hidden = true; trimWrap.hidden = false;
    renderTrimmer();
    trimHint.textContent = "thumbnails unavailable · cut points still work";
  };
  let info;
  try { info = await grabThumbs(file, 14); }
  catch (e) { fail(e); return; }
  if (token !== S.loadToken) return; // a different file was loaded while thumbs decoded
  S.trimDur = info.dur;
  let sheet = null;
  try { sheet = await buildSheet(info.thumbs); }
  catch (e) { log("timeline sheet unavailable: " + e, true); }
  if (token !== S.loadToken) return;
  S.sheet = sheet;
  resetSegs(1);
  trimEmpty.hidden = true; trimWrap.hidden = false;
  renderTrimmer();
}

const fmtClock = (s) => {
  if (!isFinite(s)) return "—";
  const m = Math.floor(s / 60), sec = Math.floor(s % 60), d = Math.floor((s % 1) * 10);
  return `${m}:${String(sec).padStart(2, "0")}.${d}`;
};

function updatePlayheadUI() {
  const T = totalOut();
  if (!S.trimDur || !T) {
    playhead.hidden = true;
    previewClock.textContent = "0:00.0 / 0:00.0";
    return;
  }
  playhead.hidden = false;
  playhead.style.left = (clamp(sourceToOutput(S.playT) / T, 0, 1) * 100) + "%";
  previewClock.textContent = `${fmtClock(sourceToOutput(S.playT))} / ${fmtClock(T)}`;
}

// a small, cached thumbnail strip for one kept source range
function segmentThumb(seg) {
  const key = seg.start.toFixed(3) + "|" + seg.end.toFixed(3);
  const hit = S.thumbCache.get(key);
  if (hit) return hit;
  const W = 512, H = 96;
  const cv = document.createElement("canvas");
  cv.width = W; cv.height = H;
  const ctx = cv.getContext("2d");
  if (S.sheet && S.trimDur) {
    const sx = clamp(seg.start / S.trimDur * S.sheet.width, 0, S.sheet.width - 1);
    const sw = clamp((seg.end - seg.start) / S.trimDur * S.sheet.width, 1, S.sheet.width - sx);
    ctx.drawImage(S.sheet, sx, 0, sw, S.sheet.height, 0, 0, W, H);
  } else {
    ctx.fillStyle = "#151519";
    ctx.fillRect(0, 0, W, H);
  }
  const url = cv.toDataURL("image/jpeg", 0.72);
  S.thumbCache.set(key, url);
  if (S.thumbCache.size > 240) S.thumbCache.delete(S.thumbCache.keys().next().value);
  return url;
}

// repaint the OUTPUT timeline: cut pieces are gone, kept pieces sit flush
function renderTrimmer() {
  const dur = S.trimDur;
  if (!dur || !S.segs.length) return;
  segLayer.innerHTML = "";
  const T = totalOut() || 1;
  let acc = 0;

  S.segs.forEach((s, i) => {
    const L = segOutLen(s);
    const w = Math.max(0.0008, L / T);
    const gapBefore = i > 0 && s.start > S.segs[i - 1].end + 1e-4;
    const d = document.createElement("div");
    d.className = "tl-seg" + (i === S.selSeg ? " sel" : "") + (gapBefore ? " after-cut" : "");
    d.style.left = (acc / T * 100) + "%";
    d.style.width = (w * 100) + "%";
    d.style.backgroundImage = `url("${segmentThumb(s)}")`;
    const eff = effSpeed(s);
    d.title = `source ${fmtClock(s.start)}–${fmtClock(s.end)} · ${fmtSpeed(eff)} → ${fmtClock(L)}` + (s.mute ? " · muted" : "");
    if (w > 0.05) {
      const tag = document.createElement("span");
      tag.className = "tl-tag";
      tag.textContent = w > 0.11 ? `${fmtSpeed(eff)} · ${fmtClock(L)}` : fmtSpeed(eff);
      d.appendChild(tag);
    }
    if (s.mute) {
      const b = document.createElement("span");
      b.className = "tl-mute";
      b.textContent = "M";
      b.title = "clip muted";
      d.appendChild(b);
    }
    segLayer.appendChild(d);
    acc += L;
  });

  // seams: draggable only where the source is still contiguous and speeds match
  acc = 0;
  for (let i = 1; i < S.segs.length; i++) {
    const prev = S.segs[i - 1], next = S.segs[i];
    acc += segOutLen(prev);
    if (Math.abs(prev.end - next.start) > 1e-4) continue;     // this is a cut, not a seam
    if (Math.abs(effSpeed(prev) - effSpeed(next)) > 1e-6) continue;
    const e = document.createElement("div");
    e.className = "tl-edge";
    e.style.left = (acc / T * 100) + "%";
    e.dataset.i = String(i);
    e.title = "drag to move this cut point";
    segLayer.appendChild(e);
  }
  trimTools.hidden = false; clipInspector.hidden = false; previewBar.hidden = false;

  const sel = S.segs[S.selSeg] || S.segs[0];
  const idx = S.segs.indexOf(sel) + 1;
  const eff = effSpeed(sel);
  trimStartLbl.textContent = fmtClock(sel.start);
  trimEndLbl.textContent = fmtClock(sel.end);
  trimSelLbl.textContent = `clip ${idx}/${S.segs.length}`;
  ciOut.textContent = `out ${fmtClock(segOutLen(sel))}`;
  ciEffective.textContent = `${fmtSpeed(eff)} eff`;
  ciEffective.title = `clip ${fmtSpeed(sel.speed)} × global ${fmtSpeed(S.globalSpeed)} = ${fmtSpeed(eff)} effective`;
  tlTotal.innerHTML = `output <b>${fmtClock(totalOut())}</b> · removed ${fmtClock(removedTime())}`;

  splitBtn.disabled = !canSplit(S.playT);
  cutBtn.disabled = S.segs.length <= 1;
  undoBtn.disabled = !S.undoStack.length;

  syncClipSpeedUI(sel.speed);
  clipMuteLbl.textContent = sel.mute ? "Muted" : "Audio on";
  clipMuteBtn.classList.toggle("on", !!sel.mute);
  clipMuteBtn.title = sel.mute ? "Unmute this clip" : "Mute just this clip";
  globalSpeedVal.textContent = S.globalSpeed.toFixed(2) + "×";
  speedHint.textContent = `→ ${fmtClock(totalOut())} total`;
  try { srcVideo.playbackRate = clamp(eff, 0.0625, 16); } catch (_) {}

  updatePlayheadUI();
}

function canSplit(t) {
  if (!segsReady()) return false;
  const i = segIndexAtSource(t);
  if (i < 0) return false;
  const s = S.segs[i];
  return (t - s.start >= MIN_SEG) && (s.end - t >= MIN_SEG);
}

function seekPreview(t) {
  if (!S.trimDur) return;
  t = clamp(t, 0, S.trimDur);
  S.playT = t;
  try { srcVideo.pause(); srcVideo.currentTime = t; } catch (_) {}
  updatePlayheadUI();
}

function doSplit() {
  if (!segsReady()) return;
  if (splitAt(S.playT)) {
    renderTrimmer(); updateTargetBitrate(); refreshButton();
  } else {
    showToast("Move the playhead inside a segment — not within 0.08s of a seam.");
  }
}

function doCut() {
  if (!segsReady()) return;
  cutSelected();
}

function doUndo() {
  if (!segsReady()) return;
  undoCut();
}

// play the edited sequence: only kept segments, each at its own speed
function togglePreview() {
  if (!segsReady()) return;
  if (!srcVideo.paused) { srcVideo.pause(); return; }
  let t = clamp(S.playT, 0, S.trimDur);
  const last = S.segs[S.segs.length - 1];
  if (last && t >= last.end - 0.03) t = S.segs[0].start; // at the end → replay from the top
  let i = segIndexAtSource(t);
  if (i < 0) { // parked inside a cut gap → start at the next kept piece
    const nxt = nextSegStart(t);
    t = nxt != null ? nxt : S.segs[0].start;
    i = segIndexAtSource(t);
  }
  if (i < 0) return;
  S.playT = t;
  try { srcVideo.currentTime = t; } catch (_) {}
  srcVideo.playbackRate = clamp(effSpeed(S.segs[i]), 0.0625, 16);
  applyPreviewAudio(i);
  updatePlayheadUI();
  srcVideo.play();
}

// the source monitor is muted by default; once the user enables sound, apply
// global mute and the current clip's mute to the preview too
function setPreviewMute(m) {
  if (!srcVideo || srcVideo.muted === m) return;
  S._lastMuteAt = performance.now();
  srcVideo.muted = m;
}

function applyPreviewAudio(i) {
  const muted = !S.previewAudio || S.audio === "mute" || (i >= 0 && !!S.segs[i]?.mute);
  setPreviewMute(muted);
}

function initTrimUI() {
  let drag = null;
  const fracOf = (clientX, rect) => clamp((clientX - rect.left) / rect.width, 0, 1);

  trimWrap.addEventListener("pointerdown", (e) => {
    if (!S.trimDur) return;
    const rect = trimWrap.getBoundingClientRect();
    const T = totalOut();
    if (!T) return;
    const edge = e.target.closest(".tl-edge");
    if (edge) {
      drag = { type: "edge", i: Number(edge.dataset.i), rect };
    } else {
      const u = fracOf(e.clientX, rect) * T;
      S.selSeg = segIndexAtOutput(u);
      seekPreview(outputToSource(u));
      renderTrimmer();
      drag = { type: "scrub", rect };
    }
    try { trimWrap.setPointerCapture(e.pointerId); } catch (_) {}
    trimWrap.parentElement?.classList.add("dragging");
    e.preventDefault();
  });

  trimWrap.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const T = totalOut();
    if (!T) return;
    const u = fracOf(e.clientX, drag.rect) * T;
    if (drag.type === "edge") {
      const i = drag.i, prev = S.segs[i - 1], next = S.segs[i];
      if (!prev || !next) return;
      if (Math.abs(prev.end - next.start) > 1e-4) return;
      if (Math.abs(effSpeed(prev) - effSpeed(next)) > 1e-6) return;
      let C = 0;
      for (let k = 0; k < i - 1; k++) C += segOutLen(S.segs[k]);
      const nt = clamp(prev.start + (u - C) * effSpeed(prev),
        prev.start + MIN_SEG, next.end - MIN_SEG);
      prev.end = nt; next.start = nt;
      S.selSeg = i;
      seekPreview(nt);
      renderTrimmer();
      updateTargetBitrate();
    } else {
      const i = segIndexAtOutput(u);
      if (i !== S.selSeg) {
        S.selSeg = i;
        seekPreview(outputToSource(u));
        renderTrimmer();
      } else {
        seekPreview(outputToSource(u));
      }
    }
  });

  const stop = (e) => {
    if (drag) {
      drag = null;
      try { trimWrap.releasePointerCapture(e.pointerId); } catch (_) {}
    }
    trimWrap.parentElement?.classList.remove("dragging");
  };
  trimWrap.addEventListener("pointerup", stop);
  trimWrap.addEventListener("pointercancel", stop);

  // double-click a segment to cut it out of the bar
  trimWrap.addEventListener("dblclick", (e) => {
    if (!S.trimDur || e.target.closest(".tl-edge")) return;
    const rect = trimWrap.getBoundingClientRect();
    const T = totalOut();
    if (!T) return;
    S.selSeg = segIndexAtOutput(fracOf(e.clientX, rect) * T);
    doCut();
  });

  splitBtn.addEventListener("click", doSplit);
  cutBtn.addEventListener("click", doCut);
  undoBtn.addEventListener("click", doUndo);
  previewBtn.addEventListener("click", togglePreview);
  $("trimReset").addEventListener("click", () => {
    if (!S.trimDur) return;
    resetSegs(1);
    syncGlobalSpeedUI(1);
    renderTrimmer(); updateTargetBitrate(); refreshButton();
  });

  // keep the playhead in sync; skip cut gaps and follow per-segment speed on play
  let previewRAF = 0;
  const previewTick = () => {
    if (srcVideo.paused) { previewRAF = 0; return; }
    if (S.trimDur && S.segs.length) {
      const t = srcVideo.currentTime;
      S.playT = t;
      const i = segIndexAtSource(t);
      applyPreviewAudio(i);
      if (i < 0) {
        const nxt = nextSegStart(t);
        if (nxt != null) {
          try { srcVideo.currentTime = nxt; } catch (_) {}
          S.playT = nxt;
        } else {
          srcVideo.pause();
        }
      } else {
        const sp = clamp(effSpeed(S.segs[i]), 0.0625, 16);
        if (Math.abs(srcVideo.playbackRate - sp) > 0.01) {
          try { srcVideo.playbackRate = sp; } catch (_) {}
        }
      }
    }
    updatePlayheadUI();
    previewRAF = requestAnimationFrame(previewTick);
  };
  srcVideo.addEventListener("volumechange", () => {
    if (performance.now() - S._lastMuteAt < 150) return; // our own programmatic mute
    S.previewAudio = !srcVideo.muted;
  });
  srcVideo.addEventListener("play", () => {
    previewBtn.textContent = "⏸ Pause";
    cancelAnimationFrame(previewRAF);
    previewRAF = requestAnimationFrame(previewTick);
  });
  srcVideo.addEventListener("pause", () => { previewBtn.textContent = "▶ Preview edit"; });
  srcVideo.addEventListener("ended", () => { previewBtn.textContent = "▶ Preview edit"; });
  srcVideo.addEventListener("timeupdate", () => {
    if (S.trimDur && srcVideo.paused) { S.playT = srcVideo.currentTime; updatePlayheadUI(); }
  });
  srcVideo.addEventListener("seeked", () => {
    if (S.trimDur) { S.playT = srcVideo.currentTime; updatePlayheadUI(); }
  });
}

// Build the trim → speed → concat filter chain for the kept segments.
// Every segment is forced to the same fps/SAR before concat so the concat
// filter accepts the links (setpts alone leaves them at different rates).
function cutGraph(active, { fps, withAudio }) {
  const parts = [];
  active.forEach((s, i) => {
    const st = s.start.toFixed(3), en = s.end.toFixed(3);
    const eff = effSpeed(s);
    const sp = eff.toFixed(6);
    parts.push(`[0:v]trim=start=${st}:end=${en},setpts=(PTS-STARTPTS)/${sp},fps=${fps},setsar=1[v${i}]`);
    if (withAudio) {
      const mute = s.mute ? ",volume=0" : "";
      parts.push(`[0:a]atrim=start=${st}:end=${en},asetpts=PTS-STARTPTS,${atempoChain(eff)}${mute}[a${i}]`);
    }
  });
  const inputs = active.map((_, i) => withAudio ? `[v${i}][a${i}]` : `[v${i}]`).join("");
  parts.push(`${inputs}concat=n=${active.length}:v=1:a=${withAudio ? 1 : 0}[vcat]${withAudio ? "[acat]" : ""}`);
  return parts;
}

// ─────────────────────── convert ─────────────────────────────
convertBtn.addEventListener("click", convert);

async function convert() {
  if (!S.ready || !S.file) return;
  convertBtn.disabled = true;
  progress.classList.add("show");
  updateProgress(0);
  pLabel.textContent = "reading…";
  logEl.textContent = "";
  resultPanel.style.display = "none";

  const ff = S.ffmpeg;
  const ext = (S.file.name.match(/\.([a-z0-9]+)$/i)?.[1] || "mov").toLowerCase();
  const inName = "input." + ext;
  const t0 = performance.now();

  // watchdog: reassure (rather than look frozen) if a big encode runs quietly for a while.
  S._lastPts = t0;
  let warned = false;
  const watchdog = setInterval(() => {
    if (!warned && performance.now() - (S._lastPts || t0) > 22000) {
      warned = true;
      showToast("Still working — long / high-res videos take a while. The bar moves as frames encode.", 9000);
    }
  }, 4000);

  try {
    await ff.writeFile(inName, await fetchFile(S.file));
    await probeMeta(ff, inName);

    const D = finiteDur();
    // The timeline was built from the browser's duration; ffmpeg's probe is
    // authoritative, so stretch/shrink the segment times if they disagree.
    if (D && S.trimDur && Math.abs(S.trimDur - D) > 0.25) {
      const k = D / S.trimDur;
      S.segs.forEach(s => { s.start *= k; s.end *= k; });
      S.trimDur = D;
      if (S.segs.length) renderTrimmer();
    }
    if (!S.segs.length) { S.trimDur = D || 0; resetSegs(1); }
    const dur = D || S.trimDur;

    const active = S.segs
      .map(s => ({
        start: clamp(s.start, 0, dur || s.end),
        end: clamp(s.end, 0, dur || s.end),
        speed: clampSpeed(s.speed || 1),
        mute: !!s.mute,
      }))
      .filter(s => s.end - s.start > 0.02);
    if (!active.length) { showToast("Nothing left to encode — Reset restores the full clip."); return; }

    const lastEnd = Math.max(...active.map(s => s.end));
    const inputBound = (dur && lastEnd < dur - 0.05) ? ["-t", lastEnd.toFixed(3)] : [];
    const w = targetWidth();
    const fpsExplicit = fpsSel.value === "source" ? null : Number(fpsSel.value);
    // Force a constant output frame rate. For "keep original" we use the source's
    // AVERAGE fps (capped at 60) — never the raw r_frame_rate tag, which for VFR
    // screen recordings is often 120 and yields a slow-motion / bloated result.
    const mp4Fps = fpsExplicit || (S.meta && S.meta.fps ? Math.min(60, Math.round(S.meta.fps)) : 30);
    const outDur = active.reduce((a, s) => a + segOutLen(s), 0);

    let outName, mime;
    if (S.format === "gif") {
      outName = "output.gif"; mime = "image/gif";
      const gw = w || (S.meta && S.meta.width ? evenDown(S.meta.width) : 480);
      const gfps = fpsExplicit || 12;
      const pal = cutGraph(active, { fps: gfps, withAudio: false });
      pal.push(`[vcat]scale=${gw}:-1:flags=lanczos,palettegen=stats_mode=diff[pal]`);
      pLabel.textContent = "building palette…";
      await ff.exec([...inputBound, "-i", inName, "-filter_complex", pal.join(";"),
        "-map", "[pal]", "-y", "palette.png"]);

      const g = cutGraph(active, { fps: gfps, withAudio: false });
      g.push(`[vcat]scale=${gw}:-1:flags=lanczos[gv]`);
      g.push(`[gv][1:v]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle[gifout]`);
      pLabel.textContent = "rendering GIF…";
      updateProgress(0);
      await ff.exec([...inputBound, "-i", inName, "-i", "palette.png", "-filter_complex", g.join(";"),
        "-map", "[gifout]", "-y", outName]);
      try { await ff.deleteFile("palette.png"); } catch (_) {}
    } else {
      outName = "output.mp4"; mime = "video/mp4";
      const withAudio = S.audio !== "mute" && S.meta?.hasAudio === true;
      const parts = cutGraph(active, { fps: mp4Fps, withAudio });
      let vmap = "[vcat]";
      if (w) { parts.push(`[vcat]scale=${w}:-2[vout]`); vmap = "[vout]"; }

      const args = [...inputBound, "-i", inName, "-filter_complex", parts.join(";"), "-map", vmap];
      if (withAudio) args.push("-map", "[acat]", "-c:a", "aac", "-b:a", "128k");
      else args.push("-an");
      args.push("-c:v", "libx264", "-preset", preset.value, "-pix_fmt", "yuv420p");
      if (S.mode === "target") {
        if (outDur) {
          const mb = Number(targetMB.value) || 8;
          const totalBits = mb * 8 * 1024 * 1024 * 0.97;
          const audioBits = (withAudio ? 128000 : 0) * outDur;
          const vK = Math.max(50, Math.floor((totalBits - audioBits) / outDur / 1000));
          args.push("-b:v", vK + "k", "-maxrate", vK + "k", "-bufsize", (vK * 2) + "k");
        } else {
          args.push("-crf", "26");
          showToast("Couldn't read duration — encoded at quality CRF 26 instead of a target size.");
        }
      } else {
        args.push("-crf", crf.value);
      }
      args.push("-movflags", "+faststart", "-y", outName);
      pLabel.textContent = "encoding H.264…";
      await ff.exec(args);
    }

    const data = await ff.readFile(outName);
    if (!data || !data.length) throw new Error("empty output — see log");
    const blob = new Blob([data.buffer], { type: mime });
    showResult(blob, mime, performance.now() - t0);

    try { await ff.deleteFile(inName); } catch (_) {}
    try { await ff.deleteFile(outName); } catch (_) {}
  } catch (e) {
    log("conversion error: " + e, true);
    logEl.classList.add("show"); logToggle.textContent = "▾ ffmpeg log";
    showToast("Conversion failed — open the ffmpeg log for details.");
  } finally {
    clearInterval(watchdog);
    progress.classList.remove("show");
    convertBtn.disabled = false;
    refreshButton();
  }
}

function showResult(blob, mime, ms) {
  if (S.lastOutURL) URL.revokeObjectURL(S.lastOutURL);
  const url = URL.createObjectURL(blob);
  S.lastOutURL = url;

  resultFrame.innerHTML = "";
  if (mime === "image/gif") {
    const img = document.createElement("img"); img.src = url; resultFrame.appendChild(img);
  } else {
    const v = document.createElement("video");
    v.src = url; v.controls = true; v.muted = true; v.loop = true; v.playsInline = true;
    resultFrame.appendChild(v);
  }
  resultFrame.insertAdjacentHTML("beforeend",
    '<span class="corner tl"></span><span class="corner tr"></span><span class="corner bl"></span><span class="corner br"></span>');

  outSize.textContent = fmtBytes(blob.size);
  const pct = Math.round((1 - blob.size / S.file.size) * 100);
  if (pct > 0) { outDelta.textContent = "−" + pct + "%"; outDelta.className = "v good"; }
  else { outDelta.textContent = "+" + Math.abs(pct) + "%"; outDelta.className = "v neutral"; }

  const base = S.file.name.replace(/\.[^.]+$/, "");
  downloadBtn.href = url;
  downloadBtn.download = base + (S.format === "gif" ? ".gif" : "-squeezed.mp4");

  resultPanel.style.display = "";
  resultPanel.scrollIntoView({ behavior: "smooth", block: "center" });
  showToast(`Done in ${(ms / 1000).toFixed(1)}s · ${fmtBytes(blob.size)}${pct > 0 ? " (" + pct + "% smaller)" : ""}`);
}

reuseBtn.addEventListener("click", () => {
  if (!S.lastOutURL) return;
  fetch(S.lastOutURL).then(r => r.blob()).then(b => {
    loadFile(new File([b], downloadBtn.download || "result", { type: b.type }));
    window.scrollTo({ top: 0, behavior: "smooth" });
  });
});

logToggle.addEventListener("click", () => {
  const open = logEl.classList.toggle("show");
  logToggle.textContent = (open ? "▾" : "▸") + " ffmpeg log";
});

window.addEventListener("keydown", (e) => {
  const tag = (document.activeElement?.tagName || "").toLowerCase();
  const typing = tag === "input" || tag === "textarea" || tag === "select";
  if (!typing && S.trimDur && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
    e.preventDefault(); doUndo(); return;
  }
  if (!typing && S.trimDur && (e.key === "s" || e.key === "S") && !e.metaKey && !e.ctrlKey) {
    e.preventDefault(); doSplit(); return;
  }
  if (!typing && S.trimDur && (e.key === "Delete" || e.key === "Backspace")) {
    e.preventDefault(); doCut(); return;
  }
  if (e.key === "Enter" && !convertBtn.disabled && e.target.tagName !== "TEXTAREA") {
    if (document.activeElement.tagName !== "INPUT" || e.metaKey || e.ctrlKey) convert();
  }
});

// ─────────────────────── go ───────────────────────────────────
// expose for diagnostics / scripted verification
window.__VS = S;
window.__VSF = { doSplit, doCut, doUndo, render: renderTrimmer, resetSegs, totalOut, seekPreview, setGlobalSpeed, setClipSpeed, toggleClipMute };
initTrimUI();
applyFormatUI();
syncGlobalSpeedUI(1);
paintRange(crf);
paintRange(clipSpeed);
boot();
