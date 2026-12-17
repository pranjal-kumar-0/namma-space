// Admin "Place on map": drag a pin to the scan's origin, rotate the outline onto the building, save the geo.
// Geo convention: see web/mapcore.js (heading_deg = compass bearing of the scan's -z axis).
import { loadMapLibre, createMap, TinyModels, footprintRing, centerOf } from '/mapcore.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const DEFAULT = { lat: 19.133, lng: 72.913, heading_deg: 0, scale: 1, altitude_m: 0 };
const FLOOR_M = 3.5;                     // one storey, for the floor up / down buttons

// opts: {job, api, json, toast, onSaved}
export async function placeOnMap({ job, api, json, toast, onSaved }) {
  let dlg = document.getElementById('mapDlg');
  dlg?.remove();
  dlg = document.createElement('dialog');
  dlg.id = 'mapDlg'; dlg.className = 'mapdlg';
  dlg.innerHTML = `<div class="md-map" id="mdMap"></div>
    <div class="md-top card">
      <div class="md-h"><b>Place ${esc(job.name)} on the map</b><button class="btn ghost sm" id="mdClose" type="button">Close</button></div>
      <label class="md-search"><input class="input" id="mdQ" type="search" placeholder="Search an address or place" autocomplete="off" aria-label="Search an address or place"></label>
      <ul class="md-res" id="mdRes" hidden></ul>
    </div>
    <div class="md-ctl card">
      <p class="md-hint">Drag the pin to the scan's origin, then rotate until the blue outline sits on the building. Zoom in close for the last metre. Other scans on the map show in grey.</p>
      <label>Rotation <output id="mdHdOut"></output><input type="range" id="mdHd" min="0" max="360" step="0.5"></label>
      <div class="md-btns"><button class="btn sm" data-d="-15" type="button">-15°</button><button class="btn sm" data-d="-1" type="button">-1°</button>
        <button class="btn sm" data-d="1" type="button">+1°</button><button class="btn sm" data-d="15" type="button">+15°</button></div>
      <label>Height above ground <output id="mdAltOut"></output><input type="range" id="mdAlt" min="0" max="120" step="0.5"></label>
      <div class="md-btns"><button class="btn sm" data-f="-1" type="button">Floor down</button><button class="btn sm" data-f="1" type="button">Floor up</button>
        <input class="input md-alt" id="mdAltN" type="number" min="0" max="500" step="0.5" aria-label="Height above ground in metres"></div>
      <label>Model preview <output id="mdOpOut"></output><input type="range" id="mdOp" min="0" max="100" step="5" value="80"></label>
      <p class="err" id="mdErr" role="alert"></p>
      <div class="md-btns"><button class="btn primary" id="mdSave" type="button">Save position</button>
        <button class="btn danger" id="mdRemove" type="button" ${job.geo ? '' : 'hidden'}>Remove from map</button></div>
    </div>`;
  document.body.append(dlg);
  dlg.showModal();
  const $ = (id) => dlg.querySelector('#' + id);
  $('mdClose').onclick = () => dlg.close();
  dlg.addEventListener('close', () => { map?.remove(); dlg.remove(); });
  let map = null;
  try { await loadMapLibre(); } catch (e) { $('mdErr').textContent = e.message; return; }

  // the other scans already on the map (drafts too), drawn in grey so this one can be lined up beside them
  const [info, others] = await Promise.all([
    api(`/api/admin/scans/${encodeURIComponent(job.id)}/footprint`).catch(() => ({ footprint: [], tiny: null, model: {} })),
    fetch('/api/places?drafts=1').then((r) => (r.ok ? r.json() : [])).then((ps) => ps.filter((p) => p.id !== job.id)).catch(() => [])]);
  const near = !job.geo && others[0];                // a new scan starts on the last placed one, at its height
  const geo = { ...DEFAULT, ...(near ? { lat: near.geo.lat, lng: near.geo.lng, altitude_m: near.geo.altitude_m || 0 } : {}), ...(job.geo || {}) };
  map = createMap($('mdMap'), { center: [geo.lng, geo.lat], zoom: job.geo ? 19 : near ? 17 : 12, pitch: geo.altitude_m > 0 ? 55 : 0 });
  map.addControl(new window.maplibregl.NavigationControl(), 'bottom-left');
  const marker = new window.maplibregl.Marker({ draggable: true, color: '#2563eb' }).setLngLat([geo.lng, geo.lat]).addTo(map);
  const tiny = new TinyModels(map, { minZoom: 14, opacity: 0.8 });
  const fc = () => ({ type: 'FeatureCollection', features: info.footprint.length > 2 ? [{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [footprintRing(geo, info.footprint)] } }] : [] });
  const sync = () => {
    marker.setLngLat([geo.lng, geo.lat]);
    map.getSource?.('fp')?.setData(fc());
    tiny.setPlaces([...(info.tiny ? [{ id: job.id, geo: { ...geo }, tiny: info.tiny, model: info.model }] : []), ...others.filter((p) => p.tiny)]);
    $('mdHd').value = geo.heading_deg; $('mdHdOut').textContent = `${geo.heading_deg.toFixed(1)}°`;
    const a = geo.altitude_m || 0, fl = Math.round(a / FLOOR_M);
    $('mdAlt').value = Math.min(120, a); $('mdAltN').value = a;
    $('mdAltOut').textContent = a < 0.25 ? 'Ground' : `${a.toFixed(1)} m${fl >= 1 && Math.abs(a - fl * FLOOR_M) < 0.3 ? `, floor ${fl}` : ''}`;
  };
  const othersFc = {
    type: 'FeatureCollection',
    features: others.flatMap((p) => [
      ...(p.footprint?.length > 2 ? [{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [footprintRing(p.geo, p.footprint)] } }] : []),
      { type: 'Feature', properties: { name: p.name + (p.geo.altitude_m > 0 ? ` (${p.geo.altitude_m} m up)` : '') }, geometry: { type: 'Point', coordinates: centerOf(p.geo, p.footprint) } }]),
  };
  map.onStyle(() => {
    if (map.getSource('fp')) return;
    map.addSource('others', { type: 'geojson', data: othersFc });
    const below = map.getLayer('tiny-models') ? 'tiny-models' : undefined;
    map.addLayer({ id: 'others-fill', type: 'fill', source: 'others', filter: ['==', '$type', 'Polygon'], paint: { 'fill-color': '#64748b', 'fill-opacity': .14 } }, below);
    map.addLayer({ id: 'others-line', type: 'line', source: 'others', filter: ['==', '$type', 'Polygon'], paint: { 'line-color': '#64748b', 'line-width': 1.5, 'line-dasharray': [2, 1.5] } }, below);
    map.addLayer({ id: 'others-label', type: 'symbol', source: 'others', filter: ['==', '$type', 'Point'],
      layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Regular'], 'text-size': 12, 'text-offset': [0, 1.2] },
      paint: { 'text-color': '#334155', 'text-halo-color': '#fff', 'text-halo-width': 1.5 } });
    map.addSource('fp', { type: 'geojson', data: fc() });
    const before = map.getLayer('tiny-models') ? 'tiny-models' : undefined;
    map.addLayer({ id: 'fp-fill', type: 'fill', source: 'fp', paint: { 'fill-color': '#2563eb', 'fill-opacity': .2 } }, before);
    map.addLayer({ id: 'fp-line', type: 'line', source: 'fp', paint: { 'line-color': '#2563eb', 'line-width': 2.5 } }, before);
  });
  marker.on('drag', () => { const l = marker.getLngLat(); geo.lng = l.lng; geo.lat = l.lat; sync(); });
  const setHeading = (h) => { geo.heading_deg = ((h % 360) + 360) % 360; sync(); };
  $('mdHd').oninput = (e) => setHeading(+e.target.value);
  dlg.querySelectorAll('[data-d]').forEach((b) => { b.onclick = () => setHeading(geo.heading_deg + +b.dataset.d); });
  const setAlt = (v) => {
    geo.altitude_m = Math.max(0, Math.min(500, Math.round((+v || 0) * 2) / 2));
    if (geo.altitude_m > 0 && map.getPitch() < 30) map.easeTo({ pitch: 55, duration: 600 });   // tilt so the height shows
    sync();
  };
  $('mdAlt').oninput = (e) => setAlt(e.target.value);
  $('mdAltN').onchange = (e) => setAlt(e.target.value);
  dlg.querySelectorAll('[data-f]').forEach((b) => { b.onclick = () => setAlt(Math.round(((geo.altitude_m || 0) + +b.dataset.f * FLOOR_M) / FLOOR_M) * FLOOR_M); });
  $('mdOp').oninput = (e) => { tiny.setOpacity(+e.target.value / 100); $('mdOpOut').textContent = `${e.target.value}%`; };
  $('mdOpOut').textContent = '80%';
  if (!info.tiny) { $('mdOp').disabled = true; $('mdOpOut').textContent = 'no tiny model yet'; }
  sync();
  // clicking the map moves the pin there
  map.on('click', (e) => { geo.lng = e.lngLat.lng; geo.lat = e.lngLat.lat; sync(); });

  // address search: Nominatim, one request at a time, at most one per second, 600 ms after typing stops
  let timer = null, lastReq = 0, seq = 0;
  const res = $('mdRes');
  async function search(q) {
    const mine = ++seq;
    const wait = Math.max(0, lastReq + 1100 - Date.now());
    if (wait) await new Promise((r) => setTimeout(r, wait));
    if (mine !== seq) return;
    lastReq = Date.now();
    res.hidden = false; res.innerHTML = '<li class="md-none">Searching…</li>';
    try {
      const lang = (navigator.language || 'en').split(',')[0];
      const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=6&accept-language=${encodeURIComponent(lang)}&q=${encodeURIComponent(q)}`);
      if (!r.ok) throw new Error(`Search replied ${r.status}`);
      const items = await r.json();
      if (mine !== seq) return;
      res.innerHTML = items.length ? items.map((it, i) => `<li><button type="button" data-i="${i}">${esc(it.display_name)}</button></li>`).join('') : '<li class="md-none">No results</li>';
      res.onclick = (e) => {
        const b = e.target.closest('button[data-i]');
        if (!b) return;
        const it = items[+b.dataset.i];
        geo.lat = +it.lat; geo.lng = +it.lon; sync();
        map.flyTo({ center: [geo.lng, geo.lat], zoom: 19, duration: 1200 });
        res.hidden = true;
      };
    } catch (e) { res.innerHTML = `<li class="md-none">${esc(e.message || 'Search failed')}</li>`; }
  }
  $('mdQ').oninput = (e) => {
    clearTimeout(timer);
    const q = e.target.value.trim();
    if (q.length < 3) { seq++; res.hidden = true; return; }
    timer = setTimeout(() => search(q), 600);
  };

  const save = async (body, msg) => {
    $('mdErr').textContent = '';
    try { await api(`/api/admin/scans/${encodeURIComponent(job.id)}`, json('PATCH', body)); toast(msg); dlg.close(); onSaved?.(); } catch (e) { $('mdErr').textContent = e.message; }
  };
  $('mdSave').onclick = () => save({ geo: { lat: +geo.lat.toFixed(7), lng: +geo.lng.toFixed(7), heading_deg: +geo.heading_deg.toFixed(2), scale: geo.scale || 1, altitude_m: geo.altitude_m || 0 } }, 'Position saved');
  $('mdRemove').onclick = () => save({ geo: null }, 'Removed from the map');
}
