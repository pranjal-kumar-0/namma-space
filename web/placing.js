// Placement helpers for the editor: where a marker should land near a wall, which doorway or corner a landmark point should
// snap to. Pure maths on scene.json walls ({x1, z1, x2, z2, openings: [[t0, t1], ...]}, metres), no three.js, so it is testable.

export const CLEAR_H = 1.9;                        // while placing, everything above this height is hidden
export const WALL_REACH = 0.6;                     // an AR marker snaps to a wall this close
export const WALL_OFFSET = 0.05;                   // and sits this far into the room
export const POINT_REACH = 0.25;                   // a landmark point snaps to a jamb or corner this close

const len = (w) => Math.hypot(w.x2 - w.x1, w.z2 - w.z1) || 1;

// Closest point of a wall to (x, z): its coordinates, metres along the wall, and the distance.
export function nearestOnWall(w, x, z) {
  const L = len(w), ux = (w.x2 - w.x1) / L, uz = (w.z2 - w.z1) / L;
  const t = Math.min(L, Math.max(0, (x - w.x1) * ux + (z - w.z1) * uz));
  const px = w.x1 + ux * t, pz = w.z1 + uz * t;
  return { x: px, z: pz, t, L, d: Math.hypot(x - px, z - pz) };
}

// The marker spot for a click near a wall: on the wall line, 5 cm into the room, facing the room (yaw = atan2(dx, dz)).
// The room side is the one with walkable floor (`walkable(x, z)`); when that doesn't decide it, the side the cursor is on.
export function wallSnap(walls, x, z, walkable = null, { reach = WALL_REACH, offset = WALL_OFFSET } = {}) {
  let best = null;
  walls.forEach((w, i) => {
    const n = nearestOnWall(w, x, z);
    if (n.d <= reach && (!best || n.d < best.n.d)) best = { w, i, n };
  });
  if (!best) return null;
  const { w, n } = best, L = n.L, nx = -(w.z2 - w.z1) / L, nz = (w.x2 - w.x1) / L;
  let side = (x - n.x) * nx + (z - n.z) * nz >= 0 ? 1 : -1;
  if (walkable) {
    const open = (s) => [0.4, 0.8].some((d) => walkable(n.x + nx * s * d, n.z + nz * s * d));
    const [p, m] = [open(1), open(-1)];
    if (p !== m) side = p ? 1 : -1;
  }
  const fx = nx * side, fz = nz * side;
  return { pos: [+(n.x + fx * offset).toFixed(3), +(n.z + fz * offset).toFixed(3)], yaw: +Math.atan2(fx, fz).toFixed(4), wall: best.i, d: n.d };
}

// Both jamb points of every doorway: [{a: [x, z], b: [x, z], wall, width}].
export function doorways(walls) {
  const out = [];
  walls.forEach((w, wall) => {
    const L = len(w), at = (s) => [w.x1 + (w.x2 - w.x1) * s / L, w.z1 + (w.z2 - w.z1) * s / L];
    for (const [t0, t1] of w.openings || []) out.push({ a: at(t0), b: at(t1), wall, width: Math.abs(t1 - t0) });
  });
  return out;
}

export const corners = (walls) => walls.flatMap((w) => [[w.x1, w.z1], [w.x2, w.z2]]);

// The jamb or wall corner within `reach` of (x, z), jambs first: {pt: [x, z], kind}.
export function snapPoint(walls, x, z, reach = POINT_REACH) {
  const near = (cands, kind) => {
    let best = null;
    for (const c of cands) { const d = Math.hypot(c[0] - x, c[1] - z); if (d <= reach && (!best || d < best.d)) best = { pt: c, kind, d }; }
    return best;
  };
  return near(doorways(walls).flatMap((d) => [d.a, d.b]), 'jamb') || near(corners(walls), 'corner');
}

// The doorway under (x, z): across the opening, within 40 cm of the wall, and not in the outer fifth at either end
// (there the jamb snap wins, so a single jamb can still be picked).
export function doorwayAt(walls, x, z) {
  let best = null;
  for (const d of doorways(walls)) {
    const w = walls[d.wall], L = len(w), ux = (w.x2 - w.x1) / L, uz = (w.z2 - w.z1) / L;
    const t = (x - w.x1) * ux + (z - w.z1) * uz, t0 = (d.a[0] - w.x1) * ux + (d.a[1] - w.z1) * uz, t1 = (d.b[0] - w.x1) * ux + (d.b[1] - w.z1) * uz;
    const lo = Math.min(t0, t1), hi = Math.max(t0, t1), inset = (hi - lo) * 0.2;
    const across = Math.abs((x - w.x1) * -uz + (z - w.z1) * ux);
    if (t >= lo + inset && t <= hi - inset && across <= 0.4 && (!best || across < best.across)) best = { ...d, across };
  }
  return best;
}

// Moves a point by `step` metres along the screen directions right / up, given those as unit floor vectors.
export const nudged = (pos, right, up, dx, dy, step) => [pos[0] + (right[0] * dx + up[0] * dy) * step, pos[1], pos[2] + (right[1] * dx + up[1] * dy) * step].map((v) => +v.toFixed(3));
