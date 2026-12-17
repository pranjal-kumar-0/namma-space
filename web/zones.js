// Zones: named floor areas (a hall, a corridor, a lobby) stored with the places as plan polygons [[x, z], ...].
// Geometry helpers, the tinted floor region with its edge band, and the map-style name label.
import * as THREE from 'three';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';

export const isZone = (p) => p?.kind === 'zone' && Array.isArray(p.polygon) && p.polygon.length >= 3;

// signed shoelace area in m2 (same sign convention as roomkit/zones.py)
export const signedArea = (poly) => poly.reduce((s, p, i) => {
  const q = poly[(i || poly.length) - 1];
  return s + q[0] * p[1] - p[0] * q[1];
}, 0) / 2;
export const polyArea = (poly) => Math.abs(signedArea(poly));
export const fmtArea = (m2) => `${m2 < 10 ? m2.toFixed(1) : Math.round(m2)} m²`;

export function inPoly(poly, x, z) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [ax, az] = poly[i], [bx, bz] = poly[j];
    if ((az > z) !== (bz > z) && x < ((bx - ax) * (z - az)) / (bz - az) + ax) inside = !inside;
  }
  return inside;
}

export function edgeDist(poly, x, z) {
  let d = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [ax, az] = poly[j], [bx, bz] = poly[i], dx = bx - ax, dz = bz - az;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1)));
    d = Math.min(d, Math.hypot(ax + t * dx - x, az + t * dz - z));
  }
  return d;
}

const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
function segsCross(a, b, c, d) {
  const d1 = cross(c, d, a), d2 = cross(c, d, b), d3 = cross(a, b, c), d4 = cross(a, b, d);
  return d1 * d2 < 0 && d3 * d4 < 0;
}
// does the closed outline cross itself (a bow tie)?
export function selfIntersects(poly) {
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (segsCross(poly[i], poly[(i + 1) % n], poly[j], poly[(j + 1) % n])) return true;
    }
  }
  return false;
}

// Where the name goes: the area centroid, or for an L / U shape whose centroid falls outside, the interior
// sample furthest from the edges.
export function labelPoint(poly) {
  const a = signedArea(poly);
  let cx = 0, cz = 0;
  poly.forEach((p, i) => {
    const q = poly[(i + 1) % poly.length], f = p[0] * q[1] - q[0] * p[1];
    cx += (p[0] + q[0]) * f; cz += (p[1] + q[1]) * f;
  });
  cx /= 6 * a; cz /= 6 * a;
  if (inPoly(poly, cx, cz)) return [cx, cz];
  const xs = poly.map((p) => p[0]), zs = poly.map((p) => p[1]);
  const [x0, x1, z0, z1] = [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)];
  let best = [(x0 + x1) / 2, (z0 + z1) / 2], bd = -1;
  for (let i = 1; i < 24; i++) {
    for (let j = 1; j < 24; j++) {
      const x = x0 + ((x1 - x0) * i) / 24, z = z0 + ((z1 - z0) * j) / 24;
      if (!inPoly(poly, x, z)) continue;
      const d = edgeDist(poly, x, z);
      if (d > bd) { bd = d; best = [x, z]; }
    }
  }
  return best;
}

export function bounds(poly) {
  const xs = poly.map((p) => p[0]), zs = poly.map((p) => p[1]);
  return { x0: Math.min(...xs), x1: Math.max(...xs), z0: Math.min(...zs), z1: Math.max(...zs) };
}

// Walkable grid cells whose centre lies inside the zone, and the subset at least `inset` metres from its edge
// (route goals: arriving "in" a hall should not mean touching its boundary line).
export function zoneCells(g, poly, inset = 0.75) {
  const { x0, x1, z0, z1 } = bounds(poly);
  const i0 = Math.max(0, Math.floor((x0 - g.ox) / g.cell)), i1 = Math.min(g.w - 1, Math.ceil((x1 - g.ox) / g.cell));
  const j0 = Math.max(0, Math.floor((z0 - g.oz) / g.cell)), j1 = Math.min(g.h - 1, Math.ceil((z1 - g.oz) / g.cell));
  const all = [], deep = [];
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const k = j * g.w + i;
      if (!g.clr[k]) continue;
      const x = g.ox + (i + 0.5) * g.cell, z = g.oz + (j + 0.5) * g.cell;
      if (!inPoly(poly, x, z)) continue;
      all.push(k);
      if (edgeDist(poly, x, z) >= inset) deep.push(k);
    }
  }
  return { all: Int32Array.from(all), deep: Int32Array.from(deep) };
}

// ---------------------------------------------------------------- floor region
// A flat fill a little above the floor plus an edge band drawn inside the outline (mitred corners), both
// tinted with the category colour. Neither writes depth, so the route ribbon still draws over them.
const Y = 0.024;
// Floor height at (x, z) for scans with floors on several levels (a stage, stepped seating, a linked scan one
// level up); null for flat scans, where zones are flat polygons.
let ground = null;
export function setGround(fn) { ground = fn; }
const G = (x, z) => (ground ? ground(x, z) : 0);
// On a stepped floor the fill is a 20 cm mesh over the outline that follows the floor (the edge band hides the
// stairstep border); flat scans get the exact triangulated polygon.
function drapedFill(poly) {
  const b = bounds(poly), S = 0.2, pos = [], idx = [];
  for (let z = b.z0; z < b.z1; z += S) {
    for (let x = b.x0; x < b.x1; x += S) {
      if (!inPoly(poly, x + S / 2, z + S / 2)) continue;
      const k = pos.length / 3;
      for (const [px, pz] of [[x, z], [x + S, z], [x, z + S], [x + S, z + S]]) pos.push(px, G(px, pz) + Y, pz);
      idx.push(k, k + 2, k + 1, k + 1, k + 2, k + 3);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return g;
}
// the outline split into pieces of at most `step` metres, so a draped band can follow steps
function densify(poly, step = 0.2) {
  const out = [];
  poly.forEach((c, i) => {
    const q = poly[(i + 1) % poly.length], n = Math.max(1, Math.ceil(Math.hypot(q[0] - c[0], q[1] - c[1]) / step));
    for (let t = 0; t < n; t++) out.push([c[0] + (q[0] - c[0]) * t / n, c[1] + (q[1] - c[1]) * t / n]);
  });
  return out;
}
function fillGeometry(poly) {
  if (ground) return drapedFill(poly);
  const tris = THREE.ShapeUtils.triangulateShape(poly.map(([x, z]) => new THREE.Vector2(x, z)), []);
  const pos = poly.flatMap(([x, z]) => [x, Y, z]);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(tris.flat());
  return g;
}
export function bandGeometry(poly, width = 0.06, y = Y + 0.001) {
  if (ground) poly = densify(poly);
  const n = poly.length, s = Math.sign(signedArea(poly)) || 1, inner = [];
  for (let i = 0; i < n; i++) {
    const p = poly[(i + n - 1) % n], c = poly[i], q = poly[(i + 1) % n];
    const n1 = norm([-(c[1] - p[1]) * s, (c[0] - p[0]) * s]), n2 = norm([-(q[1] - c[1]) * s, (q[0] - c[0]) * s]);
    const m = norm([n1[0] + n2[0], n1[1] + n2[1]]), cos = Math.max(0.35, m[0] * n1[0] + m[1] * n1[1]);
    inner.push([c[0] + (m[0] * width) / cos, c[1] + (m[1] * width) / cos]);
  }
  const pos = [], idx = [];
  for (let i = 0; i < n; i++) pos.push(poly[i][0], y + G(...poly[i]), poly[i][1], inner[i][0], y + G(...inner[i]), inner[i][1]);
  for (let i = 0; i < n; i++) {
    const a = 2 * i, b = 2 * ((i + 1) % n);
    idx.push(a, b, a + 1, a + 1, b, b + 1);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return g;
}
const norm = ([x, z]) => { const L = Math.hypot(x, z) || 1; return [x / L, z / L]; };

const mat = (color, opacity) => new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false,
  side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });

export function makeZoneMesh(zone, color) {
  const g = new THREE.Group();
  const fill = new THREE.Mesh(fillGeometry(zone.polygon), mat(color, 0.06));
  const edge = new THREE.Mesh(bandGeometry(zone.polygon), mat(color, 0.55));
  fill.renderOrder = 2; edge.renderOrder = 3;
  fill.userData.zone = zone;
  g.add(fill, edge);
  g.userData = { zone, fill, edge, f: 0.06, e: 0.55 };
  return g;
}

// Ease the fill and edge toward the look for the zone's state (idle, hover, sel, dest; faint while walking).
const LOOK = { idle: [0.06, 0.55], hover: [0.15, 0.95], sel: [0.18, 1], dest: [0.12, 0.9], faint: [0.03, 0.22], faintHover: [0.08, 0.6] };
export function lookZone(group, state, dt) {
  const [f, e] = LOOK[state] || LOOK.idle, u = group.userData, k = 1 - Math.exp(-14 * dt);
  u.f += (f - u.f) * k; u.e += (e - u.e) * k;
  u.fill.material.opacity = u.f; u.edge.material.opacity = u.e;
}

// Map-style name in small capitals on the floor; on hover or when selected it lifts into a pill with the
// category icon and the area.
export function makeZoneLabel(zone, { color, iconSvg, onClick }) {
  const el = document.createElement('div');
  el.className = 'poi zone';
  el.style.setProperty('--c', color);
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'zl';
  b.innerHTML = `<i>${iconSvg}</i><span class="zn"></span><span class="za"></span>`;
  b.querySelector('.zn').textContent = zone.name;
  b.querySelector('.za').textContent = fmtArea(polyArea(zone.polygon));
  b.setAttribute('aria-label', `${zone.name}, zone`);
  b.addEventListener('pointerdown', (e) => e.stopPropagation());
  b.addEventListener('click', (e) => { e.stopPropagation(); onClick(zone); });
  el.appendChild(b);
  const o = new CSS2DObject(el);
  o.position.set(zone.pos[0], G(zone.pos[0], zone.pos[2]) + 0.05, zone.pos[2]);
  o.userData.poi = zone;
  return o;
}
