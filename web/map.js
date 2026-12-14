// Trailo map home: every published scanned place on a street map. Pick one to open the 3D viewer or AR.
import { icon, hydrateIcons } from '/icons.js';
import { createMap, TinyModels, footprintRing, centerOf, sizeOf, zoomFor, fmtDist, haversine, loadMapLibre } from '/mapcore.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const enc = encodeURIComponent;
const mobile = () => matchMedia('(max-width: 760px)').matches;
const INDIA = { center: [72.913, 19.133], zoom: 11 };

let places = [], unplaced = [], map, tiny, userPos = null, query = '', sel = null, hover = null;
const pins = new Map();       // id -> {marker, el}

let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 4000);
}

// ---------------------------------------------------------------- data
async function load() {
  const [pl, jobs] = await Promise.all([
    fetch('/api/places').then((r) => r.json()).catch(() => []),
    fetch('/api/jobs').then((r) => r.json()).catch(() => []),
  ]);
  places = pl;
  const on = new Set(pl.map((p) => p.id));
  unplaced = jobs.filter((j) => j.status === 'done' && j.published !== false && !on.has(j.id));
  for (const p of places) { p.center = centerOf(p.geo, p.footprint); p.size = sizeOf(p.footprint); }
}

// ---------------------------------------------------------------- panel
const matches = (p) => !query || p.name.toLowerCase().includes(query);
const sumOf = (p) => `${p.places_count} place${p.places_count === 1 ? '' : 's'}`;
function distOf(p) { return userPos ? haversine(userPos, { lat: p.center[1], lng: p.center[0] }) : null; }

function renderList() {
  const list = $('list');
  let ps = places.filter(matches);
  if (userPos) ps = ps.sort((a, b) => distOf(a) - distOf(b));
  const un = unplaced.filter(matches);
  let html = '';
  if (ps.length) {
    html += `<div class="sec">${userPos ? 'Nearest first' : `${ps.length} place${ps.length === 1 ? '' : 's'} on the map`}</div>`;
    html += ps.map((p) => `<button class="item" data-id="${esc(p.id)}"><span class="ico">${icon('hall')}</span>
      <span class="t"><b>${esc(p.name)}</b><span class="s">${sumOf(p)}</span></span>${userPos ? `<span class="d">${fmtDist(distOf(p))}</span>` : ''}</button>`).join('');
  }
  if (un.length) {
    html += '<div class="sec">Not on the map yet</div>';
    html += un.map((j) => `<a class="item off" href="/?scan=${enc(j.id)}" style="text-decoration:none;color:inherit"><span class="ico">${icon('room')}</span>
      <span class="t"><b>${esc(j.name)}</b><span class="s">Open the 3D map</span></span></a>`).join('');
  }
  if (!ps.length && !un.length) {
    html = query ? `<div class="empty"><b>No match</b>Nothing is called “${esc(query)}”.</div>`
      : '<div class="empty"><b>No places yet</b>Scanned places will show up here once they are published.</div>';
  }
  list.innerHTML = html;
  for (const [id, p] of pins) p.el.hidden = !matches(places.find((x) => x.id === id));
}

function showCard(p) {
  const v = $('cardView');
  const area = p.area_m2 ? `${Math.round(p.area_m2)} m²` : 'n/a';
  const d = distOf(p);
  v.innerHTML = `<div class="card-h"><button class="ib" id="back" aria-label="Back to the list">${icon('chevUp', 'rot')}</button></div>
    <div class="card-b"><div><h1>${esc(p.name)}</h1><p class="sum">${sumOf(p)}${d != null ? `, ${fmtDist(d)} away` : ''}</p></div>
      <div class="stats"><div class="stat"><b>${p.places_count}</b><span>Places</span></div><div class="stat"><b>${area}</b><span>Floor area</span></div>
      <div class="stat"><b>${p.geo.altitude_m > 0.5 ? `${p.geo.altitude_m.toFixed(p.geo.altitude_m < 20 ? 1 : 0)} m` : 'Ground'}</b><span>${p.geo.altitude_m > 0.5 ? 'Above ground' : 'Level'}</span></div></div>
      <div class="acts"><a class="btn primary" href="/?scan=${enc(p.id)}">${icon('preview')}Open 3D map</a>
      <a class="btn" href="/ar.html?scan=${enc(p.id)}">${icon('camL')}Start AR</a></div></div>`;
  v.querySelector('#back').onclick = () => select(null);
}

function setHover(id) {
  if (id === hover) return;
  hover = id;
  for (const [pid, p] of pins) p.el.classList.toggle('hl', pid === id);
  document.querySelectorAll('#list .item[data-id]').forEach((e) => e.classList.toggle('hl', e.dataset.id === id));
  if (map?.getLayer('places-hl')) map.setFilter('places-hl', ['==', ['get', 'id'], id || '']);
  tiny?.setHighlight(id);
}

function select(id, fly = true) {
  sel = id;
  const p = places.find((x) => x.id === id);
  $('listView').hidden = !!p;
  $('cardView').hidden = !p;
  $('panel').classList.toggle('card', !!p);
  if (p) $('panel').classList.remove('min');
  history.replaceState(null, '', p ? `/map?place=${enc(id)}` : '/map');
  if (p) {
    showCard(p);
    if (fly) {
      const m = map.getContainer();
      const padding = mobile() ? { bottom: Math.min(300, m.clientHeight * .4), top: 20 } : { left: 392 + 16 };
      const room = mobile() ? m.clientWidth : m.clientWidth - 408;
      const lift = Math.log2(1 + (p.geo.altitude_m || 0) / Math.max(10, p.size));   // zoom out a bit so a raised floor stays in view
      const zoom = Math.max(16.5, Math.min(21.5, zoomFor(p.size * 1.15, p.geo.lat, Math.min(room, m.clientHeight), .62) - lift));
      map.flyTo({ center: p.center, zoom, pitch: 50, bearing: p.geo.heading_deg, duration: 2600, essential: true, padding });
    }
  } else if (fly && places.length) fitAll(true);
}

function fitAll(animate = false) {
  const m = map.getContainer();
  if (!places.length) { map.jumpTo({ ...INDIA, pitch: 0, bearing: 0 }); return; }
  const b = new window.maplibregl.LngLatBounds();
  places.forEach((p) => b.extend(p.center));
  const padding = mobile() ? { top: 110, bottom: m.clientHeight * .46 + 30, left: 80, right: 80 } : { top: 120, bottom: 80, left: 392 + 80, right: 110 };
  if (places.length === 1) {
    const o = { center: places[0].center, zoom: 16, pitch: 0, bearing: 0, padding };
    animate ? map.flyTo({ ...o, duration: 1600 }) : map.jumpTo(o);
  } else {
    const o = { padding, maxZoom: 17, pitch: 0, bearing: 0 };
    animate ? map.fitBounds(b, { ...o, duration: 1600 }) : map.fitBounds(b, { ...o, duration: 0 });
  }
}

// ---------------------------------------------------------------- map layers
function featureCollection() {
  return { type: 'FeatureCollection', features: places.filter((p) => p.footprint?.length > 2).map((p) => ({ type: 'Feature', properties: { id: p.id },
    geometry: { type: 'Polygon', coordinates: [footprintRing(p.geo, p.footprint)] } })) };
}
function ensureLayers() {
  if (map.getSource('places')) { map.getSource('places').setData(featureCollection()); return; }
  map.addSource('places', { type: 'geojson', data: featureCollection() });
  const before = map.getLayer('tiny-models') ? 'tiny-models' : undefined;
  map.addLayer({ id: 'places-fill', type: 'fill', source: 'places', paint: { 'fill-color': '#2563eb', 'fill-opacity': ['interpolate', ['linear'], ['zoom'], 15, .28, 19, .14] } }, before);
  map.addLayer({ id: 'places-hl', type: 'fill', source: 'places', filter: ['==', ['get', 'id'], ''], paint: { 'fill-color': '#2563eb', 'fill-opacity': .22 } }, before);
  map.addLayer({ id: 'places-line', type: 'line', source: 'places', paint: { 'line-color': '#2563eb', 'line-width': ['interpolate', ['linear'], ['zoom'], 14, 1, 19, 2.5], 'line-opacity': .9 } }, before);
  map.on('click', 'places-fill', (e) => { const id = e.features[0]?.properties.id; if (id) select(id); });
  map.on('mousemove', 'places-fill', (e) => { map.getCanvas().style.cursor = 'pointer'; setHover(e.features[0]?.properties.id || null); });
  map.on('mouseleave', 'places-fill', () => { map.getCanvas().style.cursor = ''; setHover(null); });
}

function makePins() {
  for (const p of places) {
    const el = document.createElement('button');
    el.className = 'pin'; el.type = 'button'; el.setAttribute('aria-label', `${p.name}, ${sumOf(p)}`);
    el.innerHTML = `<span class="lbl">${esc(p.name)}<small>${sumOf(p)}</small></span><span class="dot"></span>`;
    el.onclick = (e) => { e.stopPropagation(); select(p.id); };
    el.onmouseenter = () => setHover(p.id);
    el.onmouseleave = () => setHover(null);
    const marker = new window.maplibregl.Marker({ element: el, anchor: 'bottom' }).setLngLat(p.center).addTo(map);
    pins.set(p.id, { marker, el });
  }
}

// ---------------------------------------------------------------- near me
let youMarker = null;
function nearMe() {
  const b = $('near');
  if (!navigator.geolocation) { toast('This browser can’t share your location.'); return; }
  b.disabled = true;
  navigator.geolocation.getCurrentPosition((pos) => {
    b.disabled = false; b.classList.add('on');
    userPos = { lat: pos.coords.latitude, lng: pos.coords.longitude };
    if (!youMarker) { const el = document.createElement('div'); el.className = 'you'; youMarker = new window.maplibregl.Marker({ element: el }).setLngLat([userPos.lng, userPos.lat]).addTo(map); }
    youMarker.setLngLat([userPos.lng, userPos.lat]);
    renderList();
    const near = [...places].sort((a, c) => distOf(a) - distOf(c))[0];
    const bb = new window.maplibregl.LngLatBounds([userPos.lng, userPos.lat], [userPos.lng, userPos.lat]);
    if (near) bb.extend(near.center);
    const m = map.getContainer();
    map.fitBounds(bb, { maxZoom: 17, duration: 1400, padding: mobile() ? { top: 80, bottom: m.clientHeight * .46 + 30, left: 60, right: 60 } : { top: 90, bottom: 90, left: 392 + 90, right: 90 } });
    if (!near) toast('No places on the map yet.');
  }, (err) => {
    b.disabled = false;
    toast(err.code === 1 ? 'Location is blocked. Allow it in your browser to sort by distance.' : 'Couldn’t find your location.');
  }, { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 });
}

// ---------------------------------------------------------------- start
function wire() {
  $('q').oninput = (e) => { query = e.target.value.trim().toLowerCase(); renderList(); };
  $('near').onclick = nearMe;
  const list = $('list');
  list.addEventListener('click', (e) => { const b = e.target.closest('button[data-id]'); if (b) select(b.dataset.id); });
  list.addEventListener('mouseover', (e) => setHover(e.target.closest('.item[data-id]')?.dataset.id || null));
  list.addEventListener('mouseleave', () => setHover(null));
  $('grab').onclick = () => { if (!sel) $('panel').classList.toggle('min'); };
  new ResizeObserver(() => document.documentElement.style.setProperty('--sheet-h', mobile() ? `${$('panel').offsetHeight}px` : '0px')).observe($('panel'));
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && sel) select(null); });
}

(async () => {
  hydrateIcons();
  wire();
  await load();
  renderList();
  try { await loadMapLibre(); } catch (e) { toast(e.message); return; }
  map = createMap('map', { ...INDIA });
  map.addControl(new window.maplibregl.NavigationControl({ visualizePitch: true }), mobile() ? 'top-right' : 'top-right');
  tiny = new TinyModels(map, { minZoom: 16 });
  tiny.setPlaces(places);
  map.onStyle(ensureLayers);
  map.on('zoom', () => map.getContainer().classList.toggle('zoomed', map.getZoom() >= 17.5));
  makePins();
  fitAll();
  window.__map = map;
  const want = new URLSearchParams(location.search).get('place');
  if (want && places.some((p) => p.id === want)) map.once('load', () => select(want));
})();
