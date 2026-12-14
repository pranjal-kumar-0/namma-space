// AR maths with no dependencies, so it runs in the browser and under node (tests/test_ar_calib.mjs).
//
// Two frames. Scan space: x, z on the floor, y up, floor at y = 0 (what nav.json and pois.json use). XR space: the
// WebXR "local-floor" reference space of one AR session, also y up with the floor at y = 0 but with an arbitrary
// origin and heading. They differ by a rotation about y and a shift in x, z, so one marker sighting fixes the link.
//
// Angles: yaw(dx, dz) = atan2(dx, dz). It is the three.js rotation.y that turns +z onto (dx, dz), and it is what
// an anchor stores as `yaw` for the way the marker faces (out of the wall, into the room).

export const yawOf = (dx, dz) => Math.atan2(dx, dz);
export const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));
const rot = (theta, x, z) => [x * Math.cos(theta) + z * Math.sin(theta), -x * Math.sin(theta) + z * Math.cos(theta)];   // three's rotation.y

export const STAND_OFF = 0.4;     // metres out from the wall that the phone is held when it scans a marker

// The viewer's horizontal heading in XR space from its pose. `fwd` and `up` are the camera's -z and +y axes in world
// coordinates. Pointing the phone near-vertically makes fwd useless, so then the top edge of the phone is used.
export function headingXR(fwd, up) {
  const h = Math.hypot(fwd[0], fwd[2]);
  if (h > 0.25) return yawOf(fwd[0], fwd[2]);
  const sign = fwd[1] < 0 ? 1 : -1;               // looking down: the top of the phone points the way you face
  return yawOf(sign * up[0], sign * up[2]);
}

// Calibrate from one viewer pose taken while standing at an anchor, pointing the phone at its marker.
//   pos: [x, y, z] viewer position in XR space, heading: its yaw in XR space (see headingXR)
//   anchor: {pos: [x, _, z], yaw} in scan space
// Returns {theta, tx, tz}: scan = R(theta) * xr + (tx, tz).
export function calibrate(pos, heading, anchor, standOff = STAND_OFF) {
  const fx = Math.sin(anchor.yaw), fz = Math.cos(anchor.yaw);                    // the marker faces this way
  const want = [anchor.pos[0] + fx * standOff, anchor.pos[2] + fz * standOff];  // where the viewer stands in the scan
  const theta = wrap(wrap(anchor.yaw + Math.PI) - heading);                      // the viewer looks at the marker: opposite its facing
  const [rx, rz] = rot(theta, pos[0], pos[2]);
  return { theta, tx: want[0] - rx, tz: want[1] - rz };
}

// Average several viewer poses [{pos: [x, y, z], heading}] taken while holding still: mean position, circular mean heading
// (so 179 and -179 degrees average to 180, not 0). Returns {pos, heading}.
export function averagePoses(samples) {
  const n = samples.length, pos = [0, 0, 0];
  let sx = 0, sz = 0;
  for (const { pos: p, heading } of samples) {
    for (let k = 0; k < 3; k++) pos[k] += p[k] / n;
    sx += Math.sin(heading); sz += Math.cos(heading);
  }
  return { pos, heading: Math.atan2(sx, sz) };
}

// ---------------------------------------------------------------- two-point landmark calibration
// The user taps two points on a known landmark (A, then B) in AR; the map has the same two points. Only x and z are used,
// so points may be [x, z] or [x, y, z]. Returns {yaw, theta, tx, tz} (theta = yaw, the name calibrate() uses, so the
// result is a calibration as it stands), or null when the XR points are too close to give a heading.
const xz = (p) => (p.length === 2 ? p : [p[0], p[2]]);
export const MIN_SPAN = 0.05;
export function solveTwoPoint(mapA, mapB, xrA, xrB) {
  const [ma, mb, xa, xb] = [mapA, mapB, xrA, xrB].map(xz);
  const d = [xb[0] - xa[0], xb[1] - xa[1]], m = [mb[0] - ma[0], mb[1] - ma[1]];
  if (Math.hypot(...d) < MIN_SPAN || Math.hypot(...m) < MIN_SPAN) return null;
  const yaw = wrap(yawOf(m[0], m[1]) - yawOf(d[0], d[1]));      // rot(yaw) turns the XR direction onto the map's
  const [rx, rz] = rot(yaw, (xa[0] + xb[0]) / 2, (xa[1] + xb[1]) / 2);
  return { yaw, theta: yaw, tx: (ma[0] + mb[0]) / 2 - rx, tz: (ma[1] + mb[1]) / 2 - rz };   // midpoints must coincide
}

// Do the two tapped points look as far apart as the landmark is on the map? Fails beyond max(0.3 m, 25 % of the map width).
export function widthCheck(mapA, mapB, xrA, xrB) {
  const [ma, mb, xa, xb] = [mapA, mapB, xrA, xrB].map(xz);
  const mapDist = Math.hypot(mb[0] - ma[0], mb[1] - ma[1]), xrDist = Math.hypot(xb[0] - xa[0], xb[1] - xa[1]);
  return { ok: Math.abs(mapDist - xrDist) <= Math.max(0.3, 0.25 * mapDist), mapDist, xrDist };
}

// Nudges to a calibration {theta, tx, tz}. Both return a new calibration.
// Turn the scan by `d` radians about the viewer's XR position [x, z]: that spot keeps its scan position. Positive turns the
// overlay clockwise seen from above.
export function nudgeRotate(cal, pivotXR, d) {
  const [sx, sz] = xrToScan(cal, pivotXR[0], pivotXR[1]), theta = wrap(cal.theta + d);
  const [rx, rz] = rot(theta, pivotXR[0], pivotXR[1]);
  return { ...cal, theta, tx: sx - rx, tz: sz - rz };
}
// Slide the overlay `fwd` metres ahead and `right` metres to the right of `headingScan`, the viewer's heading in scan space.
export function nudgeMove(cal, headingScan, fwd, right) {
  const vx = Math.sin(headingScan) * fwd - Math.cos(headingScan) * right, vz = Math.cos(headingScan) * fwd + Math.sin(headingScan) * right;
  return { ...cal, tx: cal.tx - vx, tz: cal.tz - vz };       // content moves by v in the world: scan = R(xr - w) + t, w = R(-theta) v
}

export function xrToScan(cal, x, z) {
  const [rx, rz] = rot(cal.theta, x, z);
  return [rx + cal.tx, rz + cal.tz];
}
export function scanToXr(cal, x, z) {
  const [rx, rz] = rot(-cal.theta, x - cal.tx, z - cal.tz);
  return [rx, rz];
}
export const headingToScan = (cal, h) => wrap(h + cal.theta);

// Placement of the scan-space content group inside the XR scene: position and rotation.y such that a scan point p
// lands at scanToXr(p).
export function rootPose(cal) {
  const [px, pz] = scanToXr(cal, 0, 0);
  return { x: px, z: pz, rotY: -cal.theta };
}

// Closest point of a polyline [[x, z], ...] to (x, z): {at: metres along the line, off: distance from it, seg}.
export function project(line, x, z) {
  let best = Infinity, at = 0, acc = 0, seg = 0;
  for (let i = 1; i < line.length; i++) {
    const [ax, az] = line[i - 1], [bx, bz] = line[i], dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz || 1e-9;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2));
    const d = Math.hypot(ax + dx * t - x, az + dz * t - z), len = Math.sqrt(l2);
    if (d < best) { best = d; at = acc + t * len; seg = i - 1; }
    acc += len;
  }
  return { at, off: best, seg, length: acc };
}

// The point `s` metres along a polyline, and the direction of travel there.
export function pointAt(line, s) {
  let acc = 0;
  for (let i = 1; i < line.length; i++) {
    const [ax, az] = line[i - 1], [bx, bz] = line[i], l = Math.hypot(bx - ax, bz - az);
    if (acc + l >= s || i === line.length - 1) {
      const t = l ? Math.max(0, Math.min(1, (s - acc) / l)) : 0;
      return { x: ax + (bx - ax) * t, z: az + (bz - az) * t, dir: l ? [(bx - ax) / l, (bz - az) / l] : [0, 1] };
    }
    acc += l;
  }
  return { x: line[0][0], z: line[0][1], dir: [0, 1] };
}

// Points every `spacing` metres along a polyline, each with the direction of travel: where floor chevrons go.
export function along(line, spacing = 0.5, from = 0) {
  const total = project(line, line[0][0], line[0][1]).length, out = [];
  for (let s = from + spacing / 2; s < total - 0.15; s += spacing) out.push(pointAt(line, s));
  return out;
}

// Signed angle to turn from `heading` (the yaw of the way you face) to face the direction (dx, dz).
// Positive means turn right: facing +z (yaw 0), your right hand is -x, which has yaw -90 degrees.
export const turnTo = (heading, dx, dz) => wrap(heading - yawOf(dx, dz));

// The scan's walls as drawable segments: each wall minus its openings (doorways), [{x1, z1, x2, z2, h}], skipping slivers.
// A wall is {x1, z1, x2, z2, height, openings: [[from, to], ...]} with the openings in metres along the wall.
export function wallSegments(walls, height = 2.5, minLen = 0.05) {
  const out = [];
  for (const w of walls) {
    const L = Math.hypot(w.x2 - w.x1, w.z2 - w.z1);
    if (L < minLen) continue;
    const gaps = (w.openings || []).map(([a, b]) => [Math.max(0, Math.min(a, b)), Math.min(L, Math.max(a, b))]).filter(([a, b]) => b > a).sort((p, q) => p[0] - q[0]);
    const at = (s) => [w.x1 + (w.x2 - w.x1) * s / L, w.z1 + (w.z2 - w.z1) * s / L];
    let s = 0;
    const h = Math.min(w.height || height, height);
    for (const [a, b] of [...gaps, [L, L]]) {
      if (a - s >= minLen) { const [x1, z1] = at(s), [x2, z2] = at(a); out.push({ x1, z1, x2, z2, h }); }
      s = Math.max(s, b);
    }
  }
  return out;
}
