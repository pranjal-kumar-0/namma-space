// Fix walkable area, editor side. A scan made with a door closed has no way through it, so the admin draws the missing
// doorway by hand (or blocks an area that people must not route through). Edits live in outputs/<id>/nav_edits.json and
// the server rebuilds the walkable grid with them (roomkit/nav.py). index.html only wires this in (see init's ctx).
//   {open: [{id, a: [x, z], b: [x, z], width}], block: [{id, polygon: [[x, z], ...]}]}
// An open item is walked from a (one side of the door) to b (the other); the strip is `width` wide and runs 0.5 m past both.
import * as THREE from 'three';
import { icon } from './icons.js';
import * as PL from './placing.js';

export const EXTEND = 0.5;                          // metres the strip runs past each clicked point, as roomkit/nav.py
export const WIDTH = { min: 0.6, max: 2.0, step: 0.1, start: 1.0 };

// The four corners of an open strip: a to b, `w` wide, extended past both ends.
export function stripRect(a, b, w) {
  const dx = b[0] - a[0], dz = b[1] - a[1], L = Math.hypot(dx, dz) || 1, ux = dx / L, uz = dz / L, nx = -uz * w / 2, nz = ux * w / 2;
  const p = [a[0] - ux * EXTEND, a[1] - uz * EXTEND], q = [b[0] + ux * EXTEND, b[1] + uz * EXTEND];
  return [[p[0] + nx, p[1] + nz], [q[0] + nx, q[1] + nz], [q[0] - nx, q[1] - nz], [p[0] - nx, p[1] - nz]];
}
export function inPoly(poly, x, z) {
  let inside = false;
  poly.forEach(([ax, az], i) => {
    const [bx, bz] = poly[(i + poly.length - 1) % poly.length];
    if ((az > z) !== (bz > z) && x < (bx - ax) * (z - az) / (bz - az) + ax) inside = !inside;
  });
  return inside;
}
const area = (poly) => Math.abs(poly.reduce((s, p, i) => s + poly[(i + poly.length - 1) % poly.length][0] * p[1] - p[0] * poly[(i + poly.length - 1) % poly.length][1], 0) / 2);
const crosses = (poly) => {
  const n = poly.length, cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  for (let i = 0; i < n; i++) for (let j = i + 2; j < n; j++) {
    if (i === 0 && j === n - 1) continue;
    const a = poly[i], b = poly[(i + 1) % n], c = poly[j], d = poly[(j + 1) % n];
    if ((cr(c, d, a) > 0) !== (cr(c, d, b) > 0) && (cr(a, b, c) > 0) !== (cr(a, b, d) > 0)) return true;
  }
  return false;
};

const CSS = `
  #navBar { position: absolute; top: var(--gap); left: 50%; transform: translateX(-50%); z-index: 11; display: grid; gap: 8px;
    padding: 8px; border-radius: var(--r-lg); max-width: calc(100vw - 2 * var(--gap)); animation: rise var(--med) var(--ease); }
  #navBar[hidden] { display: none; }
  #navBar .nb-top, #navBar .nb-row { display: flex; align-items: center; gap: 8px; }
  #navBar .nb-top { padding: 0 0 0 4px; }
  #navBar .di { width: 36px; height: 36px; border-radius: 10px; background: var(--accent-soft); color: var(--accent); display: grid; place-items: center; flex: none; }
  #navBar .di svg { width: 20px; height: 20px; }
  #navBar .dt { display: grid; min-width: 0; flex: 1; margin-left: 4px; }
  @media (min-width: 821px) { #navBar .dt { min-width: 300px; } }
  #navBar .dm { font-weight: 600; white-space: nowrap; }
  #navBar .ds { font-size: 12.5px; color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #navBar.warn .di { background: #fef3c7; color: #b45309; }
  #navBar .nb-row { flex-wrap: wrap; padding: 0 2px 2px; }
  #navBar .seg { display: inline-flex; padding: 2px; gap: 2px; background: var(--subtle); border: 1px solid var(--border); border-radius: 999px; }
  #navBar .seg button { height: 28px; padding: 0 12px; border: 0; border-radius: 999px; background: none; font: inherit; font-size: 13px; font-weight: 600;
    color: var(--text-2); cursor: pointer; white-space: nowrap; }
  #navBar .seg button[aria-pressed=true] { background: var(--surface); color: var(--accent); box-shadow: 0 1px 2px rgba(15, 23, 42, .12); }
  #navBar .step { display: inline-flex; align-items: center; gap: 2px; font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; }
  #navBar .step span { min-width: 54px; text-align: center; }
  #navBar .step[hidden] { display: none; }
  #navBar .sp { flex: 1; }
  #navBar [hidden] { display: none !important; }
  #navBar .btn.danger { color: var(--danger); }
  body.navediting #view { cursor: crosshair; }
  body.navediting .poi .pin, body.navediting .poi .zl { pointer-events: none; }
`;

let C = null;                                       // the viewer's context, see init
const S = { on: false, tool: 'open', width: WIDTH.start, pts: [], cursor: null, edits: { open: [], block: [] }, sel: null, busy: false, navWas: true, down: null };
let bar, G;                                         // the bar, the overlay group
const Y = 0.04;
const mats = {};
const el = (sel) => bar.querySelector(sel);

export const on = () => S.on;
const fmtM = (v) => `${v.toFixed(1)} m`;

function build() {
  const st = document.createElement('style'); st.textContent = CSS; document.head.append(st);
  bar = document.createElement('div');
  bar.id = 'navBar'; bar.className = 'float'; bar.hidden = true; bar.setAttribute('role', 'status');
  bar.innerHTML = `
    <div class="nb-top">
      <span class="di">${icon('doorL')}</span>
      <span class="dt"><span class="dm"></span><span class="ds"></span></span>
      <button class="btn sm" data-a="top">${icon('topL')}Top view</button>
      <button class="ib" data-a="close" aria-label="Close">${icon('xs')}</button>
    </div>
    <div class="nb-row">
      <span class="seg" role="group" aria-label="Tool">
        <button data-tool="open" aria-pressed="true">Open a doorway</button>
        <button data-tool="block" aria-pressed="false">Block an area</button>
      </span>
      <span class="step" data-step aria-label="Doorway width">
        <button class="ib" data-a="narrower" aria-label="Narrower">&minus;</button><span></span><button class="ib" data-a="wider" aria-label="Wider">+</button>
      </span>
      <span class="sp"></span>
      <button class="btn sm" data-a="undo">${icon('undo')}Undo</button>
      <button class="btn sm danger" data-a="delete" hidden>${icon('delL')}Delete</button>
      <button class="btn sm primary" data-a="save">Save</button>
    </div>`;
  document.body.append(bar);
  bar.addEventListener('click', (e) => {
    const t = e.target.closest('[data-tool]'), a = e.target.closest('[data-a]')?.dataset.a;
    if (t) return setTool(t.dataset.tool);
    if (a === 'close') stop();
    else if (a === 'top') C.topView();
    else if (a === 'undo') undo();
    else if (a === 'save') save();
    else if (a === 'delete') del();
    else if (a === 'narrower' || a === 'wider') setWidth(S.width + (a === 'wider' ? 1 : -1) * WIDTH.step);
  });
  G = new THREE.Group(); G.renderOrder = 8; G.visible = false; C.scene.add(G);
  const c = document.createElement('canvas'); c.width = c.height = 32;
  const x = c.getContext('2d'); x.strokeStyle = 'rgba(220,38,38,.85)'; x.lineWidth = 3;
  for (const o of [-32, 0, 32]) { x.beginPath(); x.moveTo(o, 32); x.lineTo(o + 32, 0); x.stroke(); }
  const tex = new THREE.CanvasTexture(c); tex.wrapS = tex.wrapT = THREE.RepeatWrapping; tex.colorSpace = THREE.SRGBColorSpace;
  const base = { depthTest: false, depthWrite: false, transparent: true, side: THREE.DoubleSide };
  Object.assign(mats, {
    hatch: new THREE.MeshBasicMaterial({ ...base, map: tex, color: 0xffffff }),
    redFill: new THREE.MeshBasicMaterial({ ...base, color: 0xdc2626, opacity: 0.16 }),
    blueFill: new THREE.MeshBasicMaterial({ ...base, color: 0x2563eb, opacity: 0.16 }),
    blueSel: new THREE.MeshBasicMaterial({ ...base, color: 0x2563eb, opacity: 0.34 }),
    redSel: new THREE.MeshBasicMaterial({ ...base, color: 0xdc2626, opacity: 0.3 }),
    dash: new THREE.LineDashedMaterial({ color: 0x2563eb, dashSize: 0.14, gapSize: 0.09, depthTest: false, transparent: true }),
    redLine: new THREE.LineBasicMaterial({ color: 0xdc2626, depthTest: false, transparent: true }),
    blue: new THREE.MeshBasicMaterial({ ...base, color: 0x2563eb, opacity: 0.95 }),
    red: new THREE.MeshBasicMaterial({ ...base, color: 0xdc2626, opacity: 0.95 }),
    white: new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false }),
  });
}
const dotGeo = new THREE.CircleGeometry(1, 24).rotateX(-Math.PI / 2);

function fillMesh(poly, mat, order = 8, uv = false) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(poly.flatMap(([x, z]) => [x, Y - 0.004, z]), 3));
  if (uv) g.setAttribute('uv', new THREE.Float32BufferAttribute(poly.flatMap(([x, z]) => [x * 1.4, z * 1.4]), 2));
  g.setIndex(THREE.ShapeUtils.triangulateShape(poly.map(([x, z]) => new THREE.Vector2(x, z)), []).flat());
  const m = new THREE.Mesh(g, mat); m.renderOrder = order;
  return m;
}
function outline(poly, mat, order = 9) {
  const l = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(poly.map(([x, z]) => new THREE.Vector3(x, Y, z))), mat);
  l.computeLineDistances(); l.renderOrder = order;
  return l;
}
function band(a, b, w, mat) {
  const dx = b[0] - a[0], dz = b[1] - a[1], L = Math.hypot(dx, dz) || 1, nx = (-dz / L) * w / 2, nz = (dx / L) * w / 2;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([a[0] + nx, Y, a[1] + nz, a[0] - nx, Y, a[1] - nz, b[0] + nx, Y, b[1] + nz, b[0] - nx, Y, b[1] - nz], 3));
  g.setIndex([0, 1, 2, 1, 3, 2]);
  const m = new THREE.Mesh(g, mat); m.renderOrder = 10;
  return m;
}
function dot(p, r, mat) {
  const a = new THREE.Mesh(dotGeo, mat), b = new THREE.Mesh(dotGeo, mats.white);
  a.scale.setScalar(r); b.scale.setScalar(r * 0.55);
  a.position.set(p[0], Y + 0.002, p[1]); b.position.set(p[0], Y + 0.003, p[1]);
  a.renderOrder = 11; b.renderOrder = 12;
  return [a, b];
}

function render() {
  for (const o of [...G.children]) { if (o.geometry !== dotGeo) o.geometry?.dispose(); G.remove(o); }
  if (!S.on) return;
  const scale = THREE.MathUtils.clamp(C.camera.position.distanceTo(C.controls.target) / 45, 0.06, 0.4);
  S.edits.open.forEach((o) => {
    const r = stripRect(o.a, o.b, o.width), sel = S.sel?.id === o.id;
    G.add(fillMesh(r, sel ? mats.blueSel : mats.blueFill), outline(r, mats.dash));
    if (sel) G.add(band(o.a, o.b, scale * 0.25, mats.blue), ...dot(o.a, scale * 0.45, mats.blue), ...dot(o.b, scale * 0.45, mats.blue));
  });
  S.edits.block.forEach((b) => {
    const sel = S.sel?.id === b.id;
    G.add(fillMesh(b.polygon, sel ? mats.redSel : mats.redFill), fillMesh(b.polygon, mats.hatch, 9, true), outline(b.polygon, mats.redLine));
  });
  const live = S.cursor && !S.busy ? S.cursor : null;
  if (S.tool === 'open' && S.pts.length) {
    const b = S.pts[1] || live;
    if (b && Math.hypot(b[0] - S.pts[0][0], b[1] - S.pts[0][1]) > 0.05) {
      const r = stripRect(S.pts[0], b, S.width);
      G.add(fillMesh(r, mats.blueSel), outline(r, mats.dash), band(S.pts[0], b, scale * 0.25, mats.blue));
      if (S.pts[1]) G.add(...dot(S.pts[1], scale * 0.5, mats.blue));
    }
    G.add(...dot(S.pts[0], scale * 0.5, mats.blue));
  } else if (S.tool === 'block' && S.pts.length) {
    const ring = live ? [...S.pts, live] : S.pts;
    if (ring.length >= 3 && !crosses(ring)) G.add(fillMesh(ring, mats.redSel));
    for (let i = 1; i < ring.length; i++) G.add(band(ring[i - 1], ring[i], scale * 0.3, mats.red));
    if (ring.length >= 3 && S.pts.length >= 3 && nearFirst()) G.add(band(S.pts[S.pts.length - 1], S.pts[0], scale * 0.3, mats.red));
    S.pts.forEach((p, i) => G.add(...dot(p, scale * (i === 0 && nearFirst() ? 0.85 : 0.5), mats.red)));
  } else if (live && !S.sel) {
    G.add(...dot(live, scale * 0.3, S.tool === 'open' ? mats.blue : mats.red));
  }
}

const toScreen = ([x, z]) => {
  const v = new THREE.Vector3(x, 0, z).project(C.camera), r = C.renderer.domElement.getBoundingClientRect();
  return [r.left + (v.x + 1) / 2 * r.width, r.top + (1 - v.y) / 2 * r.height];
};
const nearFirst = () => S.tool === 'block' && S.pts.length >= 3 && S.cursor && S.cursorScreen
  && Math.hypot(...toScreen(S.pts[0]).map((v, i) => v - S.cursorScreen[i])) < 14;

function sync() {
  const t = S.tool, n = S.pts.length, hasSel = !!S.sel;
  for (const b of bar.querySelectorAll('[data-tool]')) b.setAttribute('aria-pressed', String(b.dataset.tool === t));
  const [msg, sub] = S.busy ? ['Rebuilding the walkable map', 'This takes a few seconds.']
    : hasSel ? [S.sel.kind === 'open' ? `Doorway, ${fmtM(S.sel.item.width)} wide` : `Blocked area, ${area(S.sel.item.polygon).toFixed(1)} m²`,
      'Delete it, or click the floor to draw a new one.']
    : t === 'open' ? (n === 0 ? ['Open a doorway', 'Click one side of the closed door.']
      : n === 1 ? ['Now click the other side', 'Click straight across the door. Esc cancels.']
        : [`Doorway, ${fmtM(S.width)} wide`, 'Set the width, then Save. Click again to start over.'])
      : (n === 0 ? ['Block an area', 'Click the corners of an area people should not walk through.']
        : n < 3 ? [`${n} corner${n > 1 ? 's' : ''}, add ${3 - n} more`, 'Click around the area. Esc cancels.']
          : [`${n} corners, ${area(S.pts).toFixed(1)} m²`, C.small() ? 'Tap the first corner or Finish to close it.' : 'Click the first corner, double-click or press Enter to finish.']);
  el('.dm').textContent = msg; el('.ds').textContent = sub;
  el('[data-step]').hidden = t !== 'open' || hasSel;
  el('[data-step] span').textContent = fmtM(S.width);
  el('[data-a=narrower]').disabled = S.width <= WIDTH.min + 1e-6; el('[data-a=wider]').disabled = S.width >= WIDTH.max - 1e-6;
  el('[data-a=undo]').hidden = hasSel; el('[data-a=undo]').disabled = !n || S.busy;
  el('[data-a=delete]').hidden = !hasSel; el('[data-a=delete]').disabled = S.busy;
  const sv = el('[data-a=save]');
  sv.hidden = hasSel; sv.textContent = t === 'open' ? 'Save' : 'Finish';
  sv.disabled = S.busy || (t === 'open' ? n < 2 : n < 3);
  bar.classList.remove('warn');
}

function setTool(t) {
  if (S.busy) return;
  S.tool = t; S.pts = []; S.sel = null;
  sync(); render();
}
function setWidth(w) {
  S.width = Math.round(Math.min(WIDTH.max, Math.max(WIDTH.min, w)) * 10) / 10;
  sync(); render();
}
function undo() {
  if (S.busy || !S.pts.length) return;
  S.pts.pop(); sync(); render();
}

async function put(edits) {
  const r = await fetch(`/api/admin/scans/${encodeURIComponent(C.scan())}/nav-edits`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Trailo': '1' }, body: JSON.stringify(edits) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(typeof j.detail === 'string' ? j.detail : 'Could not save the change.');
  return j;
}
// Save the full edit list, rebuild, reload routes, and say what changed.
async function commit(next, say) {
  S.busy = true; sync(); render();
  try {
    const j = await put(next);
    S.edits = { open: j.open, block: j.block };
    await C.reloadNav();
    const d = j.walkable_m2 - j.before_m2;
    C.toast(...say(d));
    S.pts = []; S.sel = null;
  } catch (err) { C.toast(err.message, true); }
  S.busy = false; sync(); render();
}
const m2 = (d) => `${Math.abs(d).toFixed(1)} m²`;
function save() {
  if (S.busy) return;
  if (S.tool === 'open') {
    if (S.pts.length < 2) return;
    const item = { id: crypto.randomUUID().slice(0, 8), a: S.pts[0], b: S.pts[1], width: S.width };
    return commit({ ...S.edits, open: [...S.edits.open, item] },
      (d) => d > 0.05 ? [`Doorway opened. ${m2(d)} more walkable area.`] : ['Doorway saved, but nothing new is reachable. Draw it across the closed door.', true]);
  }
  if (S.pts.length < 3) return;
  if (crosses(S.pts)) return C.toast('The outline crosses itself. Undo a corner or redraw it going round the edge once.', true);
  if (area(S.pts) < 0.25) return C.toast('That area is too small. Draw it around the whole area.', true);
  const item = { id: crypto.randomUUID().slice(0, 8), polygon: S.pts };
  commit({ ...S.edits, block: [...S.edits.block, item] }, (d) => [d < -0.05 ? `Area blocked. ${m2(d)} less walkable area.` : 'Area blocked.']);
}
function del() {
  if (S.busy || !S.sel) return;
  const { kind, id } = S.sel;
  commit({ ...S.edits, [kind]: S.edits[kind].filter((o) => o.id !== id) },
    (d) => [`${kind === 'open' ? 'Doorway' : 'Blocked area'} removed.${Math.abs(d) > 0.05 ? ` ${m2(d)} ${d < 0 ? 'less' : 'more'} walkable area.` : ''}`]);
}

const snapped = (p, e) => { const s = e?.altKey ? null : PL.snapPoint(C.walls(), p[0], p[1]); return s ? s.pt.map((v) => +v.toFixed(3)) : p; };
function hit(p) {
  const o = S.edits.open.find((q) => inPoly(stripRect(q.a, q.b, q.width), p[0], p[1]));
  if (o) return { kind: 'open', id: o.id, item: o };
  const b = S.edits.block.find((q) => inPoly(q.polygon, p[0], p[1]));
  return b ? { kind: 'block', id: b.id, item: b } : null;
}
function click(e) {
  if (S.busy) return;
  const raw = C.floorPoint(e.clientX, e.clientY);
  if (!raw) return;
  const p = snapped(raw, e), last = S.pts[S.pts.length - 1];
  if (S.tool === 'block' && S.pts.length >= 3 && S.cursorScreen && (S.cursor = p) && nearFirst()) return save();
  if (last && Math.hypot(...toScreen(last).map((v, i) => v - [e.clientX, e.clientY][i])) < 8) return;     // second click of a double-click
  if (!S.pts.length) {
    const h = hit(raw);
    if (h) { S.sel = S.sel?.id === h.id ? null : h; sync(); return render(); }
    S.sel = null;
  }
  if (S.tool === 'open') {
    if (S.pts.length >= 2) S.pts = [];
    S.pts.push(p);
    if (S.pts.length === 2 && Math.hypot(S.pts[1][0] - S.pts[0][0], S.pts[1][1] - S.pts[0][1]) < 0.1) { S.pts.pop(); return C.toast('Click on the other side of the door.', true); }
  } else S.pts.push(p);
  sync(); render();
}

export function active() { return S.on; }

async function start() {
  if (!C.scan() || S.on) return;
  C.stopOthers();
  Object.assign(S, { on: true, tool: S.tool, pts: [], cursor: null, sel: null, busy: false });
  const nav = document.getElementById('L-nav');
  S.navWas = nav.checked;
  if (!nav.checked) { nav.checked = true; nav.dispatchEvent(new Event('change')); }
  document.body.classList.add('placing', 'drawing', 'navediting');
  document.getElementById('fixNav').classList.add('on');
  bar.hidden = false; G.visible = true;
  C.peek();
  sync(); render();
  try {
    const j = await fetch(`/api/scans/${encodeURIComponent(C.scan())}/nav-edits`).then((r) => (r.ok ? r.json() : Promise.reject(new Error('Could not load the walkable map edits.'))));
    S.edits = { open: j.open || [], block: j.block || [] };
    render();
  } catch (err) { C.toast(err.message, true); }
}
export function stop() {
  if (!S.on) return;
  S.on = false; S.pts = []; S.sel = null; S.cursor = null;
  const nav = document.getElementById('L-nav');
  if (!S.navWas && nav.checked) { nav.checked = false; nav.dispatchEvent(new Event('change')); }
  document.body.classList.remove('placing', 'drawing', 'navediting');
  document.getElementById('fixNav').classList.remove('on');
  bar.hidden = true; G.visible = false;
  render();
}

// ctx: {scene, camera, controls, renderer, toast, floorPoint(cx, cy) -> [x, z], scan(), walls(), reloadNav(), stopOthers(), topView(), peek(), small()}
export function init(ctx) {
  C = ctx;
  build();
  const cv = C.renderer.domElement, btn = document.getElementById('fixNav');
  btn.onclick = () => (S.on ? stop() : start());
  for (const id of ['addPlace', 'addZone', 'addZone2', 'addAnchor', 'addLandmark', 'labelsBtn', 'walkBtn']) document.getElementById(id)?.addEventListener('click', () => stop(), true);
  cv.addEventListener('pointerdown', (e) => { if (S.on) S.down = [e.clientX, e.clientY]; });
  cv.addEventListener('pointermove', (e) => {
    if (!S.on || e.pointerType !== 'mouse' || e.buttons) return;
    const p = C.floorPoint(e.clientX, e.clientY);
    S.cursor = p ? snapped(p, e) : null; S.cursorScreen = [e.clientX, e.clientY];
    render();
  });
  cv.addEventListener('pointerleave', () => { if (S.on) { S.cursor = null; render(); } });
  cv.addEventListener('pointerup', (e) => {
    if (!S.on || e.button !== 0 || !S.down || Math.hypot(e.clientX - S.down[0], e.clientY - S.down[1]) > 5) return;
    S.down = null;
    click(e);
  });
  cv.addEventListener('dblclick', (e) => { if (S.on) { e.stopImmediatePropagation(); if (S.tool === 'block' && !S.busy) save(); } }, true);
  C.controls.addEventListener('change', () => { if (S.on && S.pts.length) render(); });
  addEventListener('keydown', (e) => {
    if (!S.on || e.target.closest?.('input, select, textarea')) return;
    if (e.key === 'Escape') { e.preventDefault(); if (S.pts.length || S.sel) { S.pts = []; S.sel = null; sync(); render(); } else stop(); }
    else if (e.key === 'Enter') { e.preventDefault(); if (S.sel) return; save(); }
    else if (e.key === 'Backspace' || (e.key === 'z' && (e.ctrlKey || e.metaKey))) { e.preventDefault(); undo(); }
    else if (e.key === 'Delete' && S.sel) { e.preventDefault(); del(); }
  });
}
