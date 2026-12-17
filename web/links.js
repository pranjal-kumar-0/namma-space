// Linked scans (GET /api/links, roomkit/links.py): a neighbouring scan joined through a door is drawn, routed and
// walked as part of this one. Everything here is in this scan's frame; T places the neighbour in it:
//   this = R(yaw) other + (x, z),  floor heights this = other + y,  R(yaw) (x, z) = (x cos - z sin, x sin + z cos)
import { heightAt } from './nav.js';

export const rot = (T, x, z) => { const a = T.yaw_deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a); return [x * c - z * s, x * s + z * c]; };
export const toThis = (T, x, z) => { const [rx, rz] = rot(T, x, z); return [rx + T.x, rz + T.z]; };
export const toOther = (T, x, z) => rot({ yaw_deg: -T.yaw_deg }, x - T.x, z - T.z);

const DOOR_REACH = 1.2;      // the opened strip runs this far into each scan from the door line

// The two walkable grids as one, in this scan's frame and cell size: this scan's cells as they are, the neighbour's
// resampled into the cells this scan leaves blocked, and a strip through the doorway opened so the two join.
export function mergeGrid(A, B, T, door) {
  const yB = Math.round((T.y || 0) * 100);
  let x0 = A.ox, z0 = A.oz, x1 = A.ox + A.w * A.cell, z1 = A.oz + A.h * A.cell;
  for (const [cx, cz] of [[B.ox, B.oz], [B.ox + B.w * B.cell, B.oz], [B.ox, B.oz + B.h * B.cell], [B.ox + B.w * B.cell, B.oz + B.h * B.cell]]) {
    const [x, z] = toThis(T, cx, cz);
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z);
  }
  const cell = A.cell, pi = Math.ceil((A.ox - x0) / cell), pj = Math.ceil((A.oz - z0) / cell);   // A's cells stay aligned
  const ox = A.ox - pi * cell, oz = A.oz - pj * cell;
  const w = pi + A.w + Math.ceil((x1 - (A.ox + A.w * cell)) / cell), h = pj + A.h + Math.ceil((z1 - (A.oz + A.h * cell)) / cell);
  const clr = new Uint8Array(w * h), hgt = new Int16Array(w * h), inA = new Uint8Array(w * h);
  for (let j = 0; j < A.h; j++) {
    for (let i = 0; i < A.w; i++) {
      const k = (j + pj) * w + i + pi;
      clr[k] = A.clr[j * A.w + i]; hgt[k] = A.hgt ? A.hgt[j * A.w + i] : 0; inA[k] = 1;
    }
  }
  const a = T.yaw_deg * Math.PI / 180, c = Math.cos(-a), s = Math.sin(-a);
  for (let j = 0; j < h; j++) {
    const z = oz + (j + 0.5) * cell;
    for (let i = 0; i < w; i++) {
      const k = j * w + i;
      if (clr[k]) continue;
      const x = ox + (i + 0.5) * cell, dx = x - T.x, dz = z - T.z;
      const bi = Math.floor((dx * c - dz * s - B.ox) / B.cell), bj = Math.floor((dx * s + dz * c - B.oz) / B.cell);
      if (bi < 0 || bj < 0 || bi >= B.w || bj >= B.h) continue;
      const bk = bj * B.w + bi;
      if (B.clr[bk] || !inA[k]) { clr[k] = B.clr[bk]; hgt[k] = (B.hgt ? B.hgt[bk] : 0) + yB; }
    }
  }
  // the doorway: both scans see the closed door leaf, and each stops a body width short of its own walls
  const [ux, uz] = door.dir, half = door.width / 2 - 0.05;
  const hA = Math.round(heightAt(A, door.at[0] - ux * 0.6, door.at[1] - uz * 0.6) * 100);
  const [bx, bz] = toOther(T, door.at[0] + ux * 0.6, door.at[1] + uz * 0.6);
  const hBd = Math.round(heightAt(B, bx, bz) * 100) + yB;
  const r = Math.ceil((DOOR_REACH + door.width) / cell), [ci, cj] = [Math.floor((door.at[0] - ox) / cell), Math.floor((door.at[1] - oz) / cell)];
  for (let j = Math.max(0, cj - r); j < Math.min(h, cj + r); j++) {
    for (let i = Math.max(0, ci - r); i < Math.min(w, ci + r); i++) {
      const x = ox + (i + 0.5) * cell - door.at[0], z = oz + (j + 0.5) * cell - door.at[1];
      const along = x * ux + z * uz, across = -x * uz + z * ux;
      if (Math.abs(across) > half || Math.abs(along) > DOOR_REACH) continue;
      const k = j * w + i;
      const edge = Math.round(Math.min(half - Math.abs(across), 0.6) * 100);   // clearance falls off toward the jambs
      if (!clr[k] || Math.abs(along) < 0.4) hgt[k] = along < 0 ? hA : hBd;
      clr[k] = Math.max(clr[k], Math.max(8, edge));
    }
  }
  return { ox, oz, cell, w, h, clr, hgt };
}

// The neighbour's places in this frame (AR markers and landmarks belong to its own floor and stay behind).
export function poisOf(pois, T, other) {
  const y = T.y || 0;
  return pois.filter((p) => p.kind !== 'anchor' && p.kind !== 'landmark').map((p) => {
    const [x, z] = toThis(T, p.pos[0], p.pos[2]);
    const q = { ...p, id: `${other.id}:${p.id}`, pos: [x, p.pos[1] + y, z], scan: other.name, linked: true };
    if (p.polygon) q.polygon = p.polygon.map(([px, pz]) => toThis(T, px, pz));
    return q;
  });
}

export const wallsOf = (walls, T) => walls.map((wl) => {
  const [x1, z1] = toThis(T, wl.x1, wl.z1), [x2, z2] = toThis(T, wl.x2, wl.z2);
  return { x1, z1, x2, z2 };
});

// Walk mode ignores walls in this strip (the same shape as nav.json "openings").
export const opening = (door) => ({
  a: [door.at[0] - door.dir[0] * DOOR_REACH, door.at[1] - door.dir[1] * DOOR_REACH],
  b: [door.at[0] + door.dir[0] * DOOR_REACH, door.at[1] + door.dir[1] * DOOR_REACH], width: door.width - 0.1, extend: 0,
});
