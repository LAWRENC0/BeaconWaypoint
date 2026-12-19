// Local modules carry the same version as app.js in index.html: bump all of them together, so a
// browser never mixes a new file with an old cached one (tests/page.test.mjs checks this).
import { project, cameraVector, vectorToAim, blendVector, distanceM, fitCalibration } from "./geo.js?v=10";
import { declinationDeg } from "./vendor/declination.js?v=10";
import { groundElevation } from "./elevation.js?v=10";

const $ = (id) => document.getElementById(id);
const els = {
  stepItems: [...document.querySelectorAll("#stepper li")],
  cards: [...document.querySelectorAll(".step")],
  targetTitle: $("target-title"), targetLead: $("target-lead"),
  place: $("place"), search: $("search"), candidates: $("candidates"), hintTarget: $("hint-target"),
  changeTarget: $("change-target"), sheetDone: $("sheet-done"), targetLine: $("target-line"),
  calKindRadios: [...document.querySelectorAll('input[name="cal-kind"]')],
  fullscreen: $("fullscreen"),
  camRow: $("cam-row"), camSelect: $("cam-select"),
  startAccess: $("start-access"), hintAccess: $("hint-access"), deviceLine: $("device-line"),
  stCam: $("st-cam"), stGps: $("st-gps"), stSensor: $("st-sensor"),
  cam: $("cam"), canvas: $("live"), liveMsg: $("liveMsg"),
  calibrate: $("calibrate"), calHint: $("cal-hint"), calInfo: $("cal-info"), resetCal: $("reset-cal"), landmarks: $("landmarks"),
  showLandmarks: $("show-landmarks"),
  pendPanel: $("pend-panel"), pendHeight: $("pend-height"), pendOut: $("pend-out"),
  pendSave: $("pend-save"), pendDiscard: $("pend-discard"),
  fov: $("fov"), fovOut: $("fovOut"), height: $("height"), heightOut: $("heightOut"), eye: $("eye"),
  back: $("back"), next: $("next"), progressFill: $("progress-fill"),
};

const STEP_TARGET = 0, STEP_ACCESS = 1, STEP_LIVE = 2;
const SENSOR_SMOOTHING = 0.2;      // 0..1, lower = smoother but laggier
const SENSOR_TIMEOUT_MS = 1000;    // no sensor event for this long = compass considered inactive
const MAX_DISTANCE_M = 70000;      // limit chosen for this model (spec §7, gate 3)
const CAL_MAX_DISTANCE_M = 50000;  // calibration is flagged when used farther than this from where it was made
const CAL_MAX_AGE_MS = 24 * 3600 * 1000; // compass bias drifts: suggest a fresh landmark after this long
const CAL_RESIDUAL_WARN = 5;       // degrees: a landmark this far from the others is probably a wrong tap
const CAL_NEAR_M = 200;            // GPS error matters a lot for landmarks closer than this
const FOV_SIGMA_GOOD = 6;          // degrees: above this the lens has not really been measured yet
const EYE_HEIGHT = 1.6;            // metres from ground to the phone camera, when standing
const GROUND_REFRESH_M = 150;      // look up the user's terrain height again after moving this far
const GROUND_RETRY_MS = 10000;     // wait this long after a failed terrain lookup
const CAMERA_RETRY_MS = 1000;      // wait this long before reopening a camera that was cut off
const SEARCH_DELAY_MS = 300;       // search this long after the last keystroke
const SEARCH_MIN_CHARS = 3;

// Profile versions:
//   2: one global heading/pitch offset
//   3: per-tap points (replaced by landmarks)
//   4: landmarks with a height entered by the user (hDiff)
//   5: landmarks with terrain-based ground difference (groundDiffM) and spot height above ground (bh, null = unknown)
//   6: assumed FOV (fovGuess) kept apart from the fitted one (fovH); landmarks carry a time (t)
const PROFILE_VERSION = 6;
const FOV_DEFAULT = 70;
function defaultProfile() {
  return { version: PROFILE_VERSION, fovGuess: FOV_DEFAULT, fovH: FOV_DEFAULT, headingOffset: 0, pitchOffset: 0, landmarks: [], calLat: null, calLon: null, calAt: null };
}

const state = {
  step: STEP_TARGET,
  candidates: [],
  target: null,        // { lat, lon, name, ground }  ground = terrain height in metres, once looked up
  user: null,          // { lat, lon }
  userGround: null,    // terrain height at the user's position, metres
  userGroundAt: null,  // where userGround was looked up
  lastGroundTry: 0,
  gpsAccuracy: null,   // metres
  eyeHeight: EYE_HEIGHT, // phone height above the ground there, metres
  stream: null,
  wakeLock: null,
  immersive: false,    // camera view fills the screen
  cameraId: null,      // camera chosen by the user (deviceId), null = browser default back camera
  cameraKey: null,     // name of the camera in use, for its saved calibration
  cameraOk: false,
  gpsOk: false,
  vec: null,           // smoothed camera direction vector
  lastSensor: 0,
  sheetOpen: false,    // target picker shown over the live view
  sheetMode: "target", // "target" = choose what to find; "cal" = choose a landmark to calibrate on
  calibrating: false,  // waiting for a tap on the calibration landmark
  calTarget: null,     // landmark being tapped during calibration
  calKind: "top",      // "top" = tap the top of something; "ground" = tap its base
  pickId: 0,           // changes whenever a landmark choice in progress is no longer wanted
  pending: null,       // a measured top, waiting for the user to confirm its height: { point, fit, bh, adjusted }
  showLandmarks: false,// draw every saved landmark, to check the calibration by eye
  device: "unknown device",
  profile: defaultProfile(),
  fit: null,           // last fitCalibration() result for the saved landmarks
  heightDiffM: 0,      // target height above its ground, from the slider (m)
  declDeg: 0,          // magnetic declination at the user's position (east positive)
};

// ---------- device profile (saved calibration) ----------

function profileKeyFor(cameraKey) { return `beacon:cal:${state.device}:${cameraKey || "default"}`; }
function profileKey() { return profileKeyFor(state.cameraKey); }

function loadProfile() {
  let saved = null;
  try {
    const raw = localStorage.getItem(profileKey());
    saved = raw ? JSON.parse(raw) : null;
  } catch { saved = null; }

  state.profile = upgradeProfile(saved);
  refit();
  els.fov.value = state.profile.fovGuess;
  els.fovOut.textContent = state.profile.fovGuess;
}

function upgradeProfile(saved) {
  const fresh = defaultProfile();
  if (!saved) return fresh;
  const landmarks = Array.isArray(saved.landmarks) ? saved.landmarks : [];
  if (saved.version === PROFILE_VERSION) return { ...fresh, ...saved, landmarks };

  const base = { ...fresh, headingOffset: saved.headingOffset || 0, pitchOffset: saved.pitchOffset || 0,
    calLat: saved.calLat != null ? saved.calLat : null, calLon: saved.calLon != null ? saved.calLon : null };
  if ((saved.version === 4 || saved.version === 5) && landmarks.length) {
    // Refit from the assumed FOV: the fit used in those versions made it too wide. Heights typed in
    // version 4 (0 unless changed) and tops adjusted by eye in version 5 were not real measurements.
    return { ...base, landmarks: landmarks.map((l) => (l.hDiff !== undefined
      ? { ...l, groundDiffM: l.hDiff, bh: null }
      : { ...l, bh: l.bh === 0 ? 0 : null })) };
  }
  if (saved.version === 3 && Array.isArray(saved.points) && saved.points.length) {
    // Keep the average per-tap correction; those tap points were not landmarks.
    const mean = (k) => saved.points.reduce((s, q) => s + q[k], 0) / saved.points.length;
    base.headingOffset = mean("errH");
    base.pitchOffset = mean("errP");
  }
  const fov = saved.fovH || fresh.fovH;
  return { ...base, fovGuess: fov, fovH: fov };
}

// Recompute the calibration from the saved landmarks.
function refit() {
  const p = state.profile;
  state.fit = fitCalibration(p.landmarks, p.fovGuess);
  p.fovH = state.fit ? state.fit.fovH : p.fovGuess;
  if (state.fit) {
    p.headingOffset = state.fit.headingOffset;
    p.pitchOffset = state.fit.pitchOffset;
  }
}

function saveProfile() {
  try { localStorage.setItem(profileKey(), JSON.stringify(state.profile)); } catch { /* storage unavailable: keep in memory only */ }
  renderCalInfo();
}

async function detectDevice() {
  try {
    const ua = navigator.userAgentData;
    if (ua && ua.getHighEntropyValues) {
      const v = await ua.getHighEntropyValues(["model"]);
      if (v.model) return v.model;
    }
  } catch { /* not available */ }
  // Model is only exposed on Chromium Android. Fall back to a weak fingerprint so
  // unrelated phones (iOS, desktop) do not share one saved calibration.
  return `${navigator.platform || "unknown"} ${screen.width}x${screen.height}`;
}

function signed(v) {
  if (Math.abs(v) < 0.05) return "0.0°";
  return `${v >= 0 ? "+" : ""}${v.toFixed(1)}°`;
}

function shortName(place) { return place.name.split(",")[0]; }
function distText(m) { return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`; }

// Why the saved calibration may be off here and now, or "".
function calAdvice() {
  const p = state.profile;
  if (p.calLat != null && state.user &&
      distanceM(p.calLat, p.calLon, state.user.lat, state.user.lon) > CAL_MAX_DISTANCE_M) {
    return "You are far from where it was calibrated. Add a landmark here to refresh it.";
  }
  if (p.landmarks.length && Date.now() - (p.calAt || 0) > CAL_MAX_AGE_MS) {
    return "The calibration is not from today, and compasses drift. Add one landmark to refresh it.";
  }
  return "";
}

function renderCalInfo() {
  const p = state.profile;
  const hasCal = p.landmarks.length > 0 || p.headingOffset || p.pitchOffset;
  const advice = hasCal ? calAdvice() : "";
  els.calInfo.textContent = `Device: ${state.device}\n` + (state.fit
    ? describeFit(state.fit)
    : hasCal ? `Saved correction: heading ${signed(p.headingOffset)}, tilt ${signed(p.pitchOffset)}.` : "No calibration.") +
    (advice ? `\n${advice}` : "");

  els.landmarks.innerHTML = "";
  p.landmarks.forEach((q, i) => {
    const li = document.createElement("li");
    const text = document.createElement("span");
    text.textContent = `${i + 1}. ${shortName(q)}` + (p.landmarks.length > 1 ? ` (off by ${state.fit.residuals[i].toFixed(1)}°)` : "");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn";
    btn.textContent = "Remove";
    btn.addEventListener("click", () => removeLandmark(i));
    li.append(text, btn);
    els.landmarks.appendChild(li);
  });

  let line = `Device: ${state.device}. ` +
    (hasCal ? `Saved calibration applied. ${advice}` : "Optional: calibrate with landmarks you can see for better accuracy.");
  if (state.user && state.userGround === null) line += " Terrain height not loaded yet (needs internet).";
  els.deviceLine.textContent = line;
}

// ---------- terrain ----------

// Load missing terrain heights: the target's, and the user's (again after moving a good distance).
async function refreshTerrain() {
  const now = Date.now();
  const target = state.target;
  const needTarget = !!target && target.ground == null && now - target.lastTry >= GROUND_RETRY_MS;
  const needUser = !!state.user && now - state.lastGroundTry >= GROUND_RETRY_MS && !(state.userGroundAt &&
    distanceM(state.userGroundAt.lat, state.userGroundAt.lon, state.user.lat, state.user.lon) < GROUND_REFRESH_M);
  if (!needTarget && !needUser) return;
  if (needTarget) target.lastTry = now;
  if (needUser) {
    state.lastGroundTry = now;
    const at = { lat: state.user.lat, lon: state.user.lon };
    const g = await groundElevation(at.lat, at.lon);
    if (g !== null) { state.userGround = g; state.userGroundAt = at; }
  }
  if (needTarget) target.ground = await groundElevation(target.lat, target.lon);
  renderCalInfo();
  renderSteps();
}

// Height of a point at ground level `ground` above the user's eye, or null without terrain data.
function groundDiffFor(ground) {
  if (ground == null || state.userGround == null) return null;
  return ground - (state.userGround + state.eyeHeight);
}

// The same, assuming flat land when there is no terrain data.
function groundDiffOrFlat(ground) {
  const gd = groundDiffFor(ground);
  return gd === null ? -state.eyeHeight : gd;
}

// ---------- navigation ----------

function canAdvance() {
  if (state.step === STEP_TARGET) return !!state.target;
  if (state.step === STEP_ACCESS) return state.cameraOk && state.gpsOk;
  return false;
}

function goTo(step) {
  state.step = Math.max(STEP_TARGET, Math.min(STEP_LIVE, step));
  if (state.step === STEP_LIVE) {
    els.calHint.textContent = calAdvice();
  } else {
    cancelCalibration();
    state.sheetOpen = false;
    setSheetMode("target");
    setImmersive(false);
  }
  renderCalInfo();
  renderSteps();
  updateWakeLock();
}

function renderSteps() {
  const s = state.step;
  const inLive = s === STEP_LIVE;
  // In the live step the target card becomes a bottom sheet that is only shown when opened.
  els.cards.forEach((c) => {
    const n = Number(c.dataset.step);
    const isSheet = inLive && n === STEP_TARGET;
    c.classList.toggle("sheet", isSheet);
    c.classList.toggle("on", isSheet ? state.sheetOpen : n === s);
    if (n === STEP_TARGET) c.classList.toggle("calmode", isSheet && state.sheetMode === "cal");
  });
  const calMode = inLive && state.sheetMode === "cal";
  els.targetTitle.textContent = calMode ? "Calibration: find something you can see" : "What are you looking for?";
  els.targetLead.textContent = calMode
    ? "Search for a place visible from here (a church, monument, tower), pick it, then tap it on the picture. One corrects the compass. More of them, some near the left and right edges of the picture, also measure your lens."
    : "Type a name or address, then pick the right match from the list.";

  els.stepItems.forEach((li, i) => {
    li.classList.toggle("current", i === s);
    li.classList.toggle("done", i < s);
  });
  els.progressFill.style.width = `${(s / STEP_LIVE) * 100}%`;
  els.back.disabled = s === STEP_TARGET;
  els.next.style.display = inLive ? "none" : "";
  els.next.disabled = !canAdvance();
  els.next.textContent = s === STEP_ACCESS ? "Go live" : "Next";
  els.canvas.classList.toggle("calibrating", state.calibrating);
  document.body.classList.toggle("aiming", state.calibrating || !!state.pending);
  els.calibrate.textContent = state.calibrating || state.pending ? "Cancel calibration" : "Calibrate with landmarks";
  els.pendPanel.hidden = !state.pending;
  const t = state.target;
  const noHeight = !!t && (t.ground === null || (t.ground !== undefined && !!state.user && state.userGround === null));
  els.targetLine.textContent = !t ? "No target chosen yet." : `Target: ${shortName(t)}` +
    (t.ground != null ? ` (ground at ${Math.round(t.ground)} m above sea level)` : "") +
    (noHeight ? ". Target elevation unavailable: vertical accuracy reduced." : "");
}

els.back.addEventListener("click", () => goTo(state.step - 1));
els.next.addEventListener("click", () => goTo(state.step + 1));

// Each mode starts with an empty search, so a target is never mistaken for a landmark.
function setSheetMode(mode) {
  if (mode === state.sheetMode) return;
  state.sheetMode = mode;
  stopSearch();
  state.candidates = [];
  els.place.value = "";
  els.hintTarget.textContent = "";
  renderCandidates();
}

function openSheet(mode) {
  cancelCalibration();
  setSheetMode(mode);
  state.sheetOpen = true;
  els.calHint.textContent = "";
  renderSteps();
}

function cancelCalibration() {
  state.calibrating = false;
  state.calTarget = null;
  state.pending = null;
  state.pickId++;
}

els.changeTarget.addEventListener("click", () => openSheet("target"));
els.sheetDone.addEventListener("click", () => {
  state.pickId++;
  els.hintTarget.textContent = "";
  state.sheetOpen = false;
  renderSteps();
});

els.calibrate.addEventListener("click", () => {
  if (state.calibrating || state.pending) {
    cancelCalibration();
    els.calHint.textContent = "Calibration cancelled.";
    renderSteps();
    return;
  }
  if (!state.user || !state.vec) {
    els.calHint.textContent = "Calibration needs your location and the compass. Wait for both, then try again.";
    return;
  }
  openSheet("cal");
});

// ---------- full screen camera view ----------
// The page itself makes the camera fill the window, so this also works on iPhone, where the
// Fullscreen API is missing. Where it exists, it also hides the browser bars and locks landscape.

function setImmersive(on) {
  if (on === state.immersive) return;
  state.immersive = on;
  document.body.classList.toggle("immersive", on);
  els.fullscreen.textContent = on ? "Exit full screen" : "Full screen";
  const root = document.documentElement;
  if (on && root.requestFullscreen) {
    root.requestFullscreen()
      .then(() => (screen.orientation && screen.orientation.lock ? screen.orientation.lock("landscape") : null))
      .catch(() => { /* refused or not supported: the camera still fills the window */ });
  } else if (!on && document.fullscreenElement) {
    document.exitFullscreen().catch(() => { /* already left */ });
  }
}

els.fullscreen.addEventListener("click", () => setImmersive(!state.immersive));
document.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement) setImmersive(false); // left with the back gesture or Esc
});

// Keep the screen on in the live view. Browsers drop the lock when the page is hidden.
async function updateWakeLock() {
  const want = state.step === STEP_LIVE && document.visibilityState === "visible";
  if (!navigator.wakeLock) return;
  try {
    if (want && (!state.wakeLock || state.wakeLock.released)) {
      state.wakeLock = await navigator.wakeLock.request("screen");
    } else if (!want && state.wakeLock) {
      const lock = state.wakeLock;
      state.wakeLock = null;
      await lock.release();
    }
  } catch { /* low battery or not allowed: the screen may turn off */ }
}

document.addEventListener("visibilitychange", () => {
  updateWakeLock();
  reviveCamera(); // phones can shut the camera down while the page is in the background
});

// ---------- place search (step 1, the sheet in the live view, and landmark picking) ----------
// Suggestions while typing come from Photon, which is made for that. The Search button asks
// Nominatim, whose usage policy forbids searching on every keystroke.

let searchTimer = 0;
let searchCtl = null;

function stopSearch() {
  clearTimeout(searchTimer);
  if (searchCtl) searchCtl.abort();
}
function newSearch() {
  stopSearch();
  searchCtl = new AbortController();
  return searchCtl.signal;
}

els.place.addEventListener("input", () => {
  const signal = newSearch();
  const q = els.place.value.trim();
  if (q.length < SEARCH_MIN_CHARS) {
    state.candidates = [];
    els.hintTarget.textContent = "";
    renderCandidates();
    return;
  }
  searchTimer = setTimeout(() => runSearch(q, [searchPhoton], signal), SEARCH_DELAY_MS);
});
els.search.addEventListener("click", searchNow);
els.place.addEventListener("keydown", (e) => { if (e.key === "Enter") searchNow(); });

function searchNow() {
  const signal = newSearch();
  const q = els.place.value.trim();
  if (!q) { els.hintTarget.textContent = "Type a name or address first."; return; }
  runSearch(q, [searchNominatim, searchPhoton], signal);
}

// Try each service until one has results. A newer search aborts this one.
async function runSearch(q, services, signal) {
  els.hintTarget.textContent = "Searching…";
  let hits = [], error = null;
  for (const find of services) {
    try {
      hits = await find(q, signal);
      if (hits.length) break;
    } catch (err) { error = err; }
    if (signal.aborted) return;
  }
  if (signal.aborted) return;
  const before = new Set(state.candidates.map((c) => c.name));
  state.candidates = hits;
  renderCandidates(before);
  els.hintTarget.textContent = hits.length ? "Pick the right one."
    : error ? `Search failed: ${error.message}. Check your connection and tap Search.`
    : "No matches. Try a more complete address or add the city.";
}

async function fetchJson(url, options) {
  const res = await fetch(url, options);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// Nearby places first. The position is rounded to about 1 km before it is sent.
function roughUser() {
  return state.user && { lat: Number(state.user.lat.toFixed(2)), lon: Number(state.user.lon.toFixed(2)) };
}

async function searchPhoton(q, signal) {
  const u = roughUser();
  const near = u ? `&lat=${u.lat}&lon=${u.lon}` : "";
  const body = await fetchJson(`https://photon.komoot.io/api/?limit=8&q=${encodeURIComponent(q)}${near}`, { signal });
  const seen = new Set();
  return body.features.map((f) => {
    const p = f.properties;
    const street = p.street ? `${p.street}${p.housenumber ? ` ${p.housenumber}` : ""}` : "";
    const parts = [p.name, street, p.city || p.county, p.state, p.country].filter(Boolean);
    return {
      lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0],
      name: parts.filter((v, i) => parts.indexOf(v) === i).join(", "), kind: p.osm_value || "",
    };
  }).filter((c) => c.name && !seen.has(c.name) && seen.add(c.name)).slice(0, 6);
}

async function searchNominatim(q, signal) {
  const u = roughUser();
  const near = u ? `&viewbox=${u.lon - 0.5},${u.lat + 0.5},${u.lon + 0.5},${u.lat - 0.5}` : "";
  const hits = await fetchJson(`https://nominatim.openstreetmap.org/search?format=json&limit=6&q=${encodeURIComponent(q)}${near}`,
    { signal, headers: { "Accept-Language": navigator.language || "en" } });
  return hits.map((h) => ({ lat: parseFloat(h.lat), lon: parseFloat(h.lon), name: h.display_name, kind: h.type || h.class || "" }));
}

// With `before` (names already listed), only the new results animate in.
function renderCandidates(before) {
  els.candidates.innerHTML = "";
  state.candidates.forEach((c, i) => {
    const li = document.createElement("li");
    if (before && !before.has(c.name)) li.style.animationDelay = `${i * 60}ms`;
    else li.style.animation = "none";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute("aria-pressed", String(state.sheetMode === "target" && !!state.target && state.target.name === c.name));
    const title = document.createElement("span");
    title.textContent = c.name;
    btn.appendChild(title);
    const info = [c.kind.replace(/_/g, " ")];
    if (state.user) {
      const d = distanceM(state.user.lat, state.user.lon, c.lat, c.lon);
      info.push(`${distText(d)} away${d > MAX_DISTANCE_M ? `, beyond the ${MAX_DISTANCE_M / 1000} km limit` : ""}`);
    }
    const small = document.createElement("small");
    small.textContent = info.filter(Boolean).join(" · ");
    btn.appendChild(small);
    btn.addEventListener("click", () => pickCandidate(c));
    li.appendChild(btn);
    els.candidates.appendChild(li);
  });
}

function pickCandidate(c) {
  stopSearch();
  els.place.blur(); // close the on-screen keyboard
  if (state.step === STEP_LIVE && state.sheetMode === "cal") { pickLandmark(c); return; }
  state.target = { ...c, ground: undefined, lastTry: 0 };
  refreshTerrain();
  // The height belongs to the previous target.
  state.heightDiffM = 0;
  els.height.value = 0;
  els.heightOut.textContent = "0";
  els.hintTarget.textContent = `Target set: ${c.name}`;
  state.sheetOpen = false; // in the live view: back to the camera with the new target
  renderCandidates();
  renderSteps();
}

// Calibration: this place is a landmark to tap, not the navigation target.
async function pickLandmark(c) {
  const dist = distanceM(state.user.lat, state.user.lon, c.lat, c.lon);
  if (dist > MAX_DISTANCE_M) {
    els.hintTarget.textContent = `That place is ${distText(dist)} away. Pick something you can see from here.`;
    return;
  }
  const id = ++state.pickId;
  els.hintTarget.textContent = "Looking up the terrain height…";
  const ground = await groundElevation(c.lat, c.lon);
  if (id !== state.pickId) return; // closed, cancelled or another place picked meanwhile
  els.hintTarget.textContent = "";
  state.calTarget = { ...c, ground };
  state.calKind = els.calKindRadios.find((r) => r.checked).value;
  state.calibrating = true;
  state.sheetOpen = false;
  els.calHint.textContent = `Tap the ${state.calKind === "top" ? "top" : "base"} of this object on the picture.` +
    (dist < CAL_NEAR_M ? " It is very close, so GPS error counts a lot. Something farther away works better." : "");
  renderSteps();
}

// ---------- step 2: camera, GPS, orientation ----------

els.startAccess.addEventListener("click", startAccess);

async function startAccess() {
  els.hintAccess.textContent = "";
  els.startAccess.disabled = true;

  // Camera: needs HTTPS (or localhost). Requested from this click so mobile browsers accept it.
  try {
    if (!cameraLive()) await openCamera(state.cameraId);
    els.stCam.textContent = "ready";
    els.stCam.className = "ok";
  } catch (err) {
    els.stCam.textContent = `error: ${err.message}`;
    els.stCam.className = "warn";
  }

  // Motion / compass: iOS needs an explicit permission from a user gesture.
  try {
    if (typeof DeviceOrientationEvent === "undefined") throw new Error("no motion sensors");
    if (typeof DeviceOrientationEvent.requestPermission === "function") {
      const p = await DeviceOrientationEvent.requestPermission();
      if (p !== "granted") throw new Error("permission denied");
    }
    window.addEventListener("deviceorientationabsolute", onOrientation);
    window.addEventListener("deviceorientation", onOrientation);
    els.stSensor.textContent = "waiting for data…";
    els.stSensor.className = "";
  } catch (err) {
    els.stSensor.textContent = `unavailable: ${err.message}`;
    els.stSensor.className = "warn";
  }

  // GPS: watch continuously so the live view always uses the latest fix.
  if (!navigator.geolocation) {
    els.stGps.textContent = "unavailable";
    els.stGps.className = "warn";
  } else if (state.gpsWatch == null) {
    state.gpsWatch = navigator.geolocation.watchPosition(
      (pos) => {
        state.user = { lat: pos.coords.latitude, lon: pos.coords.longitude };
        state.gpsAccuracy = pos.coords.accuracy;
        state.declDeg = declinationDeg(pos.coords.latitude, pos.coords.longitude);
        state.gpsOk = true;
        els.stGps.textContent = `±${Math.round(pos.coords.accuracy)} m`;
        els.stGps.className = pos.coords.accuracy > 30 ? "warn" : "ok";
        refreshTerrain();
        renderSteps();
      },
      (err) => {
        els.stGps.textContent = `error: ${err.message}`;
        els.stGps.className = "warn";
        if (err.code === err.PERMISSION_DENIED) { // let the button ask again once it is allowed
          navigator.geolocation.clearWatch(state.gpsWatch);
          state.gpsWatch = null;
          state.gpsOk = false;
          renderSteps();
        }
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 }
    );
  }

  els.startAccess.disabled = false;
  renderSteps();
}

// ---------- camera choice ----------
// The browser otherwise picks the back camera itself, often a wide or ultra-wide lens.
// Each lens has a different field of view, so calibration is kept per camera.

function cameraLive() {
  return !!state.stream && state.stream.getVideoTracks()[0].readyState === "live";
}

async function openCamera(deviceId) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error("camera API unavailable (open the page over HTTPS)");
  }
  // Many phones can only have one camera open, so release the old one first.
  if (state.stream) state.stream.getTracks().forEach((t) => t.stop());
  state.stream = null;
  state.cameraOk = false;
  const open = (which) => navigator.mediaDevices.getUserMedia(
    { video: { ...which, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
  const back = { facingMode: { ideal: "environment" } };
  try {
    state.stream = await open(deviceId ? { deviceId: { exact: deviceId } } : back);
  } catch (err) {
    if (!deviceId || err.name === "NotAllowedError") throw err;
    state.stream = await open(back); // the chosen camera is gone or has a new id
  }
  const track = state.stream.getVideoTracks()[0];
  // Cut off by the phone (another app, a glitch), not by this page: try again shortly.
  track.addEventListener("ended", () => setTimeout(reviveCamera, CAMERA_RETRY_MS));
  els.cam.srcObject = state.stream;
  await els.cam.play();
  state.cameraOk = true;
  const id = track.getSettings().deviceId || null;
  useCameraProfile(track.label || id, id);
  await listCameras(id);
}

function reviveCamera() {
  if (document.visibilityState === "visible" && state.cameraOk && !cameraLive()) restartCamera(state.cameraId);
}

async function restartCamera(deviceId) {
  if (els.camSelect.disabled) return false; // already restarting
  els.camSelect.disabled = true;
  try {
    await openCamera(deviceId);
    return true;
  } catch (err) {
    els.stCam.textContent = `error: ${err.message}`;
    els.stCam.className = "warn";
    els.calHint.textContent = `The camera could not be opened (${err.message}).`;
    return false;
  } finally {
    els.camSelect.disabled = false;
  }
}

async function listCameras(activeId) {
  if (!navigator.mediaDevices.enumerateDevices) return;
  const all = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
  const cams = all.filter((d) => d.deviceId === activeId || !/front|anterior|facetime/i.test(d.label));
  els.camRow.hidden = cams.length < 2;
  els.camSelect.innerHTML = "";
  cams.forEach((d, i) => {
    const o = document.createElement("option");
    o.value = d.deviceId;
    o.textContent = d.label || `Camera ${i + 1}`;
    o.selected = d.deviceId === activeId;
    els.camSelect.appendChild(o);
  });
}

// Calibration is stored per camera, under the camera's name because some browsers change ids.
// One saved under the id, or from before cameras were told apart, moves here once.
function useCameraProfile(key, id) {
  if (key === state.cameraKey) return;
  state.cameraKey = key;
  try {
    if (localStorage.getItem(profileKey()) === null) {
      const oldKeys = [profileKeyFor(id), profileKeyFor(null)];
      const found = oldKeys.find((k) => localStorage.getItem(k) !== null);
      if (found) {
        localStorage.setItem(profileKey(), localStorage.getItem(found));
        oldKeys.forEach((k) => localStorage.removeItem(k));
      }
    }
  } catch { /* storage unavailable */ }
  cancelCalibration();
  loadProfile();
  renderCalInfo();
  renderSteps();
}

els.camSelect.addEventListener("change", async () => {
  const id = els.camSelect.value;
  state.cameraId = id;
  try { localStorage.setItem("beacon:camera", id); } catch { /* storage unavailable */ }
  if (await restartCamera(id)) {
    els.calHint.textContent = state.profile.landmarks.length
      ? "Camera changed. Its own calibration is loaded."
      : "Camera changed. This camera has no landmarks yet.";
  }
});

function onOrientation(e) {
  let alpha = null;
  if (typeof e.webkitCompassHeading === "number" && e.webkitCompassHeading >= 0) {
    alpha = (360 - e.webkitCompassHeading) % 360; // iOS: compass heading is clockwise from north
  } else if (e.absolute === true && typeof e.alpha === "number") {
    alpha = e.alpha;                                // Android: absolute (earth-referenced) alpha
  }
  if (alpha === null || e.beta == null || e.gamma == null) return;
  state.vec = blendVector(state.vec, cameraVector(alpha, e.beta, e.gamma), SENSOR_SMOOTHING);
  state.lastSensor = performance.now();
  if (state.cameraOk || state.gpsOk) {
    els.stSensor.textContent = "active";
    els.stSensor.className = "ok";
  }
}

// ---------- step 3: live overlay ----------

// Aim from the sensors only (true north, no saved correction).
function rawAim() {
  const sensorOn = !!state.vec && performance.now() - state.lastSensor < SENSOR_TIMEOUT_MS;
  const r = sensorOn ? vectorToAim(state.vec) : { heading: 0, pitch: 0 };
  // Sensor heading is magnetic north; add declination to get true north (spec §3.2).
  return { sensorOn, heading: (r.heading + state.declDeg + 360) % 360, pitch: r.pitch };
}

// Aim with a calibration applied (the saved one by default), in the same frame as the video.
function currentAim(cal = state.profile) {
  const a = rawAim();
  return {
    heading: (a.heading + cal.headingOffset + 360) % 360,
    pitch: a.pitch + cal.pitchOffset,
  };
}

// Where a place lands on the picture. heightDiffM: its height above the user's eye.
function locate(W, H, place, heightDiffM, cal = state.profile) {
  const aim = currentAim(cal);
  return project({
    user: state.user, target: place, heightDiffM,
    headingDeg: aim.heading, pitchDeg: aim.pitch, fovHDeg: cal.fovH, width: W, height: H,
  });
}

function frame() {
  requestAnimationFrame(frame);
  if (state.step !== STEP_LIVE) return;
  const v = els.cam;
  if (!cameraLive()) {
    if (!els.camSelect.disabled) setLiveMsg("The camera stopped. Go back and start it again.");
    return;
  }
  if (v.readyState < 2 || !v.videoWidth) return;

  const W = v.videoWidth, H = v.videoHeight;
  if (els.canvas.width !== W || els.canvas.height !== H) {
    els.canvas.width = W;
    els.canvas.height = H;
    els.canvas.style.setProperty("--ar", W / H); // used by the full screen layout
  }
  const ctx = els.canvas.getContext("2d");
  ctx.drawImage(v, 0, 0, W, H);
  drawCrosshair(ctx, W, H);

  // The field of view only holds for the sensor's long side, so the overlay is landscape-only.
  if (window.matchMedia("(orientation: portrait)").matches) return setLiveMsg("Rotate your phone to landscape.");
  const calibrating = state.calibrating && state.calTarget;
  const target = calibrating ? state.calTarget : state.target;
  if (!target) return setLiveMsg("No target chosen. Tap Change target.");
  if (!state.user) return setLiveMsg("Waiting for GPS…");
  if (!state.vec) return setLiveMsg("Waiting for compass… (move the phone)");
  if (!rawAim().sensorOn) return setLiveMsg("Compass stopped sending data. Move the phone or restart sensors.");

  if (state.showLandmarks) drawLandmarks(ctx, W, H);
  if (state.pending) drawPending(ctx, W, H);

  const p = locate(W, H, target, groundDiffOrFlat(target.ground) + (calibrating ? 0 : state.heightDiffM));
  const label = `${shortName(target)} · ${distText(p.dist)}`;
  if (calibrating) {
    if (p.inFrame) drawBeacon(ctx, p.x, p.y, label, W, false);
    return setLiveMsg(`Tap the ${state.calKind === "top" ? "top" : "base"} of "${shortName(target)}" · ${distText(p.dist)}`);
  }
  if (p.dist > MAX_DISTANCE_M) {
    return setLiveMsg(`Target is ${distText(p.dist)} away. Beyond the ${MAX_DISTANCE_M / 1000} km limit of this model.`);
  }
  // Close to the target, GPS error alone can move the beacon by many degrees.
  const note = state.gpsAccuracy > p.dist * 0.1 ? ` · GPS only ±${Math.round(state.gpsAccuracy)} m` : "";
  if (p.inFrame) {
    drawBeacon(ctx, p.x, p.y, label, W, false);
    return setLiveMsg(`Target in view · ${distText(p.dist)}${note}`);
  }
  drawBeacon(ctx, p.edgeX, p.edgeY, label, W, true);
  const hint = [];
  if (p.dTheta < -1) hint.push(`turn ${Math.abs(p.dTheta).toFixed(0)}° left`);
  if (p.dTheta > 1) hint.push(`turn ${p.dTheta.toFixed(0)}° right`);
  if (p.dPhi > 1) hint.push(`tilt ${p.dPhi.toFixed(0)}° up`);
  if (p.dPhi < -1) hint.push(`tilt ${Math.abs(p.dPhi).toFixed(0)}° down`);
  setLiveMsg(`Target: ${hint.join(", ") || "just outside the picture"} · ${distText(p.dist)}${note}`);
}

let lastMsg = "";
function setLiveMsg(text) {
  if (text !== lastMsg) { els.liveMsg.textContent = text; lastMsg = text; }
}

// Canvas pixels per screen pixel, so markers and text keep their size on screen at any video resolution.
function pixelScale() { return els.canvas.width / (els.canvas.clientWidth || els.canvas.width); }

function drawCrosshair(ctx, W, H) {
  const s = 12 * pixelScale();
  ctx.save();
  ctx.strokeStyle = state.calibrating ? "#00e5ff" : "rgba(255,255,255,0.7)";
  ctx.lineWidth = s / 6;
  ctx.beginPath();
  ctx.moveTo(W / 2 - s, H / 2); ctx.lineTo(W / 2 + s, H / 2);
  ctx.moveTo(W / 2, H / 2 - s); ctx.lineTo(W / 2, H / 2 + s);
  ctx.stroke();
  ctx.restore();
}

// Outlined text next to a marker: on its right, or on its left when it would be cut off.
function drawLabel(ctx, text, x, y, gap, fontPx, color, W) {
  ctx.font = `bold ${fontPx}px system-ui, sans-serif`;
  const w = ctx.measureText(text).width;
  let tx = x + gap;
  if (tx + w > W) tx = Math.max(x - gap - w, 4);
  ctx.lineWidth = fontPx / 5;
  ctx.lineJoin = "round";
  ctx.strokeStyle = "rgba(0,0,0,0.8)";
  ctx.fillStyle = color;
  ctx.strokeText(text, tx, y + fontPx / 3);
  ctx.fillText(text, tx, y + fontPx / 3);
}

function drawBeacon(ctx, x, y, label, W, dimmed) {
  const r = 10 * pixelScale();
  ctx.save();
  ctx.globalAlpha = dimmed ? 0.6 : 1;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = "#FF0000";
  ctx.fill();
  ctx.lineWidth = r / 5;
  ctx.strokeStyle = "#FFFFFF";
  ctx.stroke();
  drawLabel(ctx, label, x, y, r * 1.5, r * 1.5, "#FFFFFF", W);
  ctx.restore();
}

// Ring with a text label, used for saved landmarks and the pending top.
function drawRing(ctx, x, y, text, color, W) {
  const r = 12 * pixelScale();
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.lineWidth = r / 5;
  ctx.strokeStyle = color;
  ctx.stroke();
  drawLabel(ctx, text, x, y, r * 1.3, r * 1.2, color, W);
  ctx.restore();
}

// Each saved landmark at its position under the current calibration. If the calibration is
// consistent, every ring sits on its spot as the phone is panned.
function drawLandmarks(ctx, W, H) {
  state.profile.landmarks.forEach((q, i) => {
    const gd = groundDiffFor(q.ground); // seen from where the user is now
    const p = locate(W, H, { lat: q.tLat, lon: q.tLon }, (gd === null ? q.groundDiffM : gd) + state.fit.heights[i]);
    if (p.inFrame) drawRing(ctx, p.x, p.y, `${i + 1} ${shortName(q)}`, "#00e5ff", W);
  });
}

// The measured top, drawn at the height the user is confirming.
function drawPending(ctx, W, H) {
  const { point, fit, bh } = state.pending;
  const p = locate(W, H, { lat: point.tLat, lon: point.tLon }, point.groundDiffM + bh, fit);
  if (p.inFrame) drawRing(ctx, p.x, p.y, `${Math.round(bh)} m`, "#ffb300", W);
}

// ---------- calibration: tap known landmarks ----------
// Each tap pairs a known bearing with a spot on the picture. A base also has a known height, from
// terrain data; the height of a top is measured from the tap unless the user knows it.
// geo.js fitCalibration() finds the heading, tilt and field of view that fit all of them.

function describeFit(fit) {
  const n = fit.count;
  let text = `Calibrated with ${n} landmark${n > 1 ? "s" : ""}: heading ${signed(fit.headingOffset)}, tilt ${signed(fit.pitchOffset)}, field of view ${fit.fovH.toFixed(0)}°`;
  text += fit.fovSigma > FOV_SIGMA_GOOD
    ? " (mostly assumed: to measure it, tap landmarks near the left and right edges of the picture)."
    : ` ±${fit.fovSigma.toFixed(0)}°.`;
  if (fit.sessionCount < n) text += ` The compass correction comes from the latest ${fit.sessionCount}; older ones only refine the lens and tilt.`;
  const worst = Math.max(...fit.residuals);
  if (worst > CAL_RESIDUAL_WARN) {
    const q = state.profile.landmarks[fit.residuals.indexOf(worst)];
    text += ` "${shortName(q)}" does not agree with the others (${worst.toFixed(0)}°). If it was a wrong tap, remove it in Settings.`;
  }
  return text;
}

els.canvas.addEventListener("click", (e) => {
  if (!state.calibrating || !state.calTarget) return;
  const W = els.canvas.width, H = els.canvas.height;
  const rect = els.canvas.getBoundingClientRect();
  const a = rawAim();
  if (!a.sensorOn) {
    els.calHint.textContent = "The compass has no data right now. Move the phone and tap again.";
    return;
  }
  const target = state.calTarget;
  const isTop = state.calKind === "top";
  const hasTerrain = groundDiffFor(target.ground) !== null;
  const point = {
    name: target.name, tLat: target.lat, tLon: target.lon,
    ground: target.ground, groundDiffM: groundDiffOrFlat(target.ground),
    bh: isTop || !hasTerrain ? null : 0, // height above its ground; null = unknown
    uLat: state.user.lat, uLon: state.user.lon, t: Date.now(),
    rawH: a.heading, rawP: a.pitch,
    dx: (e.clientX - rect.left) / rect.width - 0.5,  // + = right of centre, as a fraction of width
    dy: 0.5 - (e.clientY - rect.top) / rect.height,  // + = above centre, as a fraction of height
    aspect: H / W,
  };
  state.calibrating = false;

  if (!isTop || !hasTerrain) {
    saveLandmark(point, hasTerrain ? "" : "No terrain data right now, so only the direction was used. ");
    return;
  }
  // Top: show the height measured from the tap; the user can correct it if they know better.
  const fit = fitCalibration([...state.profile.landmarks, point], state.profile.fovGuess);
  const bh = fit.heights[fit.heights.length - 1];
  state.pending = { point, fit, bh, adjusted: false };
  els.pendHeight.min = Math.min(-20, Math.floor(bh));
  els.pendHeight.max = Math.max(300, Math.ceil(bh));
  els.pendHeight.value = Math.round(bh);
  els.pendOut.textContent = Math.round(bh);
  els.calHint.textContent = bh < -5 || bh > 300
    ? `The tap gives a height of ${Math.round(bh)} m, which is unusual. Check that you tapped the right spot.` : "";
  renderSteps();
  els.pendPanel.scrollIntoView({ block: "nearest" });
});

function saveLandmark(point, note) {
  const p = state.profile;
  p.landmarks = [...p.landmarks, point];
  p.calLat = point.uLat;
  p.calLon = point.uLon;
  p.calAt = point.t;
  cancelCalibration();
  refit();
  saveProfile();
  els.calHint.textContent = note + describeFit(state.fit);
  renderSteps();
}

function removeLandmark(i) {
  const p = state.profile;
  p.landmarks = p.landmarks.filter((q, j) => j !== i);
  const last = p.landmarks[p.landmarks.length - 1];
  p.calLat = last ? last.uLat : null;
  p.calLon = last ? last.uLon : null;
  p.calAt = last && last.t ? last.t : null;
  if (!last) { p.headingOffset = 0; p.pitchOffset = 0; }
  cancelCalibration();
  refit();
  saveProfile();
  els.calHint.textContent = `Landmark removed. ${state.fit ? describeFit(state.fit) : "No calibration left."}`;
  renderSteps();
}

els.pendHeight.addEventListener("input", () => {
  if (!state.pending) return;
  state.pending.bh = parseFloat(els.pendHeight.value);
  state.pending.adjusted = true;
  els.pendOut.textContent = els.pendHeight.value;
});

els.pendSave.addEventListener("click", () => {
  const pend = state.pending;
  if (!pend) return;
  // Only a height set by the user counts as known. A measured one stays unknown, so it follows
  // the calibration as more landmarks are added.
  saveLandmark({ ...pend.point, bh: pend.adjusted ? pend.bh : null }, "");
});

els.pendDiscard.addEventListener("click", () => {
  cancelCalibration();
  els.calHint.textContent = "Landmark discarded.";
  renderSteps();
});

els.showLandmarks.addEventListener("click", () => {
  state.showLandmarks = !state.showLandmarks;
  els.showLandmarks.textContent = state.showLandmarks ? "Hide landmarks" : "Show landmarks";
});

// ---------- settings ----------

els.fov.addEventListener("input", () => {
  els.fovOut.textContent = els.fov.value;
  state.profile.fovGuess = parseFloat(els.fov.value);
  refit();
  saveProfile();
});

// Not saved: it depends on where the user is standing.
els.eye.addEventListener("input", () => {
  const v = parseFloat(els.eye.value);
  if (v >= 0) state.eyeHeight = v;
});

els.height.addEventListener("input", () => {
  state.heightDiffM = parseFloat(els.height.value);
  els.heightOut.textContent = els.height.value;
});

els.resetCal.addEventListener("click", () => {
  state.profile = { ...defaultProfile(), fovGuess: state.profile.fovGuess };
  refit();
  cancelCalibration();
  saveProfile();
  els.calHint.textContent = "Calibration reset for this camera.";
  renderSteps();
});

// ---------- start ----------

(async function init() {
  state.device = await detectDevice();
  try {
    state.cameraId = localStorage.getItem("beacon:camera") || null;
    // Calibrations saved before cameras were distinguished move to the default key.
    const legacy = localStorage.getItem(`beacon:cal:${state.device}`);
    if (legacy !== null && localStorage.getItem(profileKeyFor(null)) === null) {
      localStorage.setItem(profileKeyFor(null), legacy);
    }
    localStorage.removeItem(`beacon:cal:${state.device}`);
  } catch { /* storage unavailable */ }
  loadProfile();
  renderCalInfo();
  renderSteps();
  renderCandidates();
  requestAnimationFrame(frame);
  // GPS may stay silent while the user stands still, so failed terrain lookups need their own clock.
  setInterval(refreshTerrain, GROUND_RETRY_MS / 2);
  document.body.dataset.ready = "1"; // index.html shows a notice if this never happens
})();
