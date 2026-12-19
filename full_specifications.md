# Beacon Finder — Specification (Live Overlay)
**Version:** 2.1-Live
**Status:** Describes the app as built. Parts that are specified but not built are marked **Not built**.
**Last Updated:** 2026-12-19

---

## Table of Contents

1. [Overview](#1-overview)
2. [User Flow](#2-user-flow)
3. [Data Acquisition](#3-data-acquisition)
4. [Target Resolution](#4-target-resolution)
5. [Calibration](#5-calibration)
6. [Geospatial Computation](#6-geospatial-computation)
7. [Visibility Filtering](#7-visibility-filtering)
8. [Pixel Mapping & Render](#8-pixel-mapping--render)
9. [Infrastructure](#9-infrastructure)
10. [Known Limitations](#10-known-limitations)
11. [Out of Scope](#11-out-of-scope)
12. [Open Issues](#12-open-issues)

---

## 1. Overview

**Beacon Finder** is a web application that draws a waypoint (a red dot with a label) on the live camera picture, in the exact direction of a named target, even when the target is hidden by buildings, terrain or distance.

> **Named Target + Live Camera + Sensor Data → Geospatial Computation → Live Overlay**

There is no photo capture: the overlay runs continuously on the latest camera frame, position and orientation.

---

## 2. User Flow

The app is a three-step page: target, access, live.

1. **Target.** The user types a name or address. Matches appear below while typing, and the user picks one (§4.1). If the search fails, the error is shown and the user can retry.
2. **Access.** The user allows camera, location and motion. Camera and location are required.
3. **Live.** On every frame the picture is drawn to a canvas, the aim is computed from the sensors and the saved calibration (§5), and the beacon is drawn (§6 to §8).
   - The target can be changed in a sheet over the live view.
   - **Full screen** makes the camera fill the screen, with the buttons on top of it. On iPhone, which has no Fullscreen API, the camera fills the browser window.
   - The screen is kept on where the browser allows it.
4. **Calibration (optional).** The user taps landmarks they can see (§5).

The overlay works in landscape only. In portrait it asks the user to rotate the phone.

---

## 3. Data Acquisition

### 3.1 Inputs

| Field | Source | If unavailable |
|:------|:-------|:---------------|
| **GPS Lat/Lon** | `Geolocation API`, watched continuously | Live view cannot start (manual map picker: **Not built**) |
| **User elevation** ($h_u$) | Terrain height at the user's position (§4.2) + height above ground, 1.6 m unless the user changes it | Flat land is assumed, with a warning |
| **True heading** | Device orientation + declination (§3.2) | Message in the live view (manual slider: **Not built**) |
| **Pitch** | Device orientation | As above |
| **Roll** | Not used: the phone is assumed level (owner's decision) | — |
| **FOV** | Assumed value, corrected by calibration (§3.4) | — |
| **Picture size** ($W \times H$) | Video stream; 1280×720 is requested | — |

GPS altitude is not used. Browsers usually report it above the WGS84 ellipsoid rather than above sea level (a difference of about 48 m in Rome), and its error is larger than that of terrain data.

When GPS error is more than 10% of the distance to the target, the live view shows it.

### 3.2 Magnetic Declination

$$True\ Heading = Magnetic\ Heading + Declination(\phi, \lambda)$$

Computed offline with the bundled WMM2025 model (`vendor/declination.js`, valid until November 2029). Without it, heading errors reach ±20° in some regions.

### 3.3 Browser Constraints

HTTPS and user permission are required.
- **Android:** `deviceorientationabsolute`.
- **iOS:** `DeviceOrientationEvent.requestPermission()` from a user gesture; heading is `360 − webkitCompassHeading`.

### 3.4 Camera and Field of View

Browsers do not expose the field of view, so it starts from an assumed 70°, adjustable from 30° to 120° in Settings (about 70° for a normal phone camera, 110° for an ultra-wide, 30° for a telephoto). Landmarks then correct it (§5).

The user can choose the camera in Settings. Each camera keeps its own calibration. A camera that is cut off is reopened automatically.

---

## 4. Target Resolution

### 4.1 Geocoding
- **While typing:** Photon, from 3 characters, 300 ms after the last keystroke. A newer search cancels the previous one.
- **Search button or Enter:** Nominatim, then Photon if there is no result. Nominatim's usage policy forbids searching on every keystroke.

Once the position is known, nearby places come first and each result shows its distance. The position is rounded to about 1 km before it is sent.

### 4.2 Elevation
Terrain height comes from Open-Meteo (Copernicus DEM, 90 m grid), for the target, the user and calibration landmarks. Failed lookups are retried. Until one succeeds, the app assumes flat land and shows *"Target elevation unavailable: vertical accuracy reduced."*

The beacon points at the base of the target. A slider in Settings raises it by the target's height above ground. It returns to 0 with each new target.

### 4.3 Caching
Terrain heights are stored permanently in the browser. Search results are not cached. There is no server.

---

## 5. Calibration

Optional. It corrects the phone's compass bias, the tilt, and the assumed field of view.

1. The user searches for a place they can see, and says whether they will tap its **top** or its **base**.
2. They tap it on the picture.
3. For a top, the app shows the height it measures from the tap. The user changes it only if they know the real height.

### 5.1 Fit
`fitCalibration` (`geo.js`) finds the heading offset, pitch offset and $FOV_H$ that best explain all taps, by weighted least squares with the projection of §8.1:

- Each tap counts according to its expected error: compass noise, plus GPS and map error, which matter more for near landmarks. Terrain error is added for bases.
- The FOV is pulled towards the assumed value (σ = 12°) and the pitch offset towards 0 (σ = 2°). One landmark is therefore enough to correct the compass, and landmarks near the centre of the picture, which say little about the FOV, cannot distort it. Landmarks near the left and right edges measure it.
- A spot of unknown height does not affect the pitch offset.
- **Sessions:** compass bias changes over time, the lens does not. Taps more than 30 minutes or 2 km apart get separate heading offsets. The latest one is used; older landmarks still inform the FOV and pitch.

### 5.2 Checking and Maintenance
- **Show landmarks** draws a ring on each saved landmark.
- Settings lists the landmarks with their disagreement in degrees. Each can be removed. One that is off by more than 5° is named as a probable wrong tap.
- The app suggests a fresh landmark when the calibration is older than 24 hours or was made more than 50 km away.
- Calibration is saved in the browser, per device and camera.

### 5.3 Manual Mode — **Not built**
Earlier drafts required heading and pitch sliders and a map picker for when a sensor or a permission is missing. Today the live view explains what is missing instead.

---

## 6. Geospatial Computation

### 6.1 Bearing and Distance
Haversine distance and initial great-circle bearing on a sphere ($R = 6{,}371{,}000$ m). Compared with Vincenty's ellipsoidal formulae, the bearing differs by at most about 0.2°, well below compass error.

$$\Delta\theta = \theta_{target} - \theta_{camera}, \text{ normalized to } [-180°, 180°]$$

### 6.2 Elevation Angle
$$\phi = \arctan\!\left(\frac{h_t - h_u}{d_{chord}}\right) - \frac{d}{2R}(1 - k) \qquad d_{chord} = 2R \sin\!\left(\frac{d}{2R}\right) \qquad k = 0.13$$

The second term accounts for Earth curvature and atmospheric refraction.

---

## 7. Visibility Filtering

1. **In the picture:** the projected point (§8.1) is in front of the camera and inside the frame.
   *Otherwise:* the beacon is pinned to the edge of the picture, towards the target, with turn and tilt hints in degrees.
2. **Distance:** $d \leq 70$ km (owner's decision).
   *Otherwise:* a message states the limit and no beacon is drawn.

---

## 8. Pixel Mapping & Render

### 8.1 Projection
Pinhole (rectilinear) camera, held level, with pitch $P$. A lens maps an angle to its tangent, so pixels per degree are not constant.

$$x = \cos\phi\,\sin\Delta\theta \qquad a = \cos\phi\,\cos\Delta\theta \qquad z = \sin\phi$$
$$forward = a\cos P + z\sin P \qquad up = z\cos P - a\sin P \qquad f = \frac{W/2}{\tan(FOV_H/2)}$$
$$X = \frac{W}{2} + f\,\frac{x}{forward} \qquad Y = \frac{H}{2} - f\,\frac{up}{forward}$$

### 8.2 Rendering
Sizes are in screen pixels, whatever the video resolution.
- **Beacon:** 20 px dot, `#FF0000`, 2 px white stroke. Dimmed when pinned to the edge.
- **Label:** target name and distance (km, 1 decimal), moved to the left of the dot when it would be cut off.
- **Target line** above the picture: name and ground elevation above sea level.

---

## 9. Infrastructure

- Static files with no build step, on GitHub Pages. No server, accounts or keys.
- All local scripts are loaded with the same `?v=` number. Raise it in `index.html` and `app.js` with every release, so browsers do not mix old and new files.
- External services: Photon, Nominatim, Open-Meteo. They receive searches, the places picked and the user's position. The page says so and credits OpenStreetMap. The camera picture never leaves the device.
- Tests: `node --test`.

---

## 10. Known Limitations
- **L1:** No terrain or building occlusion: the beacon does not say whether the target is hidden.
- **L2:** Terrain elevation is not structure height. The 90 m grid also smooths steep ground and partly includes buildings and trees.
- **L3:** No lens distortion correction. Ultra-wide cameras are less accurate near the edges.
- **L4:** Roll is not corrected; the phone must be held level.

---

## 11. Out of Scope
- Multiple waypoints.
- Photo capture, gallery uploads, and export of the overlay.

---

## 12. Open Issues
- **I1:** Compass drift within a session. Smoothing hides jitter; only a fresh landmark corrects drift.
- **I2:** Photon, Nominatim and Open-Meteo are free services with fair-use limits. Heavy use would need a paid plan or self-hosting.
- **I3:** iOS heading is unverified on a device, especially in landscape.
- **I4:** The sensor heading is assumed to be magnetic north. Not yet verified per device.
- **I5:** Manual mode (§5.3) is not built. Decide whether it is still wanted.
