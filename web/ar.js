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

const S = { grid: null, pois: [], anchors: [], anchor: null, dest: null, search: () => [], field: null, xr: false,
  cal: null, samples: [], route: null, lastReroute: 0, arrived: false, session: null, wantScan: false, me: null, shown: {}, sim: null };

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

async function boot() {
  if (!scanId) return fatal('No scan chosen', 'Open this page from a marker’s QR code, or from the AR button on a place in the viewer.');
  let job, grid, pois;
  try {
    [job, grid, pois] = await Promise.all([
      fetch(`/api/jobs/${encodeURIComponent(scanId)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetch(base + 'nav.json').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetchPois(scanId),
    ]);
  } catch { return fatal('Couldn’t load this scan', 'Check your connection and the scan id in the address.'); }
  if (!grid) return fatal('This scan has no walkable map', 'Directions need nav.json. Rebuild the scan, then reload.');
  S.job = job; S.grid = nav.loadGrid(grid);
  $('scanName').textContent = job?.name || scanId;
  S.anchors = pois.filter((p) => p.kind === 'anchor');
  S.pois = pois.filter((p) => p.kind !== 'anchor');
  S.search = makeSearch(S.pois);
  S.xr = SIM || !!(await navigator.xr?.isSessionSupported?.('immersive-ar').catch(() => false));
  $('noXr').hidden = S.xr;
  $('startLabel').textContent = S.xr ? 'Start AR' : 'Show route';
  $('scanBtn').hidden = !('BarcodeDetector' in window);
  const sel = $('anchorSel');
  sel.innerHTML = `<option value="">${S.anchors.length ? 'Choose a marker' : 'No markers yet'}</option>`
    + S.anchors.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('');
  sel.disabled = !S.anchors.length;
  setAnchor(S.anchors.find((a) => a.id === P.get('anchor')) || null, false);
  const to = P.get('to');
  if (to) {
    const hit = S.pois.find((p) => p.id === to) || S.search(to)[0]?.poi;
    if (hit) S.dest = hit;
  }
  renderList();
  syncStart();
  if (SIM && P.get('auto') === '1' && S.anchor && S.dest) start();
}

function setAnchor(a, announce = true) {
  S.anchor = a;
  $('anchorSel').value = a?.id || '';
  $('fromChip').innerHTML = icon('qrL');
  text($('fromName'), a ? a.name : 'No marker yet');
  text($('fromSub'), a ? 'Marker found. Stand here and point the phone at it.' : 'Scan the marker you are standing at');
  S.field = null;
  if (a && S.grid) { const k = nav.snap(S.grid, ...standOf(a)); if (k >= 0) S.field = nav.distanceField(S.grid, k); }
  if (announce && a) toast(`Marker found: ${a.name}`);
  renderList(); syncStart();
}
function keepUrl() {
  const u = new URL(location.href);
  S.anchor ? u.searchParams.set('anchor', S.anchor.id) : u.searchParams.delete('anchor');
  S.dest ? u.searchParams.set('to', S.dest.id) : u.searchParams.delete('to');
  history.replaceState(null, '', u);
}
function syncStart() {
  const ok = !!(S.anchor && S.dest && S.grid);
  $('startBtn').disabled = !ok;
  $('startHint').textContent = !S.anchor ? 'Choose the marker you are standing at.' : !S.dest ? 'Choose where you want to go.'
    : S.xr ? 'Stand at the marker and point the phone straight at it, then tap Start AR.' : 'This shows the route on a map and a compass arrow.';
  keepUrl();
}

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
let renderer, scene, camera, root, chevBlue, chevWhite, pinGroup, pinHead;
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
  if (vp) {
    if (!S.cal) {                                   // taken at the marker, phone pointed straight at it: average ~15 tracked poses
      if (!vp.emulated) S.samples.push({ pos: vp.pos, heading: M.headingXR(vp.fwd, vp.up) });
      if (S.samples.length < CAL_FRAMES) { text($('navMain'), 'Hold still…'); text($('navSub'), 'Pointing at the marker'); return renderer.render(scene, camera); }
      const avg = M.averagePoses(S.samples);
      S.samples = [];
      S.cal = M.calibrate(avg.pos, avg.heading, S.anchor);
      placeRoot();
      flash(`Aligned at ${S.anchor.name}`);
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
    } else if (!had) { text($('navMain'), 'No path from here'); text($('navSub'), 'Walk back to the marker and recalibrate'); }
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
  S.cal = null; S.samples = []; S.route = null; S.arrived = false; S.me = null; S.shown = {};
  $('arrived').hidden = true; $('nav').hidden = false; $('liveBar').hidden = false;
  if (pinGroup) pinGroup.visible = false;
  if (chevBlue) chevBlue.count = chevWhite.count = 0;
  text($('navMain'), 'Hold still…'); text($('navSub'), 'Pointing at the marker');
}

async function start() {
  if (!S.anchor || !S.dest) return;
  if (!S.xr) return showFallback();
  resetLive();
  initThree();
  if (SIM) return startSim();
  try {
    const session = await navigator.xr.requestSession('immersive-ar', {
      requiredFeatures: ['local-floor', 'dom-overlay'], domOverlay: { root: $('hud') } });
    renderer.xr.setReferenceSpaceType('local-floor');
    await renderer.xr.setSession(session);
    S.session = session;
    session.addEventListener('end', onXrEnd);
    setMode('live');
    renderer.setAnimationLoop(frame);
  } catch (e) {
    toast(`Couldn’t start AR: ${e.message || e}`, true);
    setMode('setup');
  }
}
function onXrEnd() {
  renderer.setAnimationLoop(null);
  S.session = null;
  if (S.wantScan) { S.wantScan = false; startScan(); } else setMode('setup');
}
function endLive() {
  if (S.session) return S.session.end();
  if (S.sim) { renderer.setAnimationLoop(null); $('gl').classList.remove('sim'); S.sim = null; }
  if (S.wantScan) { S.wantScan = false; return startScan(); }
  setMode('setup');
}
$('startBtn').onclick = start;
$('endBtn').onclick = endLive;
$('doneBtn').onclick = endLive;
$('recalBtn').onclick = () => {
  S.wantScan = !$('scanBtn').hidden;               // BarcodeDetector present: go straight to the camera scan
  if (!S.wantScan) toast('This browser can’t scan markers. Pick one from the list.');
  endLive();
};

// ---------------------------------------------------------------- desktop simulation (?sim=1)
// The simulated phone starts at an arbitrary pose in its own "XR space" so the calibration does real work.
function startSim() {
  S.sim = { pos: [1.3, 1.45, -0.7], yaw: 0.5, pitch: -0.12, keys: new Set(), last: performance.now() };
  $('gl').classList.add('sim');
  setMode('live');
  loadSimModel();
  renderer.setAnimationLoop((t, f) => { stepSim(); frame(t, f); });
  window.__ar = { S, M, nav, root, camera, THREE };
}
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
  if (!S.sim || !(e.buttons & 1)) return;
  S.sim.yaw -= e.movementX * 0.005; S.sim.pitch = Math.max(-1.3, Math.min(1.3, S.sim.pitch - e.movementY * 0.005));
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
    simModel = gltf.scene; root.add(simModel);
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
  if (!/\/ar\.html$/.test(u.pathname) || !sc || !id) { $('scanMsg').textContent = 'That isn’t a Room3D marker. Try another.'; return false; }
  if (sc !== scanId) {
    if (S.dest && !u.searchParams.get('to')) u.searchParams.set('to', S.dest.id);
    location.href = u.href; return true;
  }
  const a = S.anchors.find((x) => x.id === id);
  if (!a) { $('scanMsg').textContent = 'That marker isn’t in this scan.'; return false; }
  stopScan(); setAnchor(a);
  return true;
}
$('scanBtn').onclick = startScan;
$('scanCancel').onclick = stopScan;

// ---------------------------------------------------------------- 2D fallback: map, steps and a compass arrow
const F = { pos: null, route: null, compass: null, align: null, bmp: null, view: null };
const TURN_ICON = { start: 'straight', arrive: 'arrive', left: 'left', right: 'right', 'slight left': 'slightLeft', 'slight right': 'slightRight' };
function showFallback() {
  F.pos = standOf(S.anchor);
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
  return M.wrap(S.anchor.yaw + Math.PI);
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
  F.align = { compass: F.compass, yaw: M.wrap(S.anchor.yaw + Math.PI) };
  toast('Compass aligned. The arrow now follows where you face.');
};
addEventListener('resize', () => { if (document.body.dataset.mode === 'fallback' && F.bmp) drawFb(); });

boot();
