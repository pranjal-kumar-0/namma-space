// Points of interest: server store, fuzzy search and the pins drawn in the scene.
import Fuse from 'https://cdn.jsdelivr.net/npm/fuse.js@7.5.0/dist/fuse.mjs';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';

const ico = (d) => `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
export const CATEGORIES = {
  room: ['Room', ico('<path d="M2 14V6l6-4 6 4v8zM6 14v-4h4v4"/>')],
  door: ['Door', ico('<path d="M3 14h10M4 14V2h7v12M9 8.5v.5"/>')],
  seat: ['Seating', ico('<path d="M3 9V5a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v4M2 9h12v3H2zM4 12v2m8-2v2"/>')],
  table: ['Table / desk', ico('<path d="M2 5h12M4 5v8m8-8v8M4 9h8"/>')],
  bed: ['Bed', ico('<path d="M2 13V4m0 6h12v3M2 10V7h4a2 2 0 0 1 2 2v1"/>')],
  storage: ['Storage', ico('<rect x="3" y="2" width="10" height="12" rx="1"/><path d="M3 8h10M7 5h2m-2 6h2"/>')],
  screen: ['Screen', ico('<rect x="2" y="3" width="12" height="8" rx="1"/><path d="M6 14h4M8 11v3"/>')],
  washroom: ['Washroom', ico('<path d="M4 2v4m0 0a2 2 0 1 0 0 0M3 14V8h2v6m6-12v1m-2 2h4l-1 4v5h-2V9z"/>')],
  kitchen: ['Kitchen', ico('<path d="M4 2v5a1.5 1.5 0 0 0 3 0V2M5.5 7v7M11 14V2c-1.5 1-2 3-2 5h2"/>')],
  meeting: ['Meeting', ico('<circle cx="5" cy="5" r="2"/><circle cx="11" cy="5" r="2"/><path d="M1.5 13a3.5 3.5 0 0 1 7 0m-1 0a3.5 3.5 0 0 1 7 0"/>')],
  exit: ['Exit', ico('<path d="M9 3H3v10h6M7 8h7m-2.5-2.5L14 8l-2.5 2.5"/>')],
  info: ['Info', ico('<circle cx="8" cy="8" r="6"/><path d="M8 7.5V11M8 5v.2"/>')],
  other: ['Place', ico('<path d="M8 14s-4.5-4.2-4.5-7.5a4.5 4.5 0 0 1 9 0C12.5 9.8 8 14 8 14z"/><circle cx="8" cy="6.5" r="1.5"/>')],
};
export const catLabel = (c) => (CATEGORIES[c] || CATEGORIES.other)[0];
export const catIcon = (c) => (CATEGORIES[c] || CATEGORIES.other)[1];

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
  ['cupboard', 'cabinet', 'storage', 'shelf']];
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
export function makePin(poi, onClick) {
  const el = document.createElement('button');
  el.className = 'pin';
  el.dataset.cat = poi.category;
  el.innerHTML = `${catIcon(poi.category)}<span></span>`;
  el.lastChild.textContent = poi.name;
  el.title = poi.name;
  el.addEventListener('pointerdown', (e) => e.stopPropagation());
  el.addEventListener('click', (e) => { e.stopPropagation(); onClick(poi); });
  const pin = new CSS2DObject(el);
  pin.position.set(poi.pos[0], poi.pos[1] + (poi.object ? 0.15 : 1.1), poi.pos[2]);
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
