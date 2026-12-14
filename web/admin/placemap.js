// Admin "Place on map": drag a pin to the scan's origin, rotate the outline onto the building, save the geo.
// Geo convention: see web/mapcore.js (heading_deg = compass bearing of the scan's -z axis).
import { loadMapLibre, createMap, TinyModels, footprintRing } from '/mapcore.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const DEFAULT = { lat: 19.133, lng: 72.913, heading_deg: 0, scale: 1 };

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
      <p class="md-hint">Drag the pin to the scan's origin, then rotate until the blue outline sits on the building. Zoom in close for the last metre.</p>
      <label>Rotation <output id="mdHdOut"></output><input type="range" id="mdHd" min="0" max="360" step="0.5"></label>
      <div class="md-btns"><button class="btn sm" data-d="-15" type="button">-15°</button><button class="btn sm" data-d="-1" type="button">-1°</button>
        <button class="btn sm" data-d="1" type="button">+1°</button><button class="btn sm" data-d="15" type="button">+15°</button></div>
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

  const info = await api(`/api/admin/scans/${encodeURIComponent(job.id)}/footprint`).catch(() => ({ footprint: [], tiny: null, model: {} }));
  const geo = { ...DEFAULT, ...(job.geo || {}) };
  map = createMap($('mdMap'), { center: [geo.lng, geo.lat], zoom: job.geo ? 19 : 12, pitch: 0 });
  map.addControl(new window.maplibregl.NavigationControl(), 'bottom-left');
  const marker = new window.maplibregl.Marker({ draggable: true, color: '#2563eb' }).setLngLat([geo.lng, geo.lat]).addTo(map);
  const tiny = new TinyModels(map, { minZoom: 14, opacity: 0.8 });
  const fc = () => ({ type: 'FeatureCollection', features: info.footprint.length > 2 ? [{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [footprintRing(geo, info.footprint)] } }] : [] });
  const sync = () => {
    marker.setLngLat([geo.lng, geo.lat]);
    map.getSource?.('fp')?.setData(fc());
    tiny.setPlaces(info.tiny ? [{ id: job.id, geo: { ...geo }, tiny: info.tiny, model: info.model }] : []);
    $('mdHd').value = geo.heading_deg; $('mdHdOut').textContent = `${geo.heading_deg.toFixed(1)}°`;
  };
  map.onStyle(() => {
    if (map.getSource('fp')) return;
    map.addSource('fp', { type: 'geojson', data: fc() });
    const before = map.getLayer('tiny-models') ? 'tiny-models' : undefined;
    map.addLayer({ id: 'fp-fill', type: 'fill', source: 'fp', paint: { 'fill-color': '#2563eb', 'fill-opacity': .2 } }, before);
    map.addLayer({ id: 'fp-line', type: 'line', source: 'fp', paint: { 'line-color': '#2563eb', 'line-width': 2.5 } }, before);
  });
  marker.on('drag', () => { const l = marker.getLngLat(); geo.lng = l.lng; geo.lat = l.lat; sync(); });
  const setHeading = (h) => { geo.heading_deg = ((h % 360) + 360) % 360; sync(); };
  $('mdHd').oninput = (e) => setHeading(+e.target.value);
  dlg.querySelectorAll('[data-d]').forEach((b) => { b.onclick = () => setHeading(geo.heading_deg + +b.dataset.d); });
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
  $('mdSave').onclick = () => save({ geo: { lat: +geo.lat.toFixed(7), lng: +geo.lng.toFixed(7), heading_deg: +geo.heading_deg.toFixed(2), scale: geo.scale || 1 } }, 'Position saved');
  $('mdRemove').onclick = () => save({ geo: null }, 'Removed from the map');
}
