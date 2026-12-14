// three.js pieces for the landmark calibration in AR: the floor reticle, the A and B markers, and the scan's walls drawn as
// faint translucent bands (in scan space, so they sit on the real walls once the calibration is right).
import * as THREE from 'three';
import { wallSegments } from './ar_math.js';

const BLUE = 0x2563eb;

// A flat ring on the floor that follows the hit-test point. Its colour tells whether the hit is on the floor.
export function makeReticle() {
  const g = new THREE.Group();
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.07, 0.095, 48).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide, depthTest: false, transparent: true }));
  const halo = new THREE.Mesh(new THREE.RingGeometry(0.095, 0.115, 48).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: BLUE, side: THREE.DoubleSide, depthTest: false, transparent: true, opacity: 0.9 }));
  const dot = new THREE.Mesh(new THREE.CircleGeometry(0.014, 16).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: BLUE, depthTest: false }));
  for (const m of [ring, halo, dot]) { m.renderOrder = 20; g.add(m); }
  g.visible = false;
  return g;
}

function labelTexture(text) {
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const x = c.getContext('2d');
  x.fillStyle = '#fff'; x.beginPath(); x.arc(64, 64, 60, 0, 7); x.fill();
  x.fillStyle = '#2563eb'; x.beginPath(); x.arc(64, 64, 50, 0, 7); x.fill();
  x.fillStyle = '#fff'; x.font = '700 64px Inter, system-ui, sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillText(text, 64, 68);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

// A tapped point: a ring on the floor, a thin pole and a lettered disc that always faces the viewer.
export function makeMarker(letter) {
  const g = new THREE.Group();
  const mat = new THREE.MeshBasicMaterial({ color: BLUE, depthTest: false, transparent: true });
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.05, 0.075, 32).rotateX(-Math.PI / 2), mat);
  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.006, 0.006, 0.45, 8), mat); pole.position.y = 0.225;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: labelTexture(letter), depthTest: false, transparent: true }));
  sprite.scale.set(0.16, 0.16, 1); sprite.position.y = 0.52;
  for (const m of [ring, pole, sprite]) m.renderOrder = 19;
  g.add(ring, pole, sprite);
  return g;
}

// A thin bar between two XR points, lying on the floor.
export function makeSpan(a, b) {
  const len = Math.hypot(b[0] - a[0], b[2] - a[2]) || 0.01;
  const m = new THREE.Mesh(new THREE.PlaneGeometry(len, 0.012).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: BLUE, depthTest: false, transparent: true, opacity: 0.9, side: THREE.DoubleSide }));
  m.position.set((a[0] + b[0]) / 2, Math.min(a[1], b[1]) + 0.01, (a[2] + b[2]) / 2);
  m.rotation.y = Math.atan2(-(b[2] - a[2]), b[0] - a[0]);
  m.renderOrder = 19;
  return m;
}

// The walls as bands from the floor up, with a solid strip along the floor and at every end, in scan space. Built from
// ar_math.wallSegments (doorways are left open). `setLevel(k)`: 1 = clearly visible, 0.3 = very faint.
export function makeWallOverlay(walls) {
  const band = [], edge = [], W = 0.015;
  const quad = (arr, p0, p1, p2, p3) => arr.push(...p0, ...p1, ...p2, ...p0, ...p2, ...p3);
  for (const s of wallSegments(walls)) {
    const dx = s.x2 - s.x1, dz = s.z2 - s.z1, L = Math.hypot(dx, dz), nx = -dz / L * W, nz = dx / L * W;
    quad(band, [s.x1, 0, s.z1], [s.x2, 0, s.z2], [s.x2, s.h, s.z2], [s.x1, s.h, s.z1]);
    quad(edge, [s.x1 - nx, 0.012, s.z1 - nz], [s.x2 - nx, 0.012, s.z2 - nz], [s.x2 + nx, 0.012, s.z2 + nz], [s.x1 + nx, 0.012, s.z1 + nz]);   // along the floor
    for (const [x, z] of [[s.x1, s.z1], [s.x2, s.z2]]) {                                                                                       // up each end
      const ux = dx / L * W, uz = dz / L * W;
      quad(edge, [x - ux, 0, z - uz], [x + ux, 0, z + uz], [x + ux, s.h, z + uz], [x - ux, s.h, z - uz]);
    }
  }
  const geo = (a) => new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(a, 3));
  const bandMat = new THREE.MeshBasicMaterial({ color: BLUE, transparent: true, opacity: 0.15, side: THREE.DoubleSide, depthWrite: false, depthTest: false });
  const edgeMat = new THREE.MeshBasicMaterial({ color: BLUE, transparent: true, opacity: 0.85, side: THREE.DoubleSide, depthWrite: false, depthTest: false });
  const group = new THREE.Group();
  for (const m of [new THREE.Mesh(geo(band), bandMat), new THREE.Mesh(geo(edge), edgeMat)]) { m.frustumCulled = false; m.renderOrder = 5; group.add(m); }
  group.visible = false;
  return { group, setLevel(k) { bandMat.opacity = 0.15 * k; edgeMat.opacity = 0.85 * k; } };
}
