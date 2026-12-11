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
