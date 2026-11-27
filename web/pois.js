// Points of interest: server store, fuzzy search and the pins drawn in the scene.
import Fuse from 'https://cdn.jsdelivr.net/npm/fuse.js@7.5.0/dist/fuse.mjs';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';

// Line icons in one style (Lucide-like: 24 grid, 1.75 stroke, round caps). Each category has a label, an icon
// and a colour for the dot behind the icon on pins and in lists.
export const ico = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
export const CATEGORIES = {
  room: ['Room', ico('<path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .7-1.5l7-6a2 2 0 0 1 2.6 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'), '#6366f1'],
  door: ['Door', ico('<path d="M13 4h3a2 2 0 0 1 2 2v14"/><path d="M2 20h3"/><path d="M13 20h9"/><path d="M10 12v.01"/><path d="M13 4.56v16.16a1 1 0 0 1-1.24.97L5 20V5.56a2 2 0 0 1 1.52-1.94l4-1A2 2 0 0 1 13 4.56z"/>'), '#0d9488'],
  exit: ['Exit', ico('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>'), '#16a34a'],
  stairs: ['Stairs', ico('<path d="M3 20h5v-5h5v-5h5V5h3"/>'), '#16a34a'],
  seat: ['Seating', ico('<path d="M20 9V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v3"/><path d="M2 16a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-5a2 2 0 0 0-4 0v1.5a.5.5 0 0 1-.5.5h-11a.5.5 0 0 1-.5-.5V11a2 2 0 0 0-4 0z"/><path d="M4 18v2"/><path d="M20 18v2"/>'), '#d97706'],
  table: ['Table or desk', ico('<path d="M3 8h18"/><path d="M5 8v12"/><path d="M19 8v12"/><path d="M5 13h14"/>'), '#d97706'],
  bed: ['Bed', ico('<path d="M2 20v-8a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v8"/><path d="M4 10V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v4"/><path d="M12 4v6"/><path d="M2 18h20"/>'), '#d97706'],
  storage: ['Storage', ico('<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>'), '#78716c'],
  screen: ['Screen', ico('<rect width="20" height="14" x="2" y="3" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/>'), '#0ea5e9'],
  washroom: ['Washroom', ico('<path d="M10 4 8 6"/><path d="M17 19v2"/><path d="M2 12h20"/><path d="M7 19v2"/><path d="M9 5 7.6 3.6A2.1 2.1 0 0 0 4 5v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5"/>'), '#0891b2'],
  kitchen: ['Kitchen', ico('<path d="M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2"/><path d="M7 2v20"/><path d="M21 15V2a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3zm0 0v7"/>'), '#ea580c'],
  meeting: ['Meeting room', ico('<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>'), '#8b5cf6'],
  info: ['Information', ico('<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>'), '#2563eb'],
  fire: ['Fire safety', ico('<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.07-2.14-.22-4.05 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.15.43-2.29 1-3a2.5 2.5 0 0 0 2.5 2.5z"/>'), '#e11d48'],
  bin: ['Bin', ico('<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><path d="M10 11v6"/><path d="M14 11v6"/>'), '#64748b'],
  window: ['Window', ico('<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M12 3v18"/><path d="M3 12h18"/>'), '#0ea5e9'],
  other: ['Place', ico('<path d="M20 10c0 5-5.54 10.19-7.4 11.8a1 1 0 0 1-1.2 0C9.54 20.19 4 15 4 10a8 8 0 0 1 16 0"/><circle cx="12" cy="10" r="3"/>'), '#64748b'],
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
export const savePoi = (scan, poi) => call(url(scan), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(poi) });
export const deletePoi = (scan, id) => call(url(scan, id), { method: 'DELETE' });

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
