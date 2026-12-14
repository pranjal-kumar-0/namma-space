// Shared by the map home page (map.js) and the admin "Place on map" dialog: MapLibre setup with a raster fallback,
// the scan <-> world maths, and a custom layer that draws the tiny 3D models at their true place.
//
// Geo convention (same as roomkit/geo.py): geo = {lat, lng, heading_deg, scale}. (lat, lng) is the scan frame's origin.
// heading_deg is the compass bearing, clockwise from north, that the scan's -z axis points to (0 = -z is north, +x east).
// A scan point (x, z) is, in metres from the origin:
//   east = scale * (x cos h - z sin h)     north = scale * (-x sin h - z cos h)

export const MAPLIBRE = '4.7.1';
export const STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';
const M_PER_DEG = 111320;

export function loadMapLibre() {
  if (window.maplibregl) return Promise.resolve(window.maplibregl);
  return new Promise((resolve, reject) => {
    const base = `https://cdn.jsdelivr.net/npm/maplibre-gl@${MAPLIBRE}/dist/`;
    if (!document.querySelector('link[data-maplibre]')) {
      const l = document.createElement('link');
      l.rel = 'stylesheet'; l.href = base + 'maplibre-gl.css'; l.dataset.maplibre = '';
      document.head.append(l);
    }
    const s = document.createElement('script');
    s.src = base + 'maplibre-gl.js';
    s.onload = () => resolve(window.maplibregl);
    s.onerror = () => reject(new Error('Could not load the map library. Check your connection.'));
    document.head.append(s);
  });
}

// ---------------------------------------------------------------- maths
export const rad = (d) => (d * Math.PI) / 180;
export function scanToEN(geo, x, z) {
  const h = rad(geo.heading_deg || 0), s = geo.scale || 1;
  return [s * (x * Math.cos(h) - z * Math.sin(h)), s * (-x * Math.sin(h) - z * Math.cos(h))];
}
export function enToLngLat(geo, east, north) {
  return [geo.lng + east / (M_PER_DEG * Math.cos(rad(geo.lat))), geo.lat + north / M_PER_DEG];
}
export const scanToLngLat = (geo, x, z) => enToLngLat(geo, ...scanToEN(geo, x, z));
export function footprintRing(geo, fp) {
  const ring = fp.map(([x, z]) => scanToLngLat(geo, x, z));
  if (ring.length) ring.push(ring[0]);
  return ring;
}
export function centerOf(geo, fp) {
  if (!fp?.length) return [geo.lng, geo.lat];
  let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9;
  for (const [x, z] of fp) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
  return scanToLngLat(geo, (x0 + x1) / 2, (z0 + z1) / 2);
}
export function sizeOf(fp) {
  if (!fp?.length) return 20;
  let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9;
  for (const [x, z] of fp) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
  return Math.max(x1 - x0, z1 - z0, 4);
}
// zoom at which a thing `metres` long fills `frac` of `pixels` at this latitude
export function zoomFor(metres, lat, pixels, frac = .5) {
  return Math.log2((78271.52 * Math.cos(rad(lat)) * (pixels * frac)) / metres);
}
export const fmtDist = (m) => (m < 950 ? `${Math.round(m / 10) * 10 || 10} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`);
export function haversine(a, b) {
  const R = 6371000, dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// ---------------------------------------------------------------- map
const RASTER_STYLE = {
  version: 8,
  sources: { osm: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256, maxzoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors' } },
  layers: [{ id: 'osm', type: 'raster', source: 'osm' }],
};

// Creates the map on OpenFreeMap Liberty; if that style cannot be loaded it falls back to OpenStreetMap raster tiles.
// map.onStyle(fn) runs fn now (if the style is ready) and again every time the style is replaced.
export function createMap(container, opts = {}) {
  const ml = window.maplibregl;
  const map = new ml.Map({ container, style: STYLE_URL, center: [72.913, 19.133], zoom: 11, maxPitch: 70, attributionControl: false,
    dragRotate: true, ...opts });
  map.addControl(new ml.AttributionControl({ compact: true }), 'bottom-right');
  const hooks = [];
  let styled = false, fellBack = false;
  map.onStyle = (fn) => { hooks.push(fn); if (styled) fn(); };
  map.on('style.load', () => { styled = true; hooks.forEach((f) => f()); });
  map.on('error', (e) => {
    if (styled || fellBack) return;                   // a missing tile is not a reason to change the style
    fellBack = true;
    console.warn('map style failed, using OpenStreetMap tiles', e?.error?.message);
    map.setStyle(RASTER_STYLE);
  });
  return map;
}

// ---------------------------------------------------------------- tiny 3D models as a custom layer
// Each model is drawn with its own matrix (map projection x place transform, multiplied in double precision):
// a mercator unit is 40,000 km, so a metre-sized model next to its translation would jitter in float32.
export class TinyModels {
  constructor(map, { minZoom = 16, opacity = 0.82, tint = 0xdbe7ff } = {}) {
    this.map = map; this.minZoom = minZoom; this.opacity = opacity; this.tint = tint;
    this.items = new Map();       // id -> {place, group, state: 'idle'|'loading'|'ready'|'failed'}
    this.hl = null;
    this.id = 'tiny-models';
    this.ready = import('three').then(async (THREE) => {
      const [{ GLTFLoader }, { MeshoptDecoder }] = await Promise.all([
        import('three/addons/loaders/GLTFLoader.js'), import('three/addons/libs/meshopt_decoder.module.js')]);
      this.THREE = THREE;
      this.loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
      this.camera = new THREE.Camera();
      this.scene = new THREE.Scene();
      this.L = new THREE.Matrix4();
      this.P = new THREE.Matrix4();
      return THREE;
    });
    map.onStyle(() => { if (!map.getLayer(this.id)) map.addLayer(this.layer()); });
  }

  setPlaces(places) {
    const keep = new Set(places.map((p) => p.id));
    for (const [id, it] of this.items) if (!keep.has(id)) { it.group && this.scene?.remove(it.group); this.items.delete(id); }
    for (const p of places) {
      const it = this.items.get(p.id);
      if (it) { if (it.place.tiny !== p.tiny) it.state = 'idle'; it.place = p; } else this.items.set(p.id, { place: p, group: null, state: 'idle' });
    }
    this.map.triggerRepaint();
  }
  setOpacity(o) { this.opacity = o; for (const it of this.items.values()) this.restyle(it); this.map.triggerRepaint(); }
  setHighlight(id) { this.hl = id; this.map.triggerRepaint(); }

  async load(it) {
    if (it.state !== 'idle' || !it.place.tiny) return;
    it.state = 'loading';
    await this.ready;
    const THREE = this.THREE;
    try {
      const gltf = await this.loader.loadAsync(it.place.tiny);
      const g = new THREE.Group();
      g.add(gltf.scene);
      gltf.scene.position.y = it.place.model?.offset_y || 0;
      const ceil = it.place.model?.ceiling;     // cut away the ceiling like the viewer's dollhouse view (about 2.3 m)
      it.clip = ceil ? [new THREE.Plane(new THREE.Vector3(0, -1, 0), (it.place.model?.offset_y || 0) + Math.min(2.3, ceil - 0.4))] : null;
      gltf.scene.traverse((o) => {
        if (!o.isMesh) return;
        const m = o.material;
        o.material = new THREE.MeshBasicMaterial({ map: m.map || null, color: m.map ? this.tint : (m.color || 0xcfd8e8), vertexColors: !!o.geometry.attributes.color,
          side: THREE.DoubleSide, transparent: true, opacity: this.opacity, clippingPlanes: it.clip });
        o.frustumCulled = false;
      });
      it.group = g;
      this.scene.add(g);
      g.visible = false;
      it.state = 'ready';
    } catch (e) {
      console.warn('tiny model failed', it.place.id, e);
      it.state = 'failed';
    }
    this.map.triggerRepaint();
  }
  restyle(it) {
    it.group?.traverse((o) => { if (o.isMesh) o.material.opacity = it.place.id === this.hl ? Math.min(1, this.opacity + .08) : this.opacity; });
  }

  layer() {
    const self = this;
    return {
      id: this.id, type: 'custom', renderingMode: '3d',
      onAdd(map, gl) {
        self.gl = gl;
        self.ready.then((THREE) => {
          self.renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl, antialias: true });
          self.renderer.autoClear = false;
          self.renderer.localClippingEnabled = true;
          map.triggerRepaint();
        });
      },
      onRemove() { self.renderer?.dispose(); self.renderer = null; },
      render(gl, matrix) {
        const map = self.map;
        if (!self.renderer || map.getZoom() < self.minZoom) return;
        const b = map.getBounds().toArray(), pad = 0.002;   // degrees, about 200 m
        const vis = [];
        for (const it of self.items.values()) {
          const g = it.place.geo;
          if (g.lng < b[0][0] - pad || g.lng > b[1][0] + pad || g.lat < b[0][1] - pad || g.lat > b[1][1] + pad) continue;
          if (it.state === 'idle') self.load(it);
          if (it.state === 'ready') vis.push(it);
        }
        if (!vis.length) return;
        const THREE = self.THREE;
        gl.clear(gl.DEPTH_BUFFER_BIT);                       // the scan reads on top of the map's own 3D buildings
        self.renderer.resetState();
        const fade = Math.min(1, (map.getZoom() - self.minZoom) / 1.2);
        for (const it of vis) {
          const g = it.place.geo, mc = window.maplibregl.MercatorCoordinate.fromLngLat([g.lng, g.lat], g.altitude_m || 0);   // lifted for an upper floor
          const s = mc.meterInMercatorCoordinateUnits() * (g.scale || 1), h = rad(g.heading_deg || 0), c = Math.cos(h) * s, sn = Math.sin(h) * s;
          // scan (x, y up, z) -> mercator (x east, y south, z up): see the convention at the top of this file
          self.L.set(c, 0, -sn, mc.x,  sn, 0, c, mc.y,  0, s, 0, mc.z,  0, 0, 0, 1);
          self.P.fromArray(matrix).multiply(self.L);
          self.camera.projectionMatrix.copy(self.P);
          self.camera.projectionMatrixInverse.copy(self.P).invert();
          for (const o of self.items.values()) if (o.group) o.group.visible = o === it;
          const base = it.place.id === self.hl ? Math.min(1, self.opacity + .08) : self.opacity;
          it.group.traverse((o) => { if (o.isMesh) o.material.opacity = base * fade; });
          self.renderer.render(self.scene, self.camera);
        }
      },
    };
  }
}
