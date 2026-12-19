// Pure geometry helpers: no DOM, no browser APIs. Safe to test in isolation.

const R = 6371000; // mean Earth radius, metres
const REFRACTION_K = 0.13; // standard atmospheric refraction coefficient
const toRad = (d) => (d * Math.PI) / 180;
const toDeg = (r) => (r * 180) / Math.PI;

// Great-circle distance (haversine), metres.
export function distanceM(lat1, lon1, lat2, lon2) {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Initial (forward azimuth) bearing from point 1 to point 2, degrees clockwise from true north, 0..360.
export function bearingDeg(lat1, lon1, lat2, lon2) {
  const φ1 = toRad(lat1);
  const φ2 = toRad(lat2);
  const Δλ = toRad(lon2 - lon1);
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

// Normalise an angle difference to [-180, 180).
export function wrap180(angle) {
  return ((((angle + 180) % 360) + 360) % 360) - 180;
}

// Direction the back camera is pointing, in an East/North/Up frame, from the W3C
// DeviceOrientation Euler angles (alpha about Z, beta about X, gamma about Y).
// The back camera looks along the device's -Z axis.
export function cameraVector(alphaDeg, betaDeg, gammaDeg) {
  const a = toRad(alphaDeg), b = toRad(betaDeg), g = toRad(gammaDeg);
  return {
    east: -Math.sin(g) * Math.cos(a) - Math.cos(g) * Math.sin(b) * Math.sin(a),
    north: -Math.sin(g) * Math.sin(a) + Math.cos(g) * Math.sin(b) * Math.cos(a),
    up: -Math.cos(g) * Math.cos(b),
  };
}

// Compass heading (0 = north, clockwise) and pitch (0 = horizon, + = up) of a direction vector.
export function vectorToAim(v) {
  return {
    heading: (toDeg(Math.atan2(v.east, v.north)) + 360) % 360,
    pitch: toDeg(Math.atan2(v.up, Math.hypot(v.east, v.north))),
  };
}

// Exponential smoothing of direction vectors (avoids heading wrap-around problems).
export function blendVector(prev, next, k) {
  if (!prev) return next;
  const e = prev.east + k * (next.east - prev.east);
  const n = prev.north + k * (next.north - prev.north);
  const u = prev.up + k * (next.up - prev.up);
  const len = Math.hypot(e, n, u) || 1;
  return { east: e / len, north: n / len, up: u / len };
}

// Angle above horizon to a point at ground distance distM and height heightDiffM above the
// observer's eye, minus Earth curvature and refraction (full spec §6.2.2, k = 0.13).
export function elevationDeg(distM, heightDiffM) {
  const curvatureDeg = toDeg((distM / (2 * R)) * (1 - REFRACTION_K));
  return toDeg(Math.atan2(heightDiffM, distM)) - curvatureDeg;
}

// Inverse of elevationDeg: the height difference that gives elevation angle elevDeg at distM.
export function heightForElevation(distM, elevDeg) {
  const curvatureDeg = toDeg((distM / (2 * R)) * (1 - REFRACTION_K));
  return distM * Math.tan(toRad(elevDeg + curvatureDeg));
}

// ---------- camera model ----------
// Pinhole (rectilinear) camera held level: a point seen at angle t from the optical axis lands
// at tan(t), not at a distance proportional to t. Screen positions are fractions of the image:
//   dx = offset from centre / width  (+ = right),  dy = offset from centre / height (+ = up)
// aspect = height / width.

// Where a direction lands on the picture. dAz = direction's azimuth minus the camera heading.
// forward <= 0 means the direction is behind the camera.
export function directionToScreen(dAzDeg, elevDeg, pitchDeg, fovHDeg, aspect) {
  const a = toRad(dAzDeg), e = toRad(elevDeg), p = toRad(pitchDeg);
  const right = Math.cos(e) * Math.sin(a);
  const ahead = Math.cos(e) * Math.cos(a);
  const z = Math.sin(e);
  const forward = ahead * Math.cos(p) + z * Math.sin(p);
  const up = z * Math.cos(p) - ahead * Math.sin(p);
  const k = 2 * Math.tan(toRad(fovHDeg) / 2); // picture width at distance 1
  return { forward, right, up, dx: right / forward / k, dy: up / forward / k / aspect };
}

// Inverse: the azimuth (relative to the camera heading) and elevation of a spot on the picture.
export function screenToDirection(dx, dy, pitchDeg, fovHDeg, aspect) {
  const p = toRad(pitchDeg);
  const k = 2 * Math.tan(toRad(fovHDeg) / 2);
  const right = dx * k, up = dy * aspect * k;
  const ahead = Math.cos(p) - up * Math.sin(p);
  const z = Math.sin(p) + up * Math.cos(p);
  return { dAz: toDeg(Math.atan2(right, ahead)), elev: toDeg(Math.atan2(z, Math.hypot(right, ahead))) };
}

// Projection of a target onto the picture.
//   headingDeg : camera azimuth, true north = 0, clockwise positive
//   pitchDeg   : camera tilt, 0 = horizon, positive = looking up
//   heightDiffM: target height minus observer eye height (metres)
// x, y are only meaningful when inFrame; edgeX, edgeY is where the picture's edge meets the
// line from the centre towards an off-screen target.
export function project({ user, target, heightDiffM, headingDeg, pitchDeg, fovHDeg, width, height }) {
  const dist = distanceM(user.lat, user.lon, target.lat, target.lon);
  const bearing = bearingDeg(user.lat, user.lon, target.lat, target.lon);
  const dTheta = wrap180(bearing - headingDeg);
  const elev = elevationDeg(dist, heightDiffM);
  const dPhi = elev - pitchDeg;

  const s = directionToScreen(dTheta, elev, pitchDeg, fovHDeg, height / width);
  const x = width / 2 + s.dx * width;
  const y = height / 2 - s.dy * height;
  const inFrame = s.forward > 0 && x >= 0 && x <= width && y >= 0 && y <= height;

  const scale = Math.min(
    width / 2 / Math.max(Math.abs(s.right), 1e-9),
    height / 2 / Math.max(Math.abs(s.up), 1e-9)
  );
  const edgeX = width / 2 + s.right * scale;
  const edgeY = height / 2 - s.up * scale;
  return { dist, bearing, dTheta, elev, dPhi, x, y, inFrame, edgeX, edgeY };
}

// ---------- calibration ----------
// Expected errors (one standard deviation). They decide how much each tap counts against the
// others and against what is already known about phones.
const SIGMA_HEADING = 2.5;  // compass noise and tap precision, degrees
const SIGMA_POSITION = 12;  // GPS error plus map point vs. the spot actually tapped, metres
const SIGMA_PITCH = 1;      // tilt noise and tap precision, degrees
const SIGMA_TERRAIN = 8;    // terrain data error, metres
const SIGMA_PITCH_BIAS = 2; // tilt comes from gravity, so a large tilt bias is unlikely, degrees
const SIGMA_FOV = 12;       // how far the lens may be from the assumed field of view, degrees
const FOV_MIN = 25, FOV_MAX = 125;

// Compass bias drifts (nearby metal, re-calibration by the phone), while the lens does not change.
// Taps closer together than this share one heading offset; older taps still inform FOV and tilt.
const SESSION_GAP_MS = 30 * 60 * 1000;
const SESSION_GAP_M = 2000;

function sessionsOf(points) {
  let id = 0;
  return points.map((q, i) => {
    const prev = points[i - 1];
    if (prev && ((q.t || 0) - (prev.t || 0) > SESSION_GAP_MS ||
        distanceM(prev.uLat, prev.uLon, q.uLat, q.uLon) > SESSION_GAP_M)) id++;
    return id;
  });
}

// Calibration from landmarks the user can see and has tapped, oldest first.
// Each point:
//   uLat, uLon : user position when tapped;   t : time of the tap (ms)
//   tLat, tLon : landmark position (map)
//   groundDiffM: ground height at the landmark minus eye height at the user (metres)
//   bh         : height of the tapped spot above the landmark's ground (m), or null if unknown
//   rawH, rawP : sensor aim at the tap (true heading, pitch) before any correction
//   dx, dy, aspect : tapped spot on the picture, see the camera model above
//
// Finds the FOV, pitch offset and heading offset that best explain all taps (weighted least
// squares). The FOV and pitch offset are pulled towards fovGuessDeg and 0 unless the taps say
// otherwise, so landmarks tapped near the centre, which carry no FOV information, cannot
// produce a wild FOV. Spots of unknown height do not influence the pitch offset.
//
// Returns null without points, else { fovH, fovSigma, headingOffset, pitchOffset, count,
// sessionCount, residuals, heights }. headingOffset is that of the latest session.
// residuals[i] is how far point i is from the fit (degrees), heights[i] its height above ground.
export function fitCalibration(points, fovGuessDeg) {
  if (!points.length) return null;
  const session = sessionsOf(points);
  const last = session[session.length - 1];
  const obs = points.map((q, i) => {
    const dist = Math.max(distanceM(q.uLat, q.uLon, q.tLat, q.tLon), 1);
    const known = q.bh !== null && q.bh !== undefined;
    const posErr = toDeg(Math.atan(SIGMA_POSITION / dist));
    const terrainErr = toDeg(Math.atan(SIGMA_TERRAIN / dist));
    return {
      q, dist, known, session: session[i],
      D: wrap180(bearingDeg(q.uLat, q.uLon, q.tLat, q.tLon) - q.rawH),
      E: known ? elevationDeg(dist, q.groundDiffM + q.bh) : null,
      wH: 1 / (SIGMA_HEADING ** 2 + posErr ** 2),
      wP: known ? 1 / (SIGMA_PITCH ** 2 + terrainErr ** 2) : 0,
    };
  });

  function solve(fov) {
    let pitchOffset = 0, rays;
    for (let iter = 0; iter < 5; iter++) {
      rays = obs.map((o) => screenToDirection(o.q.dx, o.q.dy, o.q.rawP + pitchOffset, fov, o.q.aspect));
      let num = -pitchOffset / SIGMA_PITCH_BIAS ** 2, den = 1 / SIGMA_PITCH_BIAS ** 2;
      obs.forEach((o, i) => { if (o.known) { num += o.wP * (o.E - rays[i].elev); den += o.wP; } });
      pitchOffset += num / den;
    }
    const heading = [];
    for (let s = 0; s <= last; s++) {
      let ref = null, sw = 0, sh = 0; // average around one value to avoid the 180° wrap
      obs.forEach((o, i) => {
        if (o.session !== s) return;
        const h = wrap180(o.D - rays[i].dAz);
        if (ref === null) ref = h;
        sw += o.wH; sh += o.wH * wrap180(h - ref);
      });
      heading.push(wrap180(ref + sh / sw));
    }
    let cost = ((fov - fovGuessDeg) / SIGMA_FOV) ** 2 + (pitchOffset / SIGMA_PITCH_BIAS) ** 2;
    const residuals = obs.map((o, i) => {
      const rH = wrap180(o.D - rays[i].dAz - heading[o.session]);
      const rP = o.known ? o.E - rays[i].elev : 0;
      cost += o.wH * rH * rH + o.wP * rP * rP;
      return Math.hypot(rH, rP);
    });
    return { fov, cost, pitchOffset, heading, rays, residuals };
  }

  let best = solve(FOV_MIN);
  for (let f = FOV_MIN + 1; f <= FOV_MAX; f++) { const r = solve(f); if (r.cost < best.cost) best = r; }
  for (let f = best.fov - 1, end = best.fov + 1; f <= end; f += 0.05) { const r = solve(f); if (r.cost < best.cost) best = r; }

  // Uncertainty of the FOV from how sharply the cost rises around the best value.
  const bend = solve(best.fov + 2).cost + solve(best.fov - 2).cost - 2 * best.cost;
  const fovSigma = bend > 0 ? Math.min(SIGMA_FOV, Math.sqrt(8 / bend)) : SIGMA_FOV;

  return {
    fovH: best.fov, fovSigma,
    headingOffset: best.heading[last], pitchOffset: best.pitchOffset,
    count: points.length, sessionCount: session.filter((s) => s === last).length,
    residuals: best.residuals,
    heights: obs.map((o, i) => (o.known ? o.q.bh : heightForElevation(o.dist, best.rays[i].elev) - o.q.groundDiffM)),
  };
}
