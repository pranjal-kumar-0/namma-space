// AR landmarks, editor side. A landmark is a big known feature (the main door) marked by two floor points A and B. In AR the
// visitor taps the same two points on the real thing, which fixes where they stand and which way they face (ar_math.js).
// This module is the viewer's tool for adding, editing and drawing them; index.html only wires it in (see init's ctx).
//   stored as a place: {id, name, kind: 'landmark', category: 'landmark', a: [x, y, z], b: [x, y, z], pos: midpoint, hint?, photo?}
import * as THREE from 'three';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { icon } from './icons.js';
import { savePoi, deletePoi } from './pois.js';

export const is = (p) => p?.kind === 'landmark';
const MIN = 0.3, MAX = 20;                          // metres between A and B, as the server checks
const EYE = 1.5, SHOT_W = 480, SHOT_H = 360;
const BLUE = 0x2563eb;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dist2 = (a, b) => Math.hypot(b[0] - a[0], b[2] - a[2]);
const fmt = (m) => `${m.toFixed(2)} m`;

let C = null;                                        // the viewer's context, see init
const L = { on: false, pts: [], cursor: null, edit: null, phase: '', form: null, saved: [], pins: [], frame: null };
let G, P;                                            // saved landmarks, and the one being picked
const mats = {
  line: new THREE.LineBasicMaterial({ color: BLUE, depthTest: false, transparent: true }),
  dot: new THREE.MeshBasicMaterial({ color: BLUE, depthTest: false }),
};

const CSS = `
  .lm-pin { pointer-events: none; }
  .lm-pin button { pointer-events: auto; display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 10px 0 6px; border: 0; border-radius: 999px;
    background: #fff; color: var(--text); font: 600 12px/1 var(--font); box-shadow: 0 0 0 1.5px var(--accent), 0 2px 6px rgba(15, 23, 42, .16); cursor: pointer; transform: translateY(-16px); white-space: nowrap; }
  .lm-pin button svg { width: 16px; height: 16px; color: var(--accent); }
  body.lm-pick .lm-pin button { pointer-events: none; }
  .lm-dot { width: 24px; height: 24px; border-radius: 50%; background: var(--accent); color: #fff; border: 2.5px solid #fff; display: grid; place-items: center;
    font: 700 12px/1 var(--font); box-shadow: 0 2px 6px rgba(15, 23, 42, .3); pointer-events: none; }
  .lm-dist { padding: 3px 8px; border-radius: 999px; background: #fff; color: var(--accent); font: 600 12px/1 var(--font); box-shadow: 0 1px 4px rgba(15, 23, 42, .2); pointer-events: none;
    font-variant-numeric: tabular-nums; transform: translateY(-14px); }
  .lm-shot { position: relative; border-radius: var(--r-md, 12px); overflow: hidden; border: 1px solid var(--border); background: var(--subtle); aspect-ratio: 4 / 3; }
  .lm-shot img { display: block; width: 100%; height: 100%; object-fit: cover; }
  .lm-shot .none { position: absolute; inset: 0; display: grid; place-items: center; color: var(--text-2); font-size: 13px; }
  .lm-row { display: flex; gap: 8px; }
  .lm-row .btn { flex: 1; }
  .lm-foot { display: flex; gap: 4px; padding: 8px 10px 0; margin: 12px 6px 0; border-top: 1px solid var(--border); }
  .lm-tip { margin: 0; font-size: 12.5px; color: var(--text-2); }
  @media (max-width: 820px) { #drawBar .dm { white-space: normal; } }
`;

// ---------------------------------------------------------------- setup
// ctx: { scene, camera, controls, renderer, layers, $, toast, getScan(), reload(), sheetHead(title, sub, chip), showSheet(), closeSheet(),
//        sheetOpen(), peek(), stopOthers(), walkable(x, z) }
export function init(ctx) {
  C = ctx;
  const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
  G = new THREE.Group(); P = new THREE.Group();
  G.renderOrder = P.renderOrder = 9;
  C.scene.add(G, P);
  const el = C.renderer.domElement;
  let down = null;
  el.addEventListener('pointerdown', (e) => { down = [e.clientX, e.clientY]; }, true);
  el.addEventListener('pointerup', (e) => {
    if (!L.on || L.phase !== 'pick') return;
    e.stopImmediatePropagation();
    if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 5) return;      // a drag is an orbit, not a click
    pick(e.clientX, e.clientY);
  }, true);
  el.addEventListener('pointermove', (e) => {
    if (!L.on || L.phase !== 'pick' || L.pts.length !== 1) return;
    L.cursor = hit(e.clientX, e.clientY); drawPick();
  });
  C.$('addLandmark').onclick = () => (L.on && L.phase === 'pick' ? cancel({ reopen: false }) : start());
  for (const id of ['addPlace', 'addZone', 'addAnchor']) C.$(id)?.addEventListener('click', () => { if (L.on) cancel({ reopen: false }); }, true);
  // the shared draw bar: Undo and cancel act on the landmark while it is up
  C.$('drawUndo').addEventListener('click', (e) => { if (L.on) { e.stopImmediatePropagation(); undo(); } }, true);
  C.$('drawCancel').addEventListener('click', (e) => { if (L.on) { e.stopImmediatePropagation(); cancel(); } }, true);
  addEventListener('keydown', (e) => {
    if (!L.on || e.target.closest?.('input, select, textarea')) return;
    if (e.key === 'Escape') { e.preventDefault(); cancel(); }
    else if (e.key === 'Backspace' || (e.key === 'z' && (e.ctrlKey || e.metaKey))) { e.preventDefault(); undo(); }
  }, true);
  C.$('card').addEventListener('click', (e) => { if (e.target.closest('.x') && L.on) cancel({ close: false, reopen: false }); }, true);
  C.$('card').addEventListener('click', onCard);
}

// Takes the landmarks out of the places list (they are not searchable or pinned) and draws them. Returns the other places.
export function sync(all) {
  L.saved = all.filter(is);
  if (!G) return all.filter((p) => !is(p));
  for (const o of [...G.children]) { G.remove(o); o.geometry?.dispose?.(); }
  for (const p of L.pins) p.element.remove();
  L.pins = [];
  for (const p of L.saved) {
    const a = new THREE.Vector3(...p.a), b = new THREE.Vector3(...p.b);
    G.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([a, b]), mats.line));
    for (const q of [a, b]) { const m = new THREE.Mesh(new THREE.SphereGeometry(0.035, 12, 8), mats.dot); m.position.copy(q); m.renderOrder = 9; G.add(m); }
    const el = document.createElement('div'); el.className = 'lm-pin';
    const btn = document.createElement('button'); btn.type = 'button'; btn.innerHTML = icon('landmarkL'); btn.append(p.name);
    btn.addEventListener('click', (e) => { e.stopPropagation(); open(p, true); });
    btn.addEventListener('pointerdown', (e) => e.stopPropagation());
    el.appendChild(btn);
    const pin = new CSS2DObject(el); pin.position.copy(a).add(b).multiplyScalar(0.5); pin.position.y += 0.05;
    G.add(pin); L.pins.push(pin);
  }
  return all.filter((p) => !is(p));
}
export const setVisible = (v) => { if (G) G.visible = v; };
export const active = () => L.on;
export const debug = () => ({ C, L });                   // for the headless screenshot tests

// ---------------------------------------------------------------- picking A and B
function hit(cx, cy) {
  const r = C.renderer.domElement.getBoundingClientRect();
  const ray = new THREE.Raycaster();
  ray.setFromCamera(new THREE.Vector2(((cx - r.left) / r.width) * 2 - 1, -((cy - r.top) / r.height) * 2 + 1), C.camera);
  const targets = ['mesh', 'points', 'floor', 'objects'].map((k) => C.layers[k]).filter((g) => g.visible);
  const h = ray.intersectObjects(targets, true).find((x) => !x.object.isLine && !x.object.isPoints);
  const p = h ? h.point : ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), new THREE.Vector3());
  return p ? [+p.x.toFixed(3), +Math.max(0, p.y).toFixed(3), +p.z.toFixed(3)] : null;
}

function bar() {
  const b = C.$('drawBar');
  b.hidden = !(L.on && L.phase === 'pick');
  if (b.hidden) return;
  b.querySelector('.di').innerHTML = icon('landmark');
  C.$('drawMsg').textContent = L.pts.length ? 'Now click point B, e.g. the right side of the door' : 'Click point A: where the landmark meets the floor, e.g. the left side of the door';
  C.$('drawSub').textContent = 'Points on the floor work best. Backspace undoes, Esc cancels.';
  C.$('drawUndo').hidden = false; C.$('drawDone').hidden = true;
  C.$('drawUndo').disabled = !L.pts.length;
}

function start(edit = null) {
  if (!C.getScan()) return;
  C.stopOthers();
  if (C.sheetOpen()) C.closeSheet();
  Object.assign(L, { on: true, pts: [], cursor: null, edit, phase: 'pick', form: null });
  document.body.classList.add('placing', 'anchoring', 'lm-pick');
  C.$('addLandmark').classList.add('on');
  C.peek();
  drawPick(); bar();
}
function stop() {
  L.on = false; L.phase = ''; L.pts = []; L.cursor = null;
  document.body.classList.remove('placing', 'anchoring', 'lm-pick');
  C.$('addLandmark').classList.remove('on');
  const b = C.$('drawBar'); b.hidden = true;
  b.querySelector('.di').innerHTML = icon('zone');
  C.$('drawUndo').hidden = C.$('drawDone').hidden = false;
  clearPick();
}
// Leave the tool. `close`: also close the sheet; `reopen`: go back to the landmark being edited, if any.
function cancel({ close = true, reopen = true } = {}) {
  if (!L.on) return;
  const id = L.form?.id || L.edit?.id;
  stop(); L.form = null; L.edit = null;
  if (close) C.closeSheet();
  const p = reopen && id && L.saved.find((x) => x.id === id);
  if (p) open(p, false);
}
function undo() {
  if (L.phase === 'form') return;
  if (L.pts.length) L.pts.pop();
  L.cursor = null; drawPick(); bar();
}
function pick(cx, cy) {
  const p = hit(cx, cy);
  if (!p) return;
  if (L.pts.length === 1 && dist2(L.pts[0], p) < MIN) return C.toast(`Click further along the landmark, at least ${MIN} m from A.`, true);
  if (L.pts.length === 1 && dist2(L.pts[0], p) > MAX) return C.toast(`A and B can be at most ${MAX} m apart.`, true);
  L.pts.push(p); L.cursor = null;
  drawPick(); bar();
  if (L.pts.length === 2) finishPick();
}

// ---------------------------------------------------------------- drawing A, B and the line between them
const dotEl = (t) => { const d = document.createElement('div'); d.className = 'lm-dot'; d.textContent = t; return d; };
function clearPick() {
  for (const o of [...P.children]) { P.remove(o); o.element?.remove(); o.geometry?.dispose?.(); }
}
function drawPick(pts = L.pts) {
  clearPick();
  pts.forEach((p, i) => { const o = new CSS2DObject(dotEl('AB'[i])); o.position.set(...p); P.add(o); });
  const end = pts.length === 2 ? pts[1] : pts.length === 1 && L.cursor ? L.cursor : null;
  if (pts[0] && end) {
    P.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(...pts[0]), new THREE.Vector3(...end)]), mats.line));
    const d = document.createElement('div'); d.className = 'lm-dist'; d.textContent = fmt(dist2(pts[0], end));
    const o = new CSS2DObject(d); o.position.set((pts[0][0] + end[0]) / 2, (pts[0][1] + end[1]) / 2 + 0.04, (pts[0][2] + end[2]) / 2); P.add(o);
  }
}

// ---------------------------------------------------------------- framing and the picture
// The spot to shoot from: 2.5 to 3 m back from the A-B midpoint on the walkable side, at eye height, looking at the midpoint.
function framePose(a, b, flip = false) {
  const mx = (a[0] + b[0]) / 2, mz = (a[2] + b[2]) / 2, w = dist2(a, b);
  const n = [-(b[2] - a[2]) / w, (b[0] - a[0]) / w];                   // a normal of the A-B line, in the floor plane
  const reach = (s) => ([3, 2.75, 2.5, 2, 1.5, 1].find((d) => C.walkable(mx + n[0] * s * d, mz + n[1] * s * d)) || 0);
  const [r1, r2] = [reach(1), reach(-1)];
  let side = r1 !== r2 ? (r1 > r2 ? 1 : -1)
    : ((C.camera.position.x - mx) * n[0] + (C.camera.position.z - mz) * n[1] >= 0 ? 1 : -1);   // no map: the viewer's side
  if (flip) side = -side;
  const d = Math.min(7, Math.max(2.75, w * 0.8));                     // a wide landmark needs more room to fit
  return { pos: new THREE.Vector3(mx + n[0] * side * d, EYE, mz + n[1] * side * d), target: new THREE.Vector3(mx, 0.75, mz) };
}
let anim = 0;
function flyTo(pos, target, ms = 700) {
  const p0 = C.camera.position.clone(), q0 = C.controls.target.clone(), t0 = performance.now(), id = ++anim;
  const set = () => { C.camera.position.copy(pos); C.controls.target.copy(target); L.frame = { pos: pos.clone(), target: target.clone() }; };
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) { set(); return Promise.resolve(); }
  return new Promise((res) => {
    const step = () => {
      if (id !== anim) return res();                                  // another flight took over
      const t = Math.min(1, (performance.now() - t0) / ms), e = t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2;
      C.camera.position.lerpVectors(p0, pos, e); C.controls.target.lerpVectors(q0, target, e);
      if (t < 1) requestAnimationFrame(step); else { set(); res(); }
    };
    step();
  });
}

// Render the scene from `pos` looking at `target` into a 480x360 JPEG with A and B drawn as labelled circles.
function snapshot(pos, target, a, b) {
  const cam = new THREE.PerspectiveCamera(60, SHOT_W / SHOT_H, 0.05, 80);
  cam.position.copy(pos); cam.lookAt(target); cam.updateMatrixWorld(true);
  const r = C.renderer, keep = new Set([C.layers.mesh, C.layers.points, C.layers.floor, C.layers.walls, C.layers.objects]);
  const hidden = [];
  for (const o of C.scene.children) if (!o.isLight && !keep.has(o) && o.visible) { o.visible = false; hidden.push(o); }
  const clip = r.clippingPlanes, pr = r.getPixelRatio(), size = r.getSize(new THREE.Vector2());
  r.clippingPlanes = []; r.setPixelRatio(1); r.setSize(SHOT_W, SHOT_H, false);
  r.render(C.scene, cam);
  const cv = document.createElement('canvas'); cv.width = SHOT_W; cv.height = SHOT_H;
  const x = cv.getContext('2d'); x.drawImage(r.domElement, 0, 0, SHOT_W, SHOT_H);
  r.clippingPlanes = clip; r.setPixelRatio(pr); r.setSize(size.x, size.y, false);
  for (const o of hidden) o.visible = true;
  const scr = [a, b].map((p) => { const v = new THREE.Vector3(...p).project(cam); return [(v.x + 1) / 2 * SHOT_W, (1 - v.y) / 2 * SHOT_H, v.z < 1]; });
  if (scr[0][2] && scr[1][2]) {
    x.lineWidth = 3; x.strokeStyle = '#2563eb'; x.lineCap = 'round';
    x.beginPath(); x.moveTo(scr[0][0], scr[0][1]); x.lineTo(scr[1][0], scr[1][1]); x.stroke();
  }
  scr.forEach(([px, py, ok], i) => {
    if (!ok) return;
    x.fillStyle = '#fff'; x.beginPath(); x.arc(px, py, 15, 0, 7); x.fill();
    x.fillStyle = '#2563eb'; x.beginPath(); x.arc(px, py, 12, 0, 7); x.fill();
    x.fillStyle = '#fff'; x.font = '700 14px Inter, system-ui, sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillText('AB'[i], px, py + 0.5);
  });
  let q = 0.7, url = cv.toDataURL('image/jpeg', q);
  while (url.length > 110 * 1024 && q > 0.3) url = cv.toDataURL('image/jpeg', (q -= 0.1));
  return url;
}

async function finishPick() {
  const [a, b] = L.pts, edit = L.edit;
  L.phase = 'form';
  document.body.classList.remove('lm-pick');
  C.$('drawBar').hidden = true;
  L.form = { id: edit?.id, a, b, name: edit?.name || '', hint: edit?.hint || '', photo: null, flip: false };
  await shoot(false);
  form();
}
// Take (or retake) the picture: from the user's own view if they moved the camera since the last framing, otherwise from the
// default spot (a retake alternates sides).
async function shoot(retake) {
  const F = L.form, moved = retake && L.frame && (C.camera.position.distanceTo(L.frame.pos) > 0.05 || C.controls.target.distanceTo(L.frame.target) > 0.05);
  if (moved) { F.photo = snapshot(C.camera.position.clone(), C.controls.target.clone(), F.a, F.b); return; }
  if (retake) F.flip = !F.flip;
  const f = framePose(F.a, F.b, !!F.flip);
  await flyTo(f.pos, f.target);
  F.photo = snapshot(f.pos, f.target, F.a, F.b);
}

// ---------------------------------------------------------------- the sheet
function form() {
  const f = L.form, ex = !!f.id;
  C.$('card').innerHTML = C.sheetHead(ex ? 'Edit landmark' : 'New landmark', `${fmt(dist2(f.a, f.b))} wide`) + `<div class="vb">
    <form class="form" id="poiForm">
      <label>Name <input class="input" name="name" required maxlength="60" value="${esc(f.name)}" placeholder="e.g. Main entrance"></label>
      <label><span>Hint <small>optional</small></span><input class="input" name="hint" maxlength="120" value="${esc(f.hint)}" placeholder="e.g. Glass double door next to reception"></label>
      <div class="lm-shot">${f.photo ? `<img alt="The landmark with points A and B marked" src="${f.photo}">` : '<span class="none">No picture yet</span>'}</div>
      ${dist2(f.a, f.b) < 0.8 ? '<p class="lm-tip"><b>Narrow landmark.</b> Aligning on something under 0.8 m wide can leave the heading a few degrees off. A wider one, like a double door or a stretch of wall, works better.</p>' : ''}
      <p class="lm-tip">Visitors see this picture in AR. Orbit the view first to choose another angle, then retake.</p>
      <div class="lm-row"><button type="button" class="btn" data-lm="retake">${icon('camL')}Retake picture</button><button type="button" class="btn" data-lm="repick">${icon('landmarkL')}Re-pick points</button></div>
      <div class="acts"><button class="btn primary">Save landmark</button><button type="button" class="btn" data-lm="cancel">Cancel</button></div>
    </form>
    ${ex ? `<div class="lm-foot"><button class="btn ghost sm danger" data-lm="del">${icon('delL')}Delete</button></div>` : ''}</div>`;
  C.showSheet();
  const fm = C.$('poiForm');
  fm.onsubmit = save;
  if (!ex) fm.name.focus();
}
async function save(e) {
  e.preventDefault();
  const f = L.form, fm = e.target;
  f.name = fm.name.value.trim(); f.hint = fm.hint.value.trim();
  const body = { id: f.id, name: f.name, category: 'landmark', kind: 'landmark', aliases: [], a: f.a, b: f.b, pos: f.a.map((v, i) => (v + f.b[i]) / 2), hint: f.hint || null, photo: f.photo };
  try {
    const saved = await savePoi(C.getScan(), body);
    stop(); L.form = null;
    await C.reload();
    open(L.saved.find((p) => p.id === saved.id) || saved, false);
    C.toast(`Saved ${saved.name}.`);
  } catch (err) { C.toast(err.message, true); }
}
async function onCard(e) {
  const a = e.target.closest('[data-lm]');
  if (!a || !L.form) return;
  const act = a.dataset.lm, fm = C.$('poiForm');
  if (fm) { L.form.name = fm.name.value; L.form.hint = fm.hint.value; }
  if (act === 'retake') { a.disabled = true; await shoot(true); form(); }
  else if (act === 'repick') start({ id: L.form.id, name: L.form.name, hint: L.form.hint, a: L.form.a, b: L.form.b, photo: L.form.photo });
  else if (act === 'cancel') cancel();
  else if (act === 'del') {
    try { await deletePoi(C.getScan(), L.form.id); const n = L.form.name; cancel({ reopen: false }); await C.reload(); C.toast(`Deleted ${n}.`); }
    catch (err) { C.toast(err.message, true); }
  }
}

// Open a saved landmark for editing (its pin was clicked).
export function open(poi, focus = true) {
  if (L.on) stop();
  C.stopOthers();
  Object.assign(L, { on: true, phase: 'form', edit: null, pts: [] });  // the form owns the tool until it is closed or saved
  L.form = { id: poi.id, a: poi.a, b: poi.b, name: poi.name, hint: poi.hint || '', photo: poi.photo || null, flip: false };
  form();
  if (focus) { const f = framePose(poi.a, poi.b); flyTo(f.pos, f.target); }
}
