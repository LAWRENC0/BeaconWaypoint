// Run with: node --test
// Taps are simulated here with an independent 3D camera, not with the code under test.
import test from "node:test";
import assert from "node:assert/strict";
import {
  bearingDeg, distanceM, elevationDeg, heightForElevation, wrap180, cameraVector, vectorToAim,
  directionToScreen, screenToDirection, project, fitCalibration,
} from "../geo.js";
import { declinationDeg } from "../vendor/declination.js";

const rad = Math.PI / 180;
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ""} got ${a}, expected ${b} ±${tol}`);
const USER = { lat: 41.9, lon: 12.5 };
const ASPECT = 9 / 16;

function placeAt(bearing, dist) {
  return { lat: USER.lat + (dist * Math.cos(bearing * rad)) / 111195, lon: USER.lon + (dist * Math.sin(bearing * rad)) / (111195 * Math.cos(USER.lat * rad)) };
}

// Simple repeatable noise, so a failure can be reproduced.
function makeNoise(seed) {
  let s = seed;
  const u = () => { s = (s * 1664525 + 1013904223) % 4294967296; return (s + 0.5) / 4294967296; };
  return (sigma) => sigma * Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u());
}

// What a level phone records when its user taps a landmark. aimRight / aimUp: how far the phone
// points to the right of / above the landmark.
function tap({ bearing, dist = 2000, groundDiffM = 0, height = 0, aimRight = 0, aimUp = 0, fov = 70, h0 = 12, p0 = 0, noise = 0, t = 0, known = true }) {
  const place = placeAt(bearing, dist);
  const B = bearingDeg(USER.lat, USER.lon, place.lat, place.lon);
  const d = distanceM(USER.lat, USER.lon, place.lat, place.lon);
  const E = elevationDeg(d, groundDiffM + height) * rad;
  const H = (B + aimRight) * rad, P = E + aimUp * rad;
  const v = [Math.cos(E) * Math.sin(B * rad), Math.cos(E) * Math.cos(B * rad), Math.sin(E)];
  const fwd = [Math.cos(P) * Math.sin(H), Math.cos(P) * Math.cos(H), Math.sin(P)];
  const right = [Math.cos(H), -Math.sin(H), 0];
  const up = [-Math.sin(P) * Math.sin(H), -Math.sin(P) * Math.cos(H), Math.cos(P)];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const k = 2 * Math.tan((fov / 2) * rad);
  return {
    uLat: USER.lat, uLon: USER.lon, tLat: place.lat, tLon: place.lon, groundDiffM, bh: known ? height : null, t,
    rawH: H / rad - h0 + noise, rawP: P / rad - p0,
    dx: dot(v, right) / dot(v, fwd) / k, dy: dot(v, up) / dot(v, fwd) / k / ASPECT, aspect: ASPECT,
  };
}

test("distance and bearing", () => {
  near(distanceM(41.8902, 12.4922, 48.8584, 2.2945), 1108000, 5000, "Rome to Paris");
  near(bearingDeg(45, 9, 46, 9), 0, 0.01);
  near(bearingDeg(0, 0, 0, 1), 90, 0.01);
  assert.equal(wrap180(350 - 10), -20);
});

test("sensor angles to aim", () => {
  const aim = (a, b, g) => vectorToAim(cameraVector(a, b, g));
  near(wrap180(aim(0, 90, 0).heading), 0, 1e-6, "upright, north");
  near(aim(270, 90, 0).heading, 90, 1e-6, "upright, east");
  near(aim(0, 0, 0).pitch, -90, 1e-6, "flat on a table looks down");
  near(aim(0, 100, 0).pitch, 10, 1e-6, "tilted back looks up");
  near(aim(0, 0, -90).heading, 90, 1e-6, "landscape");
});

test("declination matches published values", () => {
  const d = new Date("2026-01-01");
  near(declinationDeg(47.6, -122.3, d), 14.9, 0.5, "Seattle");
  near(declinationDeg(40.7, -74, d), -12.5, 0.5, "New York");
});

test("height and elevation angle are inverses", () => {
  near(heightForElevation(5000, elevationDeg(5000, 120)), 120, 1e-6);
  near(elevationDeg(70000, 0), -0.274, 0.005, "curvature drop at 70 km");
});

test("projection: centre, edges, behind", () => {
  const base = { user: USER, heightDiffM: 0, pitchDeg: 0, fovHDeg: 70, width: 1600, height: 900 };
  const at = (bearing, headingDeg, extra = {}) => project({ ...base, target: placeAt(bearing, 2000), headingDeg, ...extra });
  near(at(90, 90).x, 800, 2);
  near(at(125, 90).x, 1600, 3, "half the FOV lands on the edge");
  near(at(107.5, 90).x, 800 + 800 * Math.tan(17.5 * rad) / Math.tan(35 * rad), 3, "rectilinear, not linear");
  assert.equal(at(130, 90).inFrame, false);
  assert.equal(at(270, 90).inFrame, false, "behind the camera");
  near(at(180, 90).edgeX, 1600, 1e-6, "off-screen to the right is pinned right");
  near(at(0, 90).edgeX, 0, 1e-6, "off-screen to the left is pinned left");
  near(at(90, 90, { pitchDeg: -60 }).edgeY, 0, 1e-6, "target above is pinned to the top");
});

test("screen and direction are inverses, also when looking up", () => {
  for (const pitch of [-20, 0, 25]) for (const az of [-28, 5, 30]) for (const el of [pitch - 12, pitch + 10]) {
    const s = directionToScreen(az, el, pitch, 70, ASPECT);
    const r = screenToDirection(s.dx, s.dy, pitch, 70, ASPECT);
    near(r.dAz, az, 1e-9); near(r.elev, el, 1e-9);
  }
});

test("no landmarks, no calibration", () => assert.equal(fitCalibration([], 70), null));

test("one centred landmark corrects a very wrong compass", () => {
  const f = fitCalibration([tap({ bearing: 40, h0: -150 })], 70);
  near(f.headingOffset, -150, 0.1); near(f.fovH, 70, 0.1); near(f.pitchOffset, 0, 0.1);
});

test("landmarks tapped near the centre keep the assumed FOV and find the heading", () => {
  const n = makeNoise(1);
  const fovErr = [], headErr = [];
  for (let i = 0; i < 300; i++) {
    const f = fitCalibration([-2, 1, 3].map((a, j) => tap({ bearing: 40 + 70 * j, aimRight: a, noise: n(2) })), 70);
    fovErr.push(Math.abs(f.fovH - 70)); headErr.push(Math.abs(wrap180(f.headingOffset - 12)));
  }
  const p95 = (v) => v.sort((a, b) => a - b)[Math.floor(v.length * 0.95)];
  near(p95(fovErr), 0, 6, "FOV error, 95%"); near(p95(headErr), 0, 3, "heading error, 95%");
});

test("landmarks near the edges measure an ultra-wide lens", () => {
  const pts = [-35, 35, -30, 30].map((a, j) => tap({ bearing: 30 + 80 * j, aimRight: a, fov: 100 }));
  const f = fitCalibration(pts, 70);
  near(f.fovH, 100, 5); near(f.headingOffset, 12, 0.5);
  assert.ok(f.fovSigma < 6);
});

test("distant base taps find a tilt bias; a close one with poor terrain data barely counts", () => {
  const far = [0, 90, 180, 270].map((b) => tap({ bearing: b, dist: 4000, p0: 3 }));
  near(fitCalibration(far, 70).pitchOffset, 3, 0.5);
  const close = { ...tap({ bearing: 0, dist: 80 }), groundDiffM: 10 }; // terrain data 10 m wrong
  near(fitCalibration([close], 70).pitchOffset, 0, 1);
});

test("the height of a top is measured from its tap", () => {
  const f = fitCalibration([tap({ bearing: 10, groundDiffM: -12 }), tap({ bearing: 80, dist: 1500, height: 60, known: false, aimRight: 8, aimUp: 4 })], 70);
  near(f.heights[1], 60, 1.5);
  near(fitCalibration([tap({ bearing: 80, dist: 1500, height: 60, known: false })], 70).heights[0], 60, 1, "also as the first landmark");
});

test("a new session replaces the heading offset but keeps the lens", () => {
  const day = 24 * 3600 * 1000;
  const old = [-33, 33, -33, 33].map((a, j) => tap({ bearing: 30 + 80 * j, aimRight: a, fov: 85, h0: 20, t: j * 1000 }));
  const f = fitCalibration([...old, tap({ bearing: 200, fov: 85, h0: -8, t: day })], 70);
  near(f.headingOffset, -8, 0.3); near(f.fovH, 85, 4);
  assert.equal(f.sessionCount, 1);
});

test("a wrong landmark stands out in the residuals", () => {
  const pts = [0, 1, 2, 3].map((j) => tap({ bearing: 20 + 80 * j }));
  pts[2] = { ...pts[2], rawH: pts[2].rawH + 25 };
  const r = fitCalibration(pts, 70).residuals;
  assert.equal(r.indexOf(Math.max(...r)), 2);
});
