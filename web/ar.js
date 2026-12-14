// AR navigation page. Open from a marker's QR code, pick a destination, start an immersive-ar session (Android Chrome)
// and follow floor chevrons. Everything is drawn in scan space inside one group whose pose comes from the marker
// calibration (ar_math.js). `?sim=1` runs the same scene and loop on a desktop canvas with WASD instead of WebXR.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import * as nav from './nav.js';
import * as Z from './zones.js';
import * as M from './ar_math.js';
import { fetchPois, makeSearch, catChip, catLabel } from './pois.js';
import { icon, hydrateIcons } from './icons.js';
import { makeReticle, makeMarker, makeSpan, makeWallOverlay } from './ar_overlay.js';

const $ = (id) => document.getElementById(id);
const P = new URLSearchParams(location.search);
const scanId = P.get('scan');
const SIM = P.get('sim') === '1';
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const OBJECT_GAP = 0.8;          // routes to an object stop this far from its centre, as in the viewer
const OFF_ROUTE = 1.0;           // metres from the path before a reroute
const CAL_FRAMES = 15;           // tracked poses averaged for the calibration (about 0.5 s)
const ARRIVE = 1.0;              // metres from the goal that counts as arrived
const base = `/results/${encodeURIComponent(scanId || '')}/`;

// start: how this visit is calibrated, 'qr' (a scanned marker) or 'lm' (two taps on a landmark). step: 'to' (pick a destination)
// then 'from' (where are you?). legacy: the scan has no landmarks, so it is the one-page flow with a QR marker.
const S = { grid: null, pois: [], anchors: [], landmarks: [], anchor: null, lm: null, start: null, step: 'to', legacy: true, direct: false, dest: null,
  search: () => [], field: null, xr: false, walls: [], cal: null, samples: [], route: null, lastReroute: 0, arrived: false, session: null, wantScan: false,
  me: null, vp: null, shown: {}, sim: null, truth: null, hitSrc: null, showWalls: true };

hydrateIcons();
$('okChip').innerHTML = icon('ok');
function setMode(m) { document.body.dataset.mode = m; for (const id of ['setup', 'scan', 'live', 'fallback']) $(id).hidden = id !== m; }
let toastT = 0;
function toast(msg, err = false) {
  const t = $('toast'); t.textContent = msg; t.className = 'on' + (err ? ' err' : '');
  clearTimeout(toastT); toastT = setTimeout(() => (t.className = ''), 3200);
}
const text = (el, v) => { if (S.shown[el.id] !== v) { S.shown[el.id] = v; el.textContent = v; } };

// ---------------------------------------------------------------- loading
const standOf = (a) => [a.pos[0] + Math.sin(a.yaw) * M.STAND_OFF, a.pos[2] + Math.cos(a.yaw) * M.STAND_OFF];
const poiXZ = (p) => [p.pos[0], p.pos[2]];

function fatal(title, msg) {
  $('fromCard').hidden = $('toCard').hidden = true;
  $('startBtn').closest('.foot').hidden = true;
  const n = $('noXr'); n.hidden = false; n.querySelector('b').textContent = title; n.querySelector('span').textContent = msg;
}

const SIM_TRUTH = { theta: 0.9, tx: 2.4, tz: -1.3 };   // desktop sim: the hidden offset between the sim phone's XR space and the scan

// Where to stand in front of a landmark: `d` metres out from its middle, on the walkable side. Returns {pos: [x, z], n: [x, z]}
// with n the unit direction pointing out of the landmark towards that spot (the landmark faces the other way).
function lmFront(lm, d = 1.2) {
  const [a, b] = [lm.a, lm.b], w = Math.hypot(b[0] - a[0], b[2] - a[2]) || 1;
  const mx = (a[0] + b[0]) / 2, mz = (a[2] + b[2]) / 2, nrm = [-(b[2] - a[2]) / w, (b[0] - a[0]) / w];
  const ok = (x, z) => nav.clearanceAt(S.grid, x, z) > 0;
  for (const dd of [d, d * 0.8, d * 0.6, d * 0.4, 0.3]) for (const sg of [1, -1]) {
    const x = mx + nrm[0] * sg * dd, z = mz + nrm[1] * sg * dd;
    if (S.grid && ok(x, z)) return { pos: [x, z], n: [nrm[0] * sg, nrm[1] * sg] };
  }
  return { pos: [mx + nrm[0] * d, mz + nrm[1] * d], n: nrm };
}
// Where the 2D fallback puts you before you tap the map, and the way you face.
function startPose() {
  if (S.start === 'lm' && S.lm) { const f = lmFront(S.lm); return { pos: f.pos, heading: M.yawOf(-f.n[0], -f.n[1]) }; }
  return { pos: standOf(S.anchor), heading: M.wrap(S.anchor.yaw + Math.PI) };
}
const startReady = () => (S.start === 'qr' ? !!S.anchor : S.start === 'lm' ? !!S.lm : false);
function startXZ() { return S.start === 'lm' ? lmFront(S.lm).pos : standOf(S.anchor); }

async function boot() {
  if (!scanId) return fatal('No scan chosen', 'Open this page from a marker’s QR code, or from the AR button on a place in the viewer.');
  let job, grid, pois, scene;
  const json = (u) => fetch(u).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  try {
    [job, grid, pois, scene] = await Promise.all([json(`/api/jobs/${encodeURIComponent(scanId)}`), json(base + 'nav.json'), fetchPois(scanId), json(base + 'scene.json')]);
  } catch { return fatal('Couldn’t load this scan', 'Check your connection and the scan id in the address.'); }
  if (!grid) return fatal('This scan has no walkable map', 'Directions need nav.json. Rebuild the scan, then reload.');
  S.job = job; S.grid = nav.loadGrid(grid); S.walls = scene?.walls || [];
  $('scanName').textContent = job?.name || scanId;
  S.anchors = pois.filter((p) => p.kind === 'anchor');
  S.landmarks = pois.filter((p) => p.kind === 'landmark' && p.a && p.b);
  S.pois = pois.filter((p) => p.kind !== 'anchor' && p.kind !== 'landmark');
  S.search = makeSearch(S.pois);
  S.legacy = !S.landmarks.length;
  S.xr = SIM || !!(await navigator.xr?.isSessionSupported?.('immersive-ar').catch(() => false));
  $('noXr').hidden = S.xr;
  $('scanBtn').hidden = !('BarcodeDetector' in window);
  const sel = $('anchorSel');
  sel.innerHTML = `<option value="">${S.anchors.length ? 'Choose a marker' : 'No markers yet'}</option>`
    + S.anchors.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('');
  sel.disabled = !S.anchors.length;
  const anchor = S.anchors.find((a) => a.id === P.get('anchor')), lm = S.landmarks.find((l) => l.id === P.get('landmark'));
  S.start = S.legacy ? 'qr' : null;
  setAnchor(anchor || null, false);
  if (anchor) S.direct = !S.legacy && !lm;                                       // a marker's QR link goes straight to starting
  else if (lm) { S.lm = lm; S.start = 'lm'; }
  if (SIM && S.start === 'lm') S.truth = SIM_TRUTH;
  const to = P.get('to');
  if (to) {
    const hit = S.pois.find((p) => p.id === to) || S.search(to)[0]?.poi;
    if (hit) S.dest = hit;
  }
  refreshField();
  setStep('to');
  if (SIM && P.get('auto') === '1' && S.dest && startReady()) start();
}

function refreshField() {
  S.field = null;
  if (S.grid && startReady()) { const k = nav.snap(S.grid, ...startXZ()); if (k >= 0) S.field = nav.distanceField(S.grid, k); }
  renderList();
}
function setAnchor(a, announce = true) {
  S.anchor = a;
  $('anchorSel').value = a?.id || '';
  $('fromChip').innerHTML = icon('qrL');
  text($('fromName'), a ? a.name : S.legacy ? 'No marker yet' : 'Scan a QR marker');
  text($('fromSub'), a ? 'Marker found. Stand here and point the phone at it.' : S.legacy ? 'Scan the marker you are standing at' : 'Scan the printed code on a wall');
  if (a) S.start = 'qr'; else if (S.start === 'qr' && !S.legacy) S.start = null;
  if (announce && a) toast(`Marker found: ${a.name}`);
  if (S.grid) refreshField();
  if (S.grid) renderStarts();
  if (S.grid) syncStart();
}
// the "Where are you?" options: a card per landmark, and the QR marker when the scan has any
function renderStarts() {
  const f = $('fromCard');
  f.classList.toggle('legacy', S.legacy);
  $('starts').innerHTML = S.landmarks.map((l) => `<button class="start${S.start === 'lm' && S.lm?.id === l.id ? ' on' : ''}" data-lm="${esc(l.id)}" type="button">
    ${l.photo ? `<img class="thumb" alt="" src="${l.photo}">` : `<span class="chip lg" style="--c:#2563eb">${icon('landmark')}</span>`}
    <span class="t"><b>${esc(l.name)}</b>${l.hint ? `<span>${esc(l.hint)}</span>` : ''}</span><span class="tick"></span></button>`).join('');
  $('qrOpt').hidden = !S.anchors.length;
  $('qrHead').classList.toggle('on', !S.legacy && S.start === 'qr');
  $('qrActs').hidden = !S.legacy && S.start !== 'qr';
}
function setStart(kind, lm = null) {
  S.start = kind; if (lm) S.lm = lm;
  refreshField(); renderStarts(); syncStart();
}
$('starts').addEventListener('click', (e) => {
  const b = e.target.closest('[data-lm]');
  if (b) setStart('lm', S.landmarks.find((l) => l.id === b.dataset.lm));
});
$('qrHead').addEventListener('click', () => { if (!S.legacy) setStart('qr'); });

// Two pages: pick a destination ('to'), then where you are ('from'). A scan without landmarks keeps the one-page flow.
function setStep(step) {
  S.step = step;
  $('toCard').hidden = !S.legacy && step !== 'to';
  $('fromCard').hidden = !S.legacy && step !== 'from';
  $('fromH').textContent = S.legacy ? 'Where you are' : 'Where are you?';
  $('fromLede').hidden = S.legacy;
  $('setup').scrollTop = 0;
  renderStarts(); syncStart();
}
function keepUrl() {
  const u = new URL(location.href);
  S.start === 'qr' && S.anchor ? u.searchParams.set('anchor', S.anchor.id) : u.searchParams.delete('anchor');
  S.start === 'lm' && S.lm ? u.searchParams.set('landmark', S.lm.id) : u.searchParams.delete('landmark');
  S.dest ? u.searchParams.set('to', S.dest.id) : u.searchParams.delete('to');
  history.replaceState(null, '', u);
}
function syncStart() {
  const ready = startReady(), go = S.legacy || S.step === 'from' || S.direct;
  const final = S.xr ? 'Start AR' : 'Show route';
  let hint;
  if (!go) hint = S.dest ? 'Next, tell us where you are standing.' : 'Choose where you want to go.';
  else if (!ready) hint = S.legacy ? 'Choose the marker you are standing at.' : 'Choose where you are standing.';
  else if (!S.dest) hint = 'Choose where you want to go.';
  else if (!S.xr) hint = 'This shows the route on a map and a compass arrow.';
  else hint = S.start === 'lm' ? `Stand near the ${S.lm.name}. You will tap two points on it.` : 'Stand at the marker and point the phone straight at it, then tap Start AR.';
  $('startBtn').disabled = go ? !(ready && S.dest && S.grid) : !S.dest;
  $('startLabel').textContent = go ? final : 'Next';
  $('startIc').innerHTML = icon(go ? 'go' : 'right');
  $('startHint').textContent = hint;
  const back = $('backBtn');
  back.hidden = S.legacy || (!S.direct && S.step !== 'from');
  back.textContent = S.direct ? 'Start from somewhere else' : 'Back';
  keepUrl();
}
$('startBtn').onclick = () => (S.legacy || S.step === 'from' || S.direct ? start() : setStep('from'));
$('backBtn').onclick = () => { if (S.direct) { S.direct = false; setStep('from'); } else setStep('to'); };

// ---------------------------------------------------------------- destination list
function distTo(p) {
  if (!S.field) return Infinity;
  if (Z.isZone(p)) {
    let d = Infinity;
    const cells = Z.zoneCells(S.grid, p.polygon).all;
    for (const k of cells) if (S.field[k] < d) d = S.field[k];
    return d;
  }
  const k = nav.snap(S.grid, ...poiXZ(p));
  return k < 0 ? Infinity : S.field[k];
}
const dists = new Map();
function renderList() {
  const q = $('q').value.trim();
  let rows;
  if (q) rows = S.search(q, distTo).map((r) => r.poi);
  else {
    dists.clear();
    rows = [...S.pois].sort((a, b) => (dists.get(a) ?? (dists.set(a, distTo(a)), dists.get(a))) - (dists.get(b) ?? (dists.set(b, distTo(b)), dists.get(b))) || a.name.localeCompare(b.name));
  }
  $('list').innerHTML = rows.length ? rows.map((p) => {
    const d = distTo(p);
    return `<button class="row${S.dest?.id === p.id ? ' is-dest' : ''}" data-id="${esc(p.id)}">${catChip(p.category)}
      <span class="rt"><span class="pn">${esc(p.name)}</span><span class="pc">${esc(catLabel(p.category))}${Z.isZone(p) ? ' zone' : ''}</span></span>
      <span class="pd num">${Number.isFinite(d) ? nav.fmtDist(d) : ''}</span></button>`;
  }).join('') : `<div class="none">${q ? `No places match “${esc(q)}”.` : 'This scan has no places yet.'}</div>`;
}
$('q').addEventListener('input', renderList);
$('list').addEventListener('click', (e) => {
  const b = e.target.closest('.row');
  const p = b && S.pois.find((x) => x.id === b.dataset.id);
  if (!p) return;
  S.dest = p; renderList(); syncStart();
});
$('anchorSel').addEventListener('change', (e) => setAnchor(S.anchors.find((a) => a.id === e.target.value) || null));

// A route's end: a zone is entered at its nearest deep walkable cell; an object stops short of its centre.
function goalFor(p, from) {
  if (!Z.isZone(p)) return poiXZ(p);
  const c = Z.zoneCells(S.grid, p.polygon), cells = c.deep.length ? c.deep : c.all;
  if (!cells.length || Z.inPoly(p.polygon, ...from)) return poiXZ(p);
  const k0 = nav.snap(S.grid, ...from);
  const field = nav.distanceField(S.grid, k0);
  let best = -1, bd = Infinity;
  for (const k of cells) if (field[k] < bd) { bd = field[k]; best = k; }
  return best < 0 ? poiXZ(p) : nav.centre(S.grid, best);
}
function plan(from) {
  return nav.route(S.grid, from, goalFor(S.dest, from), { gap: S.dest.object ? OBJECT_GAP : 0, name: S.dest.name });
}

// ---------------------------------------------------------------- three.js scene (shared by AR and the desktop sim)
let renderer, scene, camera, root, chevBlue, chevWhite, pinGroup, pinHead, reticle, markers, span, walls, simWorld;
const GOAL = 0xf04438;
function initThree() {
  if (renderer) return;
  renderer = new THREE.WebGLRenderer({ canvas: $('gl'), antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setClearColor(0x000000, 0);
  renderer.xr.enabled = true;
  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(70, innerWidth / innerHeight, 0.05, 60);
  root = new THREE.Group();                         // scan space
  root.matrixAutoUpdate = true;
  scene.add(root);

  // a chevron pointing +z, flat on the floor
  const shape = [[0, 0.17], [0.21, -0.05], [0.21, -0.19], [0, -0.03], [-0.21, -0.19], [-0.21, -0.05]];
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(shape.flatMap(([x, z]) => [x, 0, z]), 3));
  geo.setIndex([0, 1, 2, 0, 2, 3, 0, 3, 4, 0, 4, 5]);       // fan from the tip
  const mk = (color, n, y) => {
    const m = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide }), n);
    m.count = 0; m.frustumCulled = false; m.userData.y = y; root.add(m); return m;
  };
  chevWhite = mk(0xffffff, 600, 0.02);
  chevBlue = mk(0x2563eb, 600, 0.025);

  pinGroup = new THREE.Group();
  const mat = new THREE.MeshBasicMaterial({ color: GOAL });
  pinHead = new THREE.Group();
  const cone = new THREE.Mesh(new THREE.ConeGeometry(0.11, 0.3, 24).rotateX(Math.PI), mat); cone.position.y = 0.15;
  const ball = new THREE.Mesh(new THREE.SphereGeometry(0.11, 24, 16), mat); ball.position.y = 0.4;
  const dot = new THREE.Mesh(new THREE.CircleGeometry(0.04, 16).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0xffffff })); dot.position.y = 0.512;
  pinHead.add(cone, ball, dot);
  const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.015, 1.4, 8), new THREE.MeshBasicMaterial({ color: GOAL, transparent: true, opacity: 0.5 }));
  beam.position.y = -0.1;
  pinHead.add(beam);
  pinGroup.add(pinHead);
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.3, 0.38, 40).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: GOAL, side: THREE.DoubleSide }));
  ring.position.y = 0.025; pinGroup.add(ring);
  pinGroup.visible = false;
  root.add(pinGroup);

  // landmark calibration: floor reticle, the tapped points (XR space) and the scan's walls (scan space)
  reticle = makeReticle(); scene.add(reticle);
  markers = [makeMarker('A'), makeMarker('B')]; markers.forEach((m) => { m.visible = false; scene.add(m); });
  walls = makeWallOverlay(S.walls); root.add(walls.group);

  addEventListener('resize', () => {
    if (renderer.xr.isPresenting) return;
    renderer.setSize(innerWidth, innerHeight); camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix();
  });
  renderer.setSize(innerWidth, innerHeight);
}

function placeRoot() {
  const r = M.rootPose(S.cal);
  root.position.set(r.x, 0, r.z);
  root.rotation.set(0, r.rotY, 0);
  root.updateMatrixWorld(true);
}

const dummy = new THREE.Object3D();
function drawChevrons(line, atD, time) {
  const total = M.project(line, line[0][0], line[0][1]).length;
  const phase = (time / 1000 * 0.35) % 0.5;
  let n = 0;
  for (let s = atD + 0.35 + phase; s < total - 0.2 && s < atD + 25 && n < 600; s += 0.5, n++) {
    const p = M.pointAt(line, s), yaw = M.yawOf(p.dir[0], p.dir[1]);
    for (const [m, k] of [[chevWhite, 1.35], [chevBlue, 1]]) {
      dummy.position.set(p.x, m.userData.y, p.z); dummy.rotation.set(0, yaw, 0); dummy.scale.set(k, 1, k);
      dummy.updateMatrix(); m.setMatrixAt(n, dummy.matrix);
    }
  }
  chevBlue.count = chevWhite.count = n;
  chevBlue.instanceMatrix.needsUpdate = chevWhite.instanceMatrix.needsUpdate = true;
}

// ---------------------------------------------------------------- viewer pose
function sceneCameraPose() {
  camera.updateMatrixWorld(true);
  const e = camera.matrixWorld.elements;
  return { pos: [e[12], e[13], e[14]], fwd: [-e[8], -e[9], -e[10]], up: [e[4], e[5], e[6]] };
}
const _q = new THREE.Quaternion(), _v = new THREE.Vector3();
function viewerPose(frame) {
  if (S.sim) { applySim(); return sceneCameraPose(); }
  const pose = frame?.getViewerPose(renderer.xr.getReferenceSpace());
  if (!pose) return null;
  const t = pose.transform, o = t.orientation;
  _q.set(o.x, o.y, o.z, o.w);
  const fwd = _v.set(0, 0, -1).applyQuaternion(_q).toArray(), up = _v.set(0, 1, 0).applyQuaternion(_q).toArray();
  return { pos: [t.position.x, t.position.y, t.position.z], fwd, up, emulated: !!pose.emulatedPosition };
}

// ---------------------------------------------------------------- the live loop
const VERB = { left: 'Turn left', right: 'Turn right', 'slight left': 'Bear left', 'slight right': 'Bear right' };
const arrowEl = (el) => { if (!el.firstChild) el.innerHTML = icon('straight'); return el.firstChild; };
function flash(msg, ms = 2600) {
  const s = $('status'); s.textContent = msg; s.hidden = false;
  clearTimeout(flash.t); if (ms) flash.t = setTimeout(() => (s.hidden = true), ms);
}

function frame(time, xf) {
  const vp = viewerPose(xf);
  S.vp = vp;
  if (CAL.on) updateHit(xf);
  if (vp) {
    if (!S.cal && S.start === 'lm') { calTick(); return renderer.render(scene, camera); }
    if (!S.cal) {                                   // taken at the marker, phone pointed straight at it: average ~15 tracked poses
      if (!vp.emulated) S.samples.push({ pos: vp.pos, heading: M.headingXR(vp.fwd, vp.up) });
      if (S.samples.length < CAL_FRAMES) { text($('navMain'), 'Hold still…'); text($('navSub'), 'Pointing at the marker'); return renderer.render(scene, camera); }
      const avg = M.averagePoses(S.samples);
      S.samples = [];
      S.cal = M.calibrate(avg.pos, avg.heading, S.anchor);
      placeRoot();
      flash(`Aligned at ${S.anchor.name}`);
      syncWalls();
    }
    const [sx, sz] = M.xrToScan(S.cal, vp.pos[0], vp.pos[2]);
    S.me = { x: sx, z: sz, h: M.headingToScan(S.cal, M.headingXR(vp.fwd, vp.up)) };
    guide(time);
  }
  if (pinGroup.visible) pinHead.position.y = 0.55 + Math.sin(time / 400) * 0.04;
  renderer.render(scene, camera);
}

function guide(time) {
  const { x, z, h } = S.me;
  if (S.arrived) return;
  const now = performance.now();
  if (!S.route || (now - S.lastReroute > 1500 && M.project(S.route.line, x, z).off > OFF_ROUTE)) {
    const had = !!S.route;
    const r = plan([x, z]);
    S.lastReroute = now;
    if (r) {
      S.route = r;
      const end = r.line[r.line.length - 1];
      pinGroup.position.set(end[0], 0, end[1]); pinGroup.visible = true;
      if (had) flash('Rerouting');
    } else if (!had) { text($('navMain'), 'No path from here'); text($('navSub'), 'Walk back to where you calibrated, or recalibrate from the menu'); }
  }
  const r = S.route;
  if (!r) return;
  const end = r.line[r.line.length - 1];
  if (Math.hypot(x - end[0], z - end[1]) < ARRIVE || (Z.isZone(S.dest) && Z.inPoly(S.dest.polygon, x, z))) return arrive();
  const { at } = M.project(r.line, x, z), atD = M.project(r.display, x, z).at;
  const remaining = Math.max(0, r.length - at);
  const look = M.pointAt(r.line, Math.min(r.length, at + 1.5));
  let dx = look.x - x, dz = look.z - z;
  if (Math.hypot(dx, dz) < 0.25) { dx = end[0] - x; dz = end[1] - z; }
  const turn = M.turnTo(h, dx, dz);
  arrowEl($('arrow')).style.transform = `rotate(${turn}rad)`;
  const nxt = r.steps.find((s) => s.at > at + 0.25 && s.turn !== 'start');
  const gap = nxt ? nxt.at - at : remaining;
  const main = Math.abs(turn) > 2.2 ? 'Turn around'
    : !nxt || nxt.turn === 'arrive' ? `Walk ${nav.fmtDist(remaining)}`
    : gap < 0.8 ? VERB[nxt.turn] : `${VERB[nxt.turn]} in ${nav.fmtDist(gap)}`;
  text($('navMain'), main);
  text($('navSub'), `${nav.fmtDist(remaining)} to ${S.dest.name} · ${nav.fmtEta(remaining / 1.2)}`);
  drawChevrons(r.display, atD, time);
}

function arrive() {
  S.arrived = true;
  chevBlue.count = chevWhite.count = 0;
  $('arrivedName').textContent = S.dest.name;
  $('arrived').hidden = false; $('nav').hidden = true; $('liveBar').hidden = true; $('status').hidden = true;
}

// ---------------------------------------------------------------- start / end
function resetLive() {
  S.cal = null; S.samples = []; S.route = null; S.arrived = false; S.me = null; S.vp = null; S.shown = {};
  CAL.on = false; CAL.prev = null;
  for (const id of ['cal', 'sheet', 'aim']) $(id).hidden = true;
  $('arrived').hidden = true; $('nav').hidden = false; $('liveBar').hidden = false;
  if (pinGroup) { pinGroup.visible = false; walls.group.visible = false; reticle.visible = false; markers.forEach((m) => (m.visible = false)); if (span) span.visible = false; }
  if (chevBlue) chevBlue.count = chevWhite.count = 0;
  text($('navMain'), 'Hold still…'); text($('navSub'), 'Pointing at the marker');
}

async function start() {
  if (!startReady() || !S.dest) return;
  if (!S.xr) return showFallback();
  resetLive();
  initThree();
  if (SIM) return startSim();
  try {
    const session = await navigator.xr.requestSession('immersive-ar', {
      requiredFeatures: ['local-floor', 'dom-overlay'], optionalFeatures: ['hit-test'], domOverlay: { root: $('hud') } });
    renderer.xr.setReferenceSpaceType('local-floor');
    await renderer.xr.setSession(session);
    S.session = session;
    S.hitSrc = null;
    try { S.hitSrc = await session.requestHitTestSource({ space: await session.requestReferenceSpace('viewer') }); } catch { /* no hit-test: QR only */ }
    session.addEventListener('end', onXrEnd);
    setMode('live');
    if (S.start === 'lm') beginCal(S.lm);
    renderer.setAnimationLoop(frame);
  } catch (e) {
    toast(`Couldn’t start AR: ${e.message || e}`, true);
    setMode('setup');
  }
}
function onXrEnd() {
  renderer.setAnimationLoop(null);
  S.session = null; S.hitSrc = null;
  if (S.wantScan) { S.wantScan = false; startScan(); } else setMode('setup');
}
function endLive() {
  if (S.session) return S.session.end();
  if (S.sim) { renderer.setAnimationLoop(null); $('gl').classList.remove('sim'); S.sim = null; }
  if (S.wantScan) { S.wantScan = false; return startScan(); }
  setMode('setup');
}
$('endBtn').onclick = endLive;
$('doneBtn').onclick = endLive;

// ---------------------------------------------------------------- landmark calibration: tap A and B on the real landmark
// find -> a -> b -> (bad -> a) | confirm -> adjust -> done. The taps are WebXR hit-test points on the floor (in XR space); the same
// two points are on the map (lm.a, lm.b), and ar_math.solveTwoPoint turns the pair into the XR-to-scan transform.
const CAL = { on: false, step: '', a: null, b: null, hit: null, hits: [], had: false, bad: null, base: null, prev: null, shut: false, big: false };
const STEPS = { find: 1, a: 2, b: 3, bad: 3, confirm: 4, adjust: 4 };
const fm = (m) => `${m.toFixed(2)} m`;

function beginCal(lm) {
  if (!S.hitSrc && !S.sim) {
    toast('This phone can’t find the floor for AR. Scan a QR marker instead.', true);
    return S.cal ? null : endLive();
  }
  Object.assign(S, { lm, start: 'lm', route: null, arrived: false, samples: [] });
  Object.assign(CAL, { on: true, step: 'find', a: null, b: null, hit: null, hits: [], had: false, bad: null, base: null, prev: S.cal, shut: false });
  S.cal = null;
  hideMarks(); walls.group.visible = false; walls.setLevel(1);
  chevBlue.count = chevWhite.count = 0; pinGroup.visible = false;
  $('calImg').src = lm.photo || '';
  $('arrived').hidden = true;
  calRender();
}
function hideMarks() { markers.forEach((m) => (m.visible = false)); if (span) { scene.remove(span); span = null; } reticle.visible = false; }
function mark(i, p) {
  markers[i].position.set(...p); markers[i].visible = true;
  if (i === 1 && CAL.a) { if (span) scene.remove(span); span = makeSpan(CAL.a, p); scene.add(span); }
}
const syncWalls = () => { walls.group.visible = S.showWalls && !!S.cal; };

// Where the ring is, from the last frames. A tap moves the phone a little, so use the hits from just before it.
function updateHit(xf) {
  const now = performance.now();
  let h = null;
  if (S.sim) h = simHit();
  else if (xf && S.hitSrc) {
    const r = xf.getHitTestResults(S.hitSrc)[0], pose = r?.getPose(renderer.xr.getReferenceSpace());
    if (pose) h = [pose.transform.position.x, pose.transform.position.y, pose.transform.position.z];
  }
  CAL.hit = h;
  if (h) CAL.hits.push({ p: h, t: now });
  while (CAL.hits.length && now - CAL.hits[0].t > 700) CAL.hits.shift();
}
function stableHit() {
  if (S.sim?.fixed) return S.sim.fixed;
  if (!CAL.hit) return null;
  const now = performance.now(), old = CAL.hits.filter((e) => now - e.t > 90 && now - e.t < 500);
  if (S.sim || old.length < 3) return CAL.hit;
  return [0, 1, 2].map((k) => old.reduce((s, e) => s + e.p[k], 0) / old.length);
}
function calTick() {
  const aiming = CAL.on && ['find', 'a', 'b'].includes(CAL.step);
  reticle.visible = aiming && !!CAL.hit;
  if (CAL.hit) reticle.position.set(...CAL.hit);
  if (!!CAL.hit !== CAL.had) { CAL.had = !!CAL.hit; calRender(); }
}

function calRender() {
  const lm = S.lm, st = CAL.step, hit = !!CAL.hit || !!S.sim;
  const low = CAL.hit && CAL.hit[1] > 0.45;
  const T = {
    find: [`Find the ${lm.name}`, hit ? 'Floor found. Walk up to it and stand where you can see all of it.' : 'Move your phone slowly over the floor until the cross turns into a ring.', 'Continue'],
    a: ['Tap point A', low ? 'Aim lower, at the floor where the landmark meets the ground.' : `Aim at point A in the picture, on the floor. Tap anywhere or press Set A.`, 'Set A'],
    b: ['Now tap point B', low ? 'Aim lower, at the floor where the landmark meets the ground.' : 'Aim at point B in the picture, then tap anywhere or press Set B.', 'Set B'],
    bad: ['Those points don’t match', CAL.bad ? (CAL.bad.xrDist < 0.05 ? 'The two points are on top of each other. Try again.'
      : `These points are ${fm(CAL.bad.xrDist)} apart, but the ${lm.name} is ${fm(CAL.bad.mapDist)} wide. Try again.`) : '', 'Try again'],
    confirm: ['Do the blue lines sit on the real walls?', 'Look at the walls and doorways around you.', 'Looks right'],
    adjust: ['Nudge until they line up', '', 'Done'],
  }[st];
  $('cal').hidden = !CAL.on;
  $('cal').classList.toggle('bad', st === 'bad');
  $('nav').hidden = $('liveBar').hidden = CAL.on;
  $('aim').hidden = !(CAL.on && !S.sim && ['find', 'a', 'b'].includes(st));
  text($('calStep'), `Step ${STEPS[st]} of 4`);
  text($('calTitle'), T[0]); text($('calSub'), T[1]); $('calSub').hidden = !T[1];
  text($('calMain'), T[2]);
  $('calMain').disabled = (st === 'find' || st === 'a' || st === 'b') && !hit;
  $('calAlt').hidden = st !== 'confirm';
  $('calUndo').hidden = st === 'find';
  $('calUndo').parentNode.classList.toggle('tight', st === 'confirm');
  $('nudge').hidden = st !== 'adjust';
  const photo = !!lm.photo && ['find', 'a', 'b', 'bad'].includes(st);
  $('cal').classList.toggle('nophoto', !photo || CAL.shut);
  $('cal').classList.toggle('big', photo && !CAL.shut && CAL.big);
  $('calPeek').hidden = !photo;
  $('calPeekT').textContent = CAL.shut ? 'Show picture' : 'Hide picture';
}

function calMain() {
  if (!CAL.on) return;
  const st = CAL.step;
  if (st === 'find') CAL.step = 'a';
  else if (st === 'a' || st === 'b') {
    const h = stableHit();
    if (!h) return toast('Point at the floor first.', true);
    if (st === 'a') { CAL.a = h; mark(0, h); CAL.step = 'b'; }
    else { CAL.b = h; mark(1, h); solve(); }
  } else if (st === 'bad') { CAL.a = CAL.b = null; hideMarks(); CAL.step = 'a'; }
  else if (st === 'confirm' || st === 'adjust') finishCal();
  calRender();
}
function solve() {
  const lm = S.lm, wc = M.widthCheck(lm.a, lm.b, CAL.a, CAL.b), sol = wc.ok && M.solveTwoPoint(lm.a, lm.b, CAL.a, CAL.b);
  if (!sol) { CAL.bad = wc; CAL.step = 'bad'; return; }
  S.cal = CAL.base = sol; S.route = null;
  placeRoot(); walls.setLevel(1); syncWalls();
  CAL.step = 'confirm';
}
function calUndo() {
  const st = CAL.step;
  if (st === 'a') CAL.step = 'find';
  else if (st === 'b') { CAL.a = null; hideMarks(); CAL.step = 'a'; }
  else if (st === 'bad') { CAL.b = null; markers[1].visible = false; if (span) { scene.remove(span); span = null; } CAL.step = 'b'; }
  else if (st === 'confirm') { S.cal = null; S.route = null; walls.group.visible = false; chevBlue.count = chevWhite.count = 0; CAL.b = null; markers[1].visible = false; if (span) { scene.remove(span); span = null; } CAL.step = 'b'; }
  else if (st === 'adjust') { S.cal = CAL.base; placeRoot(); }
  calRender();
}
function finishCal() {
  CAL.on = false; CAL.prev = null;
  hideMarks(); walls.setLevel(0.3); syncWalls();
  S.route = null; S.shown = {};
  calRender();
  flash(`Aligned on the ${S.lm.name}`);
}
function calCancel() {
  if (!CAL.prev) { CAL.on = false; hideMarks(); calRender(); return endLive(); }
  S.cal = CAL.prev; CAL.on = false; hideMarks(); placeRoot(); walls.setLevel(0.3); syncWalls(); S.route = null; calRender();
}
$('calMain').onclick = calMain;
$('calUndo').onclick = calUndo;
$('calAlt').onclick = () => { CAL.step = 'adjust'; calRender(); };
$('calClose').onclick = calCancel;
$('calPeek').onclick = () => { CAL.shut = !CAL.shut; calRender(); };
$('calImg').onclick = () => { CAL.big = !CAL.big; calRender(); };
$('tap').addEventListener('click', () => { if (CAL.on && (CAL.step === 'a' || CAL.step === 'b')) calMain(); });

// Adjust: 1 degree turns about the phone, 5 cm slides along the phone's heading; holding a button repeats.
const DEG = Math.PI / 180;
function nudge(k) {
  if (!S.cal || !S.vp || !S.me) return;
  const at = [S.vp.pos[0], S.vp.pos[2]];
  S.cal = k === 'rot-' ? M.nudgeRotate(S.cal, at, -DEG) : k === 'rot+' ? M.nudgeRotate(S.cal, at, DEG)
    : M.nudgeMove(S.cal, S.me.h, k === 'f' ? 0.05 : k === 'b' ? -0.05 : 0, k === 'r' ? 0.05 : k === 'l' ? -0.05 : 0);
  placeRoot();
}
for (const b of document.querySelectorAll('[data-nudge]')) {
  let t1 = 0, t2 = 0;
  const stop = () => { clearTimeout(t1); clearInterval(t2); };
  b.addEventListener('pointerdown', (e) => { e.preventDefault(); nudge(b.dataset.nudge); stop(); t1 = setTimeout(() => { t2 = setInterval(() => nudge(b.dataset.nudge), 80); }, 380); });
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(ev, stop);
  b.addEventListener('contextmenu', (e) => e.preventDefault());
}

// ---------------------------------------------------------------- HUD menu: recalibrate, wall overlay
let sheetOpen = false;
function showSheet(title, html) {
  sheetOpen = true;
  $('sheetT').textContent = title; $('sheetBody').innerHTML = html;
  $('sheet').hidden = false; $('liveBar').hidden = true;
}
function hideSheet() { sheetOpen = false; $('sheet').hidden = true; $('liveBar').hidden = CAL.on; }
const swRow = (id, label, on) => `<button class="sw" data-m="${id}" role="switch" aria-checked="${on}"><span>${label}</span><span class="knob"></span></button>`;
function openMenu() {
  showSheet('Menu', `<button class="row" data-m="recal"><span class="chip lg" style="--c:#2563eb">${icon('locate')}</span>
      <span class="rt"><span class="pn">Recalibrate<small>Line the map up again</small></span></span></button>
    ${swRow('walls', 'Show walls', S.showWalls)}`);
}
function openRecal() {
  const here = S.me ? [S.me.x, S.me.z] : null;
  const rows = S.landmarks.map((l) => ({ l, d: here ? Math.hypot((l.a[0] + l.b[0]) / 2 - here[0], (l.a[2] + l.b[2]) / 2 - here[1]) : Infinity }))
    .sort((p, q) => p.d - q.d);
  showSheet('Recalibrate', rows.map(({ l, d }, i) => `<button class="row" data-m="lm" data-id="${esc(l.id)}">
      ${l.photo ? `<img class="thumb" alt="" src="${l.photo}">` : `<span class="chip lg" style="--c:#2563eb">${icon('landmark')}</span>`}
      <span class="rt"><span class="pn">${esc(l.name)}<small>${Number.isFinite(d) ? `${i === 0 ? 'Nearest, ' : ''}${nav.fmtDist(d)} away` : esc(l.hint || '')}</small></span></span></button>`).join('')
    + (S.anchors.length ? `<button class="row" data-m="qr"><span class="chip lg" style="--c:#2563eb">${icon('qrL')}</span>
      <span class="rt"><span class="pn">Scan a QR marker<small>Use a printed code on a wall</small></span></span></button>` : ''));
}
$('menuBtn').onclick = openMenu;
$('sheetX').onclick = hideSheet;
$('sheetBody').addEventListener('click', (e) => {
  const b = e.target.closest('[data-m]');
  if (!b) return;
  const m = b.dataset.m;
  if (m === 'walls') { S.showWalls = !S.showWalls; b.setAttribute('aria-checked', S.showWalls); syncWalls(); return; }
  if (m === 'recal') return S.landmarks.length ? openRecal() : recalQr();
  hideSheet();
  if (m === 'lm') beginCal(S.landmarks.find((l) => l.id === b.dataset.id));
  else if (m === 'qr') recalQr();
});
function recalQr() {
  hideSheet();
  S.wantScan = !$('scanBtn').hidden;               // BarcodeDetector present: go straight to the camera scan
  if (!S.wantScan) toast('This browser can’t scan markers. Pick one from the list.');
  endLive();
}

// ---------------------------------------------------------------- desktop simulation (?sim=1)
// The simulated phone starts at an arbitrary pose in its own "XR space" so the calibration does real work.
// With a landmark the sim phone stands 2.7 m in front of it, looking at its floor line, and the "real" scan (the camera feed) is the
// model placed by a hidden offset (SIM_TRUTH), so the calibration has to recover that offset. Clicking the floor is a hit-test tap.
function startSim() {
  S.sim = { pos: [1.3, 1.45, -0.7], yaw: 0.5, pitch: -0.12, keys: new Set(), last: performance.now(), ptr: [0, 0], fixed: null };
  if (S.start === 'lm') {
    S.truth = S.truth || SIM_TRUTH;
    const f = lmFront(S.lm, 2.7), [x, z] = M.scanToXr(S.truth, ...f.pos);
    Object.assign(S.sim, { pos: [x, 1.5, z], yaw: M.wrap(M.wrap(M.yawOf(-f.n[0], -f.n[1]) - S.truth.theta) - Math.PI), pitch: -Math.atan2(1.5, 2.7) });
  }
  if (S.truth) {
    if (!simWorld) { simWorld = new THREE.Group(); scene.add(simWorld); }
    const r = M.rootPose(S.truth);
    simWorld.position.set(r.x, 0, r.z); simWorld.rotation.set(0, r.rotY, 0);
  }
  document.body.dataset.sim = '1';
  $('gl').classList.add('sim');
  setMode('live');
  loadSimModel();
  if (S.start === 'lm') beginCal(S.lm);
  renderer.setAnimationLoop((t, f) => { stepSim(); frame(t, f); });
  window.__ar = { S, M, nav, root, camera, THREE, CAL, calMain, nudge };
  if (P.get('auto') === '1' && S.start === 'lm') autoCal();
}
// the sim's hit-test: the pointer's ray against the XR floor plane
const _ray = new THREE.Raycaster(), _plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), _pt = new THREE.Vector3();
function simHit() {
  const s = S.sim;
  if (s.fixed) return s.fixed;
  applySim();
  _ray.setFromCamera({ x: s.ptr[0], y: s.ptr[1] }, camera);
  const p = _ray.ray.intersectPlane(_plane, _pt);
  return p && p.distanceTo(camera.position) < 12 ? [p.x, 0, p.z] : null;
}
// ?auto=1&landmark=...: taps A and B by itself with a few cm of noise. &stop=find|a|b|bad|confirm|adjust halts there (for screenshots),
// &bad=1 first taps B too far from A to show the width error.
async function autoCal() {
  const stop = P.get('stop') || '', wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let n = 0;
  const noise = () => { const v = Math.sin(++n * 12.9898) * 43758.5453; return (v - Math.floor(v) - 0.5) * 0.06; };      // +-3 cm, repeatable
  const xr = (p, off = 0) => { const [x, z] = M.scanToXr(simTruth(), p[0] + off, p[2]); return [x + noise(), 0, z + noise()]; };
  const aim = async (p, off) => { S.sim.fixed = xr(p, off); await wait(500); };
  const tap = async () => { calMain(); S.sim.fixed = null; await wait(350); };
  for (let i = 0; i < 100 && !(CAL.step === 'find' && CAL.hit); i++) await wait(50);
  await wait(500);
  if (stop === 'find') return;
  calMain(); await wait(300);
  await aim(S.lm.a); if (stop === 'a') return;
  await tap();
  await aim(S.lm.b, P.get('bad') === '1' ? 0.9 : 0); if (stop === 'b') return;
  await tap();
  if (CAL.step === 'bad') {
    if (stop === 'bad') return;
    calMain(); await wait(300);
    await aim(S.lm.a); await tap(); await aim(S.lm.b); await tap();
  }
  await wait(600);
  if (stop === 'confirm') return;
  $('calAlt').click(); await wait(300);
  if (stop === 'adjust') return;
  calMain();
}
const simTruth = () => S.truth || S.cal || { theta: 0, tx: 0, tz: 0 };
function applySim() {
  const s = S.sim;
  camera.position.set(...s.pos);
  camera.rotation.set(s.pitch, s.yaw, 0, 'YXZ');
}
function stepSim() {
  const s = S.sim, now = performance.now(), dt = Math.min(0.1, (now - s.last) / 1000);
  s.last = now;
  const k = s.keys, sp = (k.has('shift') ? 3 : 1.4) * dt;
  const fx = -Math.sin(s.yaw), fz = -Math.cos(s.yaw);
  const f = (k.has('w') || k.has('arrowup') ? 1 : 0) - (k.has('s') || k.has('arrowdown') ? 1 : 0);
  const r = (k.has('d') ? 1 : 0) - (k.has('a') ? 1 : 0);
  s.pos[0] += (fx * f - fz * r) * sp; s.pos[2] += (fz * f + fx * r) * sp;
  s.yaw += ((k.has('q') || k.has('arrowleft') ? 1 : 0) - (k.has('e') || k.has('arrowright') ? 1 : 0)) * 1.6 * dt;
}
addEventListener('keydown', (e) => { if (S.sim && !e.target.closest?.('input')) S.sim.keys.add(e.key.toLowerCase()); });
addEventListener('keyup', (e) => S.sim?.keys.delete(e.key.toLowerCase()));
$('gl').addEventListener('pointermove', (e) => {
  if (!S.sim) return;
  const r = $('gl').getBoundingClientRect();
  S.sim.ptr = [((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1];
  if (!(e.buttons & 1)) return;
  S.sim.yaw -= e.movementX * 0.005; S.sim.pitch = Math.max(-1.3, Math.min(1.3, S.sim.pitch - e.movementY * 0.005));
});
let glDown = null;
$('gl').addEventListener('pointerdown', (e) => { glDown = [e.clientX, e.clientY]; });
$('gl').addEventListener('click', (e) => {                       // a click that is not a drag is a tap on the sim floor
  if (S.sim && CAL.on && (CAL.step === 'a' || CAL.step === 'b') && glDown && Math.hypot(e.clientX - glDown[0], e.clientY - glDown[1]) < 5) calMain();
});
let simModel = null;
async function loadSimModel() {
  if (simModel) return;
  simModel = true;
  try {
    const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
    let gltf;
    try { gltf = await loader.loadAsync(base + 'model.lite.glb'); } catch { gltf = await loader.loadAsync(base + 'model.glb'); }
    gltf.scene.traverse((o) => {
      if (o.isMesh) o.material = new THREE.MeshBasicMaterial({ map: o.material.map, color: o.material.map ? 0xffffff : o.material.color, side: THREE.DoubleSide });
    });
    simModel = gltf.scene; (simWorld || root).add(simModel);
    window.__ar_model = true;
  } catch { simModel = null; }
}

// ---------------------------------------------------------------- scan a marker with the normal camera
let scanStream = null, scanning = false;
async function startScan() {
  setMode('scan');
  $('scanMsg').textContent = 'Point the camera at the QR code on the wall.';
  try {
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
  } catch { toast('The camera isn’t available. Pick a marker from the list instead.', true); return stopScan(); }
  const v = $('vid'); v.srcObject = scanStream; await v.play().catch(() => {});
  const det = new BarcodeDetector({ formats: ['qr_code'] });
  scanning = true;
  const tick = async () => {
    if (!scanning) return;
    try {
      for (const c of await det.detect(v)) if (found(c.rawValue)) return;
    } catch { /* a frame that can't be read: try the next */ }
    setTimeout(tick, 180);
  };
  tick();
}
function stopScan() {
  scanning = false;
  scanStream?.getTracks().forEach((t) => t.stop());
  scanStream = null;
  setMode('setup');
}
function found(raw) {
  let u;
  try { u = new URL(raw, location.href); } catch { return false; }
  const sc = u.searchParams.get('scan'), id = u.searchParams.get('anchor');
  if (!/\/ar\.html$/.test(u.pathname) || !sc || !id) { $('scanMsg').textContent = 'That isn’t a Trailo marker. Try another.'; return false; }
  if (sc !== scanId) {
    if (S.dest && !u.searchParams.get('to')) u.searchParams.set('to', S.dest.id);
    location.href = u.href; return true;
  }
  const a = S.anchors.find((x) => x.id === id);
  if (!a) { $('scanMsg').textContent = 'That marker isn’t in this scan.'; return false; }
  stopScan(); setAnchor(a); setStep('from');
  return true;
}
$('scanBtn').onclick = startScan;
$('scanCancel').onclick = stopScan;

// ---------------------------------------------------------------- 2D fallback: map, steps and a compass arrow
const F = { pos: null, route: null, compass: null, align: null, bmp: null, view: null };
const TURN_ICON = { start: 'straight', arrive: 'arrive', left: 'left', right: 'right', 'slight left': 'slightLeft', 'slight right': 'slightRight' };
function showFallback() {
  F.pos = startPose().pos;
  $('compassBtn').textContent = S.start === 'lm' ? 'Face the landmark, then align compass' : 'Face the marker, then align compass';
  setMode('fallback');
  fbRoute();
}
function fbRoute() {
  F.route = plan(F.pos);
  const g = S.grid;
  if (!F.bmp) {
    const c = document.createElement('canvas'); c.width = g.w; c.height = g.h;
    const x = c.getContext('2d'), img = x.createImageData(g.w, g.h);
    let minI = g.w, maxI = 0, minJ = g.h, maxJ = 0;
    for (let k = 0; k < g.clr.length; k++) {
      const v = g.clr[k]; if (!v) continue;
      const i = k % g.w, j = (k / g.w) | 0;
      minI = Math.min(minI, i); maxI = Math.max(maxI, i); minJ = Math.min(minJ, j); maxJ = Math.max(maxJ, j);
      const t = Math.min(1, v / 80);
      img.data.set([37, 99, 235, 28 + Math.round(t * 60)], k * 4);
    }
    x.putImageData(img, 0, 0);
    F.bmp = c; F.box = [minI, minJ, maxI + 1, maxJ + 1];
  }
  drawFb();
  renderFbText();
}
function fbView(cv) {
  const [a, b, c, d] = F.box, g = S.grid, W = cv.clientWidth, H = cv.clientHeight, pad = 12;
  const sc = Math.min((W - 2 * pad) / (c - a), (H - 2 * pad) / (d - b));
  return { sc, ox: (W - (c - a) * sc) / 2 - a * sc, oy: (H - (d - b) * sc) / 2 - b * sc, g };
}
function drawFb() {
  const cv = $('fbMap'), dpr = Math.min(devicePixelRatio, 2);
  cv.width = cv.clientWidth * dpr; cv.height = cv.clientHeight * dpr;
  const x = cv.getContext('2d'); x.scale(dpr, dpr);
  const v = F.view = fbView(cv), g = S.grid;
  const px = (X, Z) => [v.ox + ((X - g.ox) / g.cell) * v.sc, v.oy + ((Z - g.oz) / g.cell) * v.sc];
  x.imageSmoothingEnabled = false;
  x.drawImage(F.bmp, v.ox, v.oy, g.w * v.sc, g.h * v.sc);
  if (F.route) {
    x.lineJoin = x.lineCap = 'round';
    for (const [w, col] of [[7, '#fff'], [4, '#2563eb']]) {
      x.lineWidth = w; x.strokeStyle = col; x.beginPath();
      F.route.display.forEach((p, i) => { const [a, b] = px(...p); i ? x.lineTo(a, b) : x.moveTo(a, b); });
      x.stroke();
    }
    const e = F.route.line[F.route.line.length - 1], [ex, ez] = px(...e);
    x.fillStyle = '#f04438'; x.beginPath(); x.arc(ex, ez, 6, 0, 7); x.fill();
    x.strokeStyle = '#fff'; x.lineWidth = 2; x.stroke();
  }
  const [mx, mz] = px(...F.pos), h = fbHeading();
  const a = Math.atan2(Math.cos(h), Math.sin(h));          // heading as a canvas angle (x right, z down)
  x.fillStyle = 'rgba(37,99,235,.18)'; x.beginPath(); x.moveTo(mx, mz); x.arc(mx, mz, 26, a - 0.5, a + 0.5); x.closePath(); x.fill();
  x.fillStyle = '#fff'; x.beginPath(); x.arc(mx, mz, 9, 0, 7); x.fill();
  x.fillStyle = '#2563eb'; x.beginPath(); x.arc(mx, mz, 6.5, 0, 7); x.fill();
}
// the heading the arrow uses: the compass once aligned, otherwise facing the marker
function fbHeading() {
  if (F.align && F.compass != null) return M.wrap(F.align.yaw - (F.compass - F.align.compass) * Math.PI / 180);
  return startPose().heading;
}
function renderFbText() {
  const r = F.route;
  if (!r) { text($('fbMain'), 'No path from here'); text($('fbSub'), 'Tap the map on open floor'); $('fbSteps').innerHTML = ''; return; }
  const h = fbHeading(), la = M.pointAt(r.line, Math.min(r.length, 1.5));
  const turn = M.turnTo(h, la.x - F.pos[0], la.z - F.pos[1]);
  arrowEl($('arrow2')).style.transform = `rotate(${turn}rad)`;
  text($('fbMain'), Math.abs(turn) > 2.2 ? 'Turn around' : Math.abs(turn) < 0.35 ? 'Straight ahead' : turn > 0 ? 'Turn right' : 'Turn left');
  text($('fbSub'), `${nav.fmtDist(r.length)} to ${S.dest.name} · ${nav.fmtEta(r.eta)}`);
  if (S.shown.steps !== r) {
    S.shown.steps = r;
    $('fbSteps').innerHTML = r.steps.map((s, i) => `<li${i === 0 ? ' class="on"' : ''}><span class="si">${icon(TURN_ICON[s.turn] || 'straight')}</span><div>${esc(s.text)}<div class="sd num">${nav.fmtDist(s.at)} from the start</div></div></li>`).join('');
  }
}
$('fbMap').addEventListener('click', (e) => {
  const cv = $('fbMap'), b = cv.getBoundingClientRect(), v = F.view;
  const X = v.g.ox + ((e.clientX - b.left - v.ox) / v.sc) * v.g.cell, Zc = v.g.oz + ((e.clientY - b.top - v.oy) / v.sc) * v.g.cell;
  const k = nav.snap(v.g, X, Zc, 12);
  if (k < 0) return toast('Tap on open floor.', true);
  F.pos = nav.centre(v.g, k); fbRoute();
});
$('fbBack').onclick = () => setMode('setup');
$('compassBtn').onclick = async () => {
  try {
    if (typeof DeviceOrientationEvent !== 'undefined' && DeviceOrientationEvent.requestPermission) {
      if ((await DeviceOrientationEvent.requestPermission()) !== 'granted') return toast('Compass permission was denied.', true);
    }
  } catch { return toast('The compass isn’t available.', true); }
  if (!F.listening) {
    F.listening = true;
    const on = (e) => {
      const h = e.webkitCompassHeading ?? (e.absolute && e.alpha != null ? 360 - e.alpha : null);
      if (h == null) return;
      F.compass = h; drawFb(); renderFbText();
    };
    addEventListener('deviceorientationabsolute', on, true);
    addEventListener('deviceorientation', on, true);
  }
  if (F.compass == null) return toast('Waiting for the compass. Move the phone a little and tap again.');
  F.align = { compass: F.compass, yaw: startPose().heading };
  toast('Compass aligned. The arrow now follows where you face.');
};
addEventListener('resize', () => { if (document.body.dataset.mode === 'fallback' && F.bmp) drawFb(); });

boot();
