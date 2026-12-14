// Points of interest: server store, fuzzy search and the pins drawn in the scene.
import Fuse from 'https://cdn.jsdelivr.net/npm/fuse.js@7.5.0/dist/fuse.mjs';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { icon } from './icons.js';

// Category icons are Solar "Bold Duotone" (see icons.js). Each category has a label, an icon and a colour for the
// dot behind the icon on pins and in lists.
export const CATEGORIES = {
  room: ['Room', icon('room'), '#6366f1'],
  hall: ['Hall', icon('hall'), '#7c3aed'],
  corridor: ['Corridor', icon('corridor'), '#475569'],
  door: ['Door', icon('door'), '#0d9488'],
  exit: ['Exit', icon('exitDoor'), '#16a34a'],
  stairs: ['Stairs', icon('stairs'), '#16a34a'],
  lift: ['Lift', icon('stairs'), '#059669'],
  seat: ['Seating', icon('seat'), '#d97706'],
  table: ['Table or desk', icon('table'), '#d97706'],
  bed: ['Bed', icon('bed'), '#d97706'],
  storage: ['Storage', icon('storage'), '#78716c'],
  screen: ['Screen', icon('screen'), '#0ea5e9'],
  washroom: ['Washroom', icon('washroom'), '#0891b2'],
  kitchen: ['Kitchen', icon('kitchen'), '#ea580c'],
  meeting: ['Meeting room', icon('meeting'), '#8b5cf6'],
  info: ['Information', icon('info'), '#2563eb'],
  fire: ['Fire safety', icon('fire'), '#e11d48'],
  bin: ['Bin', icon('bin'), '#64748b'],
  window: ['Window', icon('window'), '#0ea5e9'],
  anchor: ['AR marker', icon('qrL'), '#2563eb'],
  other: ['Place', icon('place'), '#64748b'],
};
const cat = (c) => CATEGORIES[c] || CATEGORIES.other;
export const catLabel = (c) => cat(c)[0];
export const catIcon = (c) => cat(c)[1];
export const catColor = (c) => cat(c)[2];
// icon on a tinted round chip, as used in lists, search results and the place sheet
export const catChip = (c, cls = '') => `<span class="chip ${cls}" style="--c:${catColor(c)}">${catIcon(c)}</span>`;

// ---------------------------------------------------------------- server store
const url = (scan, id = '') => `/api/scans/${encodeURIComponent(scan)}/pois${id ? '/' + encodeURIComponent(id) : ''}`;
async function call(u, opts) {
  const r = await fetch(u, opts);
  const body = await r.json().catch(() => null);
  if (!r.ok) throw new Error(typeof body?.detail === 'string' ? body.detail : `Server replied ${r.status}`);
  return body;
}
export const fetchPois = (scan) => call(url(scan));
// Writes need the admin session cookie; X-Trailo is the cheap CSRF guard the server checks on top of SameSite.
export const savePoi = (scan, poi) => call(url(scan), { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Trailo': '1' }, body: JSON.stringify(poi) });
export const deletePoi = (scan, id) => call(url(scan, id), { method: 'DELETE', headers: { 'X-Trailo': '1' } });

// ---------------------------------------------------------------- search
const SYNONYMS = [['sofa', 'couch', 'seat'], ['tv', 'screen', 'television', 'monitor'],
  ['wc', 'toilet', 'washroom', 'restroom', 'bathroom', 'loo'], ['meeting', 'conference', 'boardroom'],
  ['door', 'doorway', 'entrance', 'exit'], ['desk', 'table', 'workstation'], ['kitchen', 'pantry', 'cafeteria'],
  ['cupboard', 'cabinet', 'storage', 'shelf'], ['bin', 'dustbin', 'trash', 'garbage'],
  ['stairs', 'staircase', 'steps'], ['fire', 'extinguisher']];
const variants = (q) => {
  const words = q.split(/\s+/), out = new Set([q]);
  words.forEach((w, i) => SYNONYMS.find((s) => s.includes(w))?.forEach((alt) => out.add([...words.slice(0, i), alt, ...words.slice(i + 1)].join(' '))));
  return [...out];
};

// Returns search(query, distanceOf) -> [{poi, score, dist}]. "nearest <thing>" ranks matches by walking distance.
// The typed query is matched fuzzily (typos); synonym substitutions only count when they match almost exactly,
// otherwise short ones like "loo" fuzzy-match half the list. Matches far worse than the best one are dropped.
const MARGIN = 0.25;
export function makeSearch(pois) {
  const docs = pois.map((p) => ({ ...p, catName: catLabel(p.category) }));
  const opts = { keys: [{ name: 'name', weight: 2 }, 'aliases', 'category', 'catName'], includeScore: true, ignoreLocation: true };
  const fuzzy = new Fuse(docs, { ...opts, threshold: 0.35 }), strict = new Fuse(docs, { ...opts, threshold: 0.1 });
  return (query, distanceOf = () => Infinity) => {
    let q = query.trim().toLowerCase();
    const nearest = /^(nearest|closest|near|nearby)\s+/.test(q);
    if (nearest) q = q.replace(/^\S+\s+/, '');
    if (!q) return [];
    const best = new Map();
    for (const v of variants(q)) {
      for (const r of (v === q ? fuzzy : strict).search(v)) {
        const id = r.item.id;
        if (!best.has(id) || r.score < best.get(id).score) best.set(id, { poi: pois.find((p) => p.id === id), score: r.score });
      }
    }
    const top = Math.min(...[...best.values()].map((r) => r.score));
    const res = [...best.values()].filter((r) => r.score <= top + MARGIN);
    res.forEach((r) => (r.dist = distanceOf(r.poi)));
    res.sort(nearest ? (a, b) => a.dist - b.dist || a.score - b.score : (a, b) => a.score - b.score || a.dist - b.dist);
    return res.slice(0, 8);
  };
}

// ---------------------------------------------------------------- pins
// A pin is a zero-size anchor (positioned by CSS2DRenderer) holding the visible label, whose pointer tip sits
// on the anchor. Classes on the anchor: sel (its sheet is open), dest (route destination), far (label hidden).
export function makePin(poi, onClick) {
  const el = document.createElement('div');
  el.className = 'poi';
  el.dataset.cat = poi.category;
  el.style.setProperty('--c', catColor(poi.category));
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'pin';
  b.innerHTML = `<i>${catIcon(poi.category)}</i><span></span>`;
  b.lastChild.textContent = poi.name;
  b.setAttribute('aria-label', poi.name);
  b.addEventListener('pointerdown', (e) => e.stopPropagation());
  b.addEventListener('click', (e) => { e.stopPropagation(); onClick(poi); });
  el.appendChild(b);
  const pin = new CSS2DObject(el);
  pin.position.set(poi.pos[0], poi.pos[1] + (poi.object ? 0.15 : 0.9), poi.pos[2]);
  pin.userData.poi = poi;
  return pin;
}

// Labels fade with distance from the point of interest (orbit target, or the eye when walking).
export function fadePins(pins, from, near = 8, far = 14) {
  for (const p of pins) {
    const d = p.position.distanceTo(from);
    const a = d <= near ? 1 : Math.max(0.25, 1 - (d - near) / (far - near));
    p.element.style.opacity = a.toFixed(2);
    p.element.classList.toggle('far', a < 0.6);
  }
}
