// AR calibration maths (web/ar_math.js): a known XR pose must land on the right scan point.
// Run:  node tests/test_ar_calib.mjs
import assert from 'node:assert/strict';
import * as M from '../web/ar_math.js';

const near = (a, b, eps = 1e-9, msg = '') => assert.ok(Math.abs(a - b) < eps, `${msg} ${a} vs ${b}`);
const nearPt = (p, q, eps = 1e-9, msg = '') => { near(p[0], q[0], eps, msg + ' x'); near(p[1], q[1], eps, msg + ' z'); };

// default_model's Main door marker: at (0.741, -4.391), facing +z (into the room, yaw 0)
{
  const anchor = { pos: [0.741, 0, -4.391], yaw: 0 };
  // phone at XR (2, 1.4, 3) looking along XR -z (heading = yaw(0, -1) = pi)
  const h = M.headingXR([0, 0, -1], [0, 1, 0]);
  near(h, Math.PI);
  const cal = M.calibrate([2, 1.4, 3], h, anchor);
  nearPt(M.xrToScan(cal, 2, 3), [0.741, -4.391 + 0.4], 1e-9, 'viewer stands 0.4 m out from the marker');
  // a point 0.4 m straight ahead of the phone is the marker itself
  nearPt(M.xrToScan(cal, 2, 3 - 0.4), [0.741, -4.391], 1e-9, 'marker is straight ahead');
  nearPt(M.scanToXr(cal, 0.741, -4.391), [2, 2.6], 1e-9, 'inverse');
  near(M.headingToScan(cal, h), M.wrap(Math.PI), 1e-9, 'heading is opposite the facing');
}

// property: any pose, any anchor
let seed = 12345;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
for (let i = 0; i < 2000; i++) {
  const anchor = { pos: [rnd() * 20 - 10, 0, rnd() * 20 - 10], yaw: (rnd() - 0.5) * 2 * Math.PI };
  const pos = [rnd() * 10 - 5, 1.2 + rnd() * 0.5, rnd() * 10 - 5], heading = (rnd() - 0.5) * 2 * Math.PI;
  const cal = M.calibrate(pos, heading, anchor);
  const f = [Math.sin(anchor.yaw), Math.cos(anchor.yaw)];
  nearPt(M.xrToScan(cal, pos[0], pos[2]), [anchor.pos[0] + f[0] * 0.4, anchor.pos[2] + f[1] * 0.4], 1e-9, 'position');
  // the viewer's forward direction in the scan is -facing
  const ahead = M.xrToScan(cal, pos[0] + Math.sin(heading), pos[2] + Math.cos(heading)), here = M.xrToScan(cal, pos[0], pos[2]);
  nearPt([ahead[0] - here[0], ahead[1] - here[1]], [-f[0], -f[1]], 1e-9, 'heading');
  // round trip, and distances are preserved (rigid)
  const p = [rnd() * 30 - 15, rnd() * 30 - 15], q = M.xrToScan(cal, ...p);
  nearPt(M.scanToXr(cal, ...q), p, 1e-9, 'round trip');
  const p2 = [p[0] + 3, p[1] - 4];
  near(Math.hypot(...M.xrToScan(cal, ...p2).map((v, k) => v - q[k])), 5, 1e-9, 'rigid');
  // rootPose places scan-space content: scan point -> three's group transform -> XR point
  const r = M.rootPose(cal), s = [rnd() * 10 - 5, rnd() * 10 - 5];
  const [rx, rz] = [s[0] * Math.cos(r.rotY) + s[1] * Math.sin(r.rotY), -s[0] * Math.sin(r.rotY) + s[1] * Math.cos(r.rotY)];
  nearPt([rx + r.x, rz + r.z], M.scanToXr(cal, ...s), 1e-9, 'rootPose');
}

// phone tilted steeply down: heading falls back to the top edge of the phone
near(M.headingXR([0.05, -0.99, 0.0], [1, 0.1, 0]), M.yawOf(1, 0), 1e-9, 'steep');
// a quarter turn: XR forward is +x, so heading is 90 degrees
near(M.headingXR([1, 0, 0], [0, 1, 0]), Math.PI / 2, 1e-9);

// averaging: circular mean across the +-pi seam, and calibrating from noisy samples beats a single one
{
  const a = M.averagePoses([{ pos: [0, 1, 0], heading: Math.PI - 0.1 }, { pos: [2, 1, 4], heading: -Math.PI + 0.1 }]);
  near(Math.abs(a.heading), Math.PI, 1e-9, 'seam'); near(a.pos[0], 1); near(a.pos[2], 2);
  const anchor = { pos: [1, 0, 1], yaw: 0.7 }, truth = { pos: [3, 1.4, -2], heading: 0.4 };
  const noisy = Array.from({ length: 15 }, (_, i) => ({ pos: [3 + (i % 2 ? 0.02 : -0.02), 1.4, -2 + (i % 3 - 1) * 0.02], heading: 0.4 + (i % 2 ? 0.03 : -0.03) }));
  const avg = M.averagePoses(noisy), cal = M.calibrate(avg.pos, avg.heading, anchor), ref = M.calibrate(truth.pos, truth.heading, anchor);
  assert.ok(Math.abs(M.wrap(cal.theta - ref.theta)) < 0.01, 'averaged yaw close to truth');
  assert.ok(Math.hypot(cal.tx - ref.tx, cal.tz - ref.tz) < 0.03, 'averaged shift close to truth');
}

// path helpers
const line = [[0, 0], [0, 4], [3, 4]];
const pr = M.project(line, 1, 2);
near(pr.at, 2); near(pr.off, 1); near(pr.length, 7);
nearPt([M.pointAt(line, 5).x, M.pointAt(line, 5).z], [1, 4]);
const chev = M.along(line, 0.5);
assert.ok(chev.length >= 13 && chev.length <= 14, `chevron count ${chev.length}`);
// facing +z (yaw 0), a target on -x is to the right, +x to the left
near(M.turnTo(0, -1, 0), Math.PI / 2); near(M.turnTo(0, 1, 0), -Math.PI / 2); near(M.turnTo(0, 0, 1), 0);
console.log('ok  AR calibration maths');

// two-point landmark calibration: a known random rigid transform maps map points to XR points; solveTwoPoint recovers it
{
  const deg = (r) => Math.abs(M.wrap(r)) * 180 / Math.PI;
  for (let i = 0; i < 2000; i++) {
    const truth = { theta: (rnd() - 0.5) * 2 * Math.PI, tx: rnd() * 20 - 10, tz: rnd() * 20 - 10 };
    const mapA = [rnd() * 20 - 10, 0, rnd() * 20 - 10], w = 0.3 + rnd() * 19, ang = rnd() * 2 * Math.PI;
    const mapB = [mapA[0] + Math.sin(ang) * w, 0, mapA[2] + Math.cos(ang) * w];
    const xr = (p) => { const q = M.scanToXr(truth, p[0], p[2]); return [q[0], 0, q[1]]; };
    const got = M.solveTwoPoint(mapA, mapB, xr(mapA), xr(mapB));
    assert.ok(deg(got.yaw - truth.theta) < 0.1, 'yaw recovered');
    assert.ok(Math.hypot(got.tx - truth.tx, got.tz - truth.tz) < 1e-3, 'position recovered');
    assert.equal(got.theta, got.yaw);
    // [x, z] pairs work as well, and a third point maps to where the truth puts it
    const p = [rnd() * 10, rnd() * 10], t = M.xrToScan(truth, ...p), g = M.xrToScan(got, ...p);
    nearPt(g, t, 1e-3, 'third point');
    assert.ok(M.solveTwoPoint([mapA[0], mapA[2]], [mapB[0], mapB[2]], [xr(mapA)[0], xr(mapA)[2]], [xr(mapB)[0], xr(mapB)[2]]));
  }
  // swapping A and B on one side only turns the heading by half a turn
  const mA = [1, 0, 1], mB = [2, 0, 1], xA = [5, 0, 5], xB = [5, 0, 6];
  const ok = M.solveTwoPoint(mA, mB, xA, xB), sw = M.solveTwoPoint(mA, mB, xB, xA);
  near(deg(ok.yaw - sw.yaw), 180, 1e-6, 'swapped points flip the heading');
  nearPt(M.xrToScan(ok, 5, 5), [1, 1], 1e-9, 'A lands on A');
  nearPt(M.xrToScan(ok, 5, 6), [2, 1], 1e-9, 'B lands on B');
  // degenerate: coincident points on either side
  assert.equal(M.solveTwoPoint(mA, mB, xA, [5.01, 0, 5]), null);
  assert.equal(M.solveTwoPoint(mA, mA, xA, xB), null);

  // width check: ok within max(0.3 m, 25 %)
  const wc = (map, xrd) => M.widthCheck([0, 0, 0], [map, 0, 0], [3, 0, 3], [3 + xrd, 0, 3]);
  assert.ok(wc(1.42, 1.42).ok); assert.ok(wc(1.42, 1.70).ok); assert.ok(!wc(1.42, 2.10).ok);
  assert.ok(wc(1.0, 1.29).ok && !wc(1.0, 1.31).ok, 'small widths: 0.3 m floor');
  assert.ok(wc(10, 12.4).ok && !wc(10, 12.6).ok, 'large widths: 25 %');
  assert.ok(!wc(10, 7.4).ok && wc(10, 7.6).ok);
  near(wc(1.42, 2.10).mapDist, 1.42); near(wc(1.42, 2.10).xrDist, 2.10);

  // nudges
  const cal = { theta: 0.7, tx: 2, tz: -1 }, me = [1.5, -0.5];
  const r = M.nudgeRotate(cal, me, 0.02);
  nearPt(M.xrToScan(r, ...me), M.xrToScan(cal, ...me), 1e-12, 'the pivot stays put');
  near(M.wrap(r.theta - cal.theta), 0.02, 1e-12);
  const far = M.xrToScan(r, 4, 4), far0 = M.xrToScan(cal, 4, 4);
  near(Math.hypot(far[0] - far0[0], far[1] - far0[1]), 2 * Math.hypot(2.5, 4.5) * Math.sin(0.01), 1e-9, 'arc length from the pivot');
  const back = M.nudgeRotate(r, me, -0.02);
  near(back.theta, cal.theta, 1e-12); near(back.tx, cal.tx, 1e-12); near(back.tz, cal.tz, 1e-12);
  // move: the overlay slides 5 cm forward along the viewer's heading, 5 cm right, with no turn
  const h = 1.1, mv = M.nudgeMove(cal, h, 0.05, 0);
  const s = [3, 2], before = M.scanToXr(cal, ...s), after = M.scanToXr(mv, ...s);
  const hx = M.wrap(h - cal.theta);                                   // viewer heading in XR space
  nearPt([after[0] - before[0], after[1] - before[1]], [Math.sin(hx) * 0.05, Math.cos(hx) * 0.05], 1e-12, 'forward');
  const rt = M.nudgeMove(cal, h, 0, 0.05), a2 = M.scanToXr(rt, ...s);
  nearPt([a2[0] - before[0], a2[1] - before[1]], [-Math.cos(hx) * 0.05, Math.sin(hx) * 0.05], 1e-12, 'right of the heading');
  near(mv.theta, cal.theta);
  const there = M.nudgeMove(M.nudgeMove(cal, h, 0.05, 0.03), h, -0.05, -0.03);
  near(there.tx, cal.tx, 1e-12); near(there.tz, cal.tz, 1e-12);
}
console.log('ok  two-point landmark calibration');


// wall overlay segments: openings are cut out, slivers dropped
{
  const seg = M.wallSegments([{ x1: 0, z1: 0, x2: 10, z2: 0, height: 3.4, openings: [[2, 3], [6, 7]] }, { x1: 0, z1: 0, x2: 0.02, z2: 0 }]);
  assert.equal(seg.length, 3);
  assert.deepEqual(seg.map((s) => [s.x1, s.x2]), [[0, 2], [3, 6], [7, 10]]);
  assert.equal(seg[0].h, 2.5);
  assert.equal(M.wallSegments([{ x1: 0, z1: 0, x2: 0, z2: 4, height: 2, openings: [[0, 4]] }]).length, 0, 'a wall that is all opening');
  assert.equal(M.wallSegments([{ x1: 0, z1: 0, x2: 0, z2: 4, height: 2 }])[0].h, 2);
}
console.log('ok  wall segments');
