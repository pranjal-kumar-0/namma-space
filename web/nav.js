// Grid navigation over nav.json: A*, string pulling, smoothing and turn-by-turn steps.
// Pure functions on plain arrays (no three.js), so it also runs under node for timing.

const SQRT2 = Math.SQRT2;
const WALK_SPEED = 1.2;          // m/s, for the ETA

const bytes = (b64) => { const bin = atob(b64), a = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i); return a; };

// nav.json: {origin:[x0,z0], cell, w, h, radius, clearance: base64 uint8 cm per cell (0 = blocked), rows along +z,
// height?: base64 int16 floor height in cm per cell, only for scans with floors on several levels (stage, tiers)}
export function loadGrid(nav) {
  const clr = bytes(nav.clearance);
  const hgt = nav.height ? new Int16Array(bytes(nav.height).buffer) : null;
  return { ox: nav.origin[0], oz: nav.origin[1], cell: nav.cell, w: nav.w, h: nav.h, clr, hgt };
}

// Floor height in metres at (x, z), bilinear between cell centres; 0 for single-floor scans.
export function heightAt(g, x, z) {
  if (!g?.hgt) return 0;
  const fx = Math.min(g.w - 1, Math.max(0, (x - g.ox) / g.cell - 0.5)), fz = Math.min(g.h - 1, Math.max(0, (z - g.oz) / g.cell - 0.5));
  const i = Math.min(g.w - 2, Math.floor(fx)), j = Math.min(g.h - 2, Math.floor(fz)), u = fx - i, v = fz - j, H = g.hgt, w = g.w;
  const a = H[j * w + i] + (H[j * w + i + 1] - H[j * w + i]) * u, b = H[(j + 1) * w + i] + (H[(j + 1) * w + i + 1] - H[(j + 1) * w + i]) * u;
  return (a + (b - a) * v) / 100;
}

// Points [[x, z], ...] resampled every `step` m with the floor height as a third value, so a ribbon drawn
// through them follows steps and slopes instead of cutting through them. Flat scans pass through unchanged.
export function drape(g, pts, step = 0.1) {
  if (!g?.hgt || pts.length < 2) return pts;
  const out = [];
  for (let k = 1; k < pts.length; k++) {
    const [ax, az] = pts[k - 1], [bx, bz] = pts[k], n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / step));
    for (let s = 0; s < n; s++) { const x = ax + (bx - ax) * s / n, z = az + (bz - az) * s / n; out.push([x, z, heightAt(g, x, z)]); }
  }
  const [x, z] = pts[pts.length - 1];
  out.push([x, z, heightAt(g, x, z)]);
  return out;
}

export const cellOf = (g, x, z) => [Math.floor((x - g.ox) / g.cell), Math.floor((z - g.oz) / g.cell)];
export const centre = (g, k) => [g.ox + (k % g.w + 0.5) * g.cell, g.oz + (Math.floor(k / g.w) + 0.5) * g.cell];
export function clearanceAt(g, x, z) {
  const [i, j] = cellOf(g, x, z);
  return i < 0 || j < 0 || i >= g.w || j >= g.h ? 0 : g.clr[j * g.w + i];
}

// Nearest walkable cell to (x, z), searching outward ring by ring.
export function snap(g, x, z, maxR = 80) {
  const [ci, cj] = cellOf(g, x, z);
  let best = -1, bd = Infinity;
  for (let r = 0; r <= maxR; r++) {
    for (let j = cj - r; j <= cj + r; j++) {
      if (j < 0 || j >= g.h) continue;
      const edge = j === cj - r || j === cj + r;
      for (let i = ci - r; i <= ci + r; i += edge ? 1 : 2 * r || 1) {
        if (i < 0 || i >= g.w || !g.clr[j * g.w + i]) continue;
        const d = (i - ci) ** 2 + (j - cj) ** 2;
        if (d < bd) { bd = d; best = j * g.w + i; }
      }
    }
    if (best >= 0 && r * r >= bd) return best;    // nothing in a later ring can be closer
  }
  return best;
}

// A good place to stand when a scan opens: the most open walkable cell, preferring ones near (x, z) (the floor centre),
// so walk mode does not start pressed against a wall in a corridor.
export function openSpot(g, x, z) {
  let best = -1, bs = -Infinity;
  for (let k = 0; k < g.clr.length; k++) {
    const c = g.clr[k];
    if (!c) continue;
    const [cx, cz] = centre(g, k), s = Math.min(c, 150) - 4 * Math.hypot(cx - x, cz - z);   // cm of clearance, minus 4 per metre away
    if (s > bs) { bs = s; best = k; }
  }
  return best;
}
// The compass direction [dx, dz] with the longest walkable run from (x, z): where to face on arrival.
export function longestView(g, x, z, maxD = 20) {
  let best = [0, -1], bd = -1;
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * Math.PI * 2, dx = Math.sin(a), dz = -Math.cos(a);
    let d = 0;
    while (d < maxD && clearanceAt(g, x + dx * (d + 0.25), z + dz * (d + 0.25))) d += 0.25;
    if (d > bd) { bd = d; best = [dx, dz]; }
  }
  return best;
}

// Min-heap of cell indices keyed by a Float32Array of priorities.
class Heap {
  constructor() { this.a = []; this.p = []; }
  get size() { return this.a.length; }
  push(k, pri) {
    const { a, p } = this; let i = a.length; a.push(k); p.push(pri);
    while (i > 0) { const u = (i - 1) >> 1; if (p[u] <= pri) break; a[i] = a[u]; p[i] = p[u]; i = u; }
    a[i] = k; p[i] = pri;
  }
  pop() {
    const { a, p } = this, top = a[0], k = a.pop(), pri = p.pop(), n = a.length;
    if (n) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1; if (c >= n) break;
        if (c + 1 < n && p[c + 1] < p[c]) c++;
        if (p[c] >= pri) break;
        a[i] = a[c]; p[i] = p[c]; i = c;
      }
      a[i] = k; p[i] = pri;
    }
    return top;
  }
}

const DIRS = [[1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1], [1, 1, SQRT2], [1, -1, SQRT2], [-1, 1, SQRT2], [-1, -1, SQRT2]];
// moving len cells into a cell with clearance c cm costs len * (1 + 0.3 m / c): paths keep to the middle of gaps
const stepCost = (g, k, len) => len * g.cell * (1 + 30 / g.clr[k]);

function expand(g, k, visit) {
  const i = k % g.w, j = (k - i) / g.w, { w, h, clr } = g;
  for (const [di, dj, len] of DIRS) {
    const ni = i + di, nj = j + dj;
    if (ni < 0 || nj < 0 || ni >= w || nj >= h) continue;
    const n = nj * w + ni;
    if (!clr[n] || (di && dj && (!clr[j * w + ni] || !clr[nj * w + i]))) continue;   // no corner cutting
    visit(n, len);
  }
}

// A*, 8-connected, octile heuristic (admissible: every step costs at least its length). Returns cell indices.
export function astar(g, start, goal) {
  if (start < 0 || goal < 0) return null;
  const N = g.w * g.h, cost = new Float32Array(N).fill(Infinity), from = new Int32Array(N).fill(-1);
  const gi = goal % g.w, gj = (goal - gi) / g.w;
  const hfn = (k) => {
    const dx = Math.abs(k % g.w - gi), dz = Math.abs(Math.floor(k / g.w) - gj);
    return g.cell * (Math.max(dx, dz) + (SQRT2 - 1) * Math.min(dx, dz));
  };
  const open = new Heap();
  cost[start] = 0; open.push(start, hfn(start));
  const closed = new Uint8Array(N);
  while (open.size) {
    const k = open.pop();
    if (k === goal) break;
    if (closed[k]) continue;
    closed[k] = 1;
    expand(g, k, (n, len) => {
      const c = cost[k] + stepCost(g, n, len);
      if (c < cost[n]) { cost[n] = c; from[n] = k; open.push(n, c + hfn(n)); }
    });
  }
  if (start !== goal && from[goal] < 0) return null;
  const out = [goal];
  for (let k = goal; k !== start; k = from[k]) out.push(from[k]);
  return out.reverse();
}

// Dijkstra from one cell to all: walking distance in metres per cell (Infinity if unreachable).
export function distanceField(g, start) {
  const N = g.w * g.h, cost = new Float32Array(N).fill(Infinity), dist = new Float32Array(N).fill(Infinity);
  if (start < 0) return dist;
  const open = new Heap();
  cost[start] = 0; dist[start] = 0; open.push(start, 0);
  const closed = new Uint8Array(N);
  while (open.size) {
    const k = open.pop();
    if (closed[k]) continue;
    closed[k] = 1;
    expand(g, k, (n, len) => {
      const c = cost[k] + stepCost(g, n, len);
      if (c < cost[n]) { cost[n] = c; dist[n] = dist[k] + len * g.cell; open.push(n, c); }
    });
  }
  return dist;
}

// Straight line a -> b stays on cells with at least minClr cm of clearance.
function lineOfSight(g, a, b, minClr) {
  const [ax, az] = a, [bx, bz] = b, L = Math.hypot(bx - ax, bz - az), n = Math.ceil(L / (g.cell * 0.5));
  for (let s = 1; s < n; s++) {
    const t = s / n;
    if (clearanceAt(g, ax + (bx - ax) * t, az + (bz - az) * t) < minClr) return false;
  }
  return true;
}

// Greedy string pulling: from each kept point jump to the furthest path point still in sight. The sight line
// must keep the clearance of its ends (up to 40 cm), so a pulled path doesn't swap the middle of a corridor
// for skimming a corner.
function pull(g, cells) {
  const pts = cells.map((k) => centre(g, k)), clr = cells.map((k) => g.clr[k]);
  const out = [pts[0]];
  let i = 0;
  while (i < pts.length - 1) {
    let j = Math.min(pts.length - 1, i + 400);
    while (j > i + 1 && !lineOfSight(g, pts[i], pts[j], Math.min(40, clr[i], clr[j]))) j--;
    out.push(pts[j]); i = j;
  }
  return out;
}

export const polyLength = (pts) => pts.reduce((s, p, i) => (i ? s + Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) : 0), 0);

// Chaikin corner cutting, endpoints kept: a softer line for display.
export function smooth(pts, iters = 2) {
  for (let it = 0; it < iters && pts.length > 2; it++) {
    const out = [pts[0]];
    for (let i = 0; i < pts.length - 1; i++) {
      const [ax, az] = pts[i], [bx, bz] = pts[i + 1];
      if (i > 0) out.push([ax * 0.75 + bx * 0.25, az * 0.75 + bz * 0.25]);
      if (i < pts.length - 2) out.push([ax * 0.25 + bx * 0.75, az * 0.25 + bz * 0.75]);
    }
    out.push(pts[pts.length - 1]);
    pts = out;
  }
  return pts;
}

// Cut the end of a path back until it is `gap` metres short of the target point (stop in front of furniture).
function stopShort(pts, target, gap) {
  const d = (p) => Math.hypot(p[0] - target[0], p[1] - target[1]);
  if (gap <= 0 || pts.length < 2 || d(pts[pts.length - 1]) >= gap) return pts;
  while (pts.length > 2 && d(pts[pts.length - 2]) < gap) pts.pop();
  const a = pts[pts.length - 2], b = pts[pts.length - 1];
  // point on a -> b at distance gap from target (bisection; d falls monotonically enough on one segment)
  let lo = 0, hi = 1;
  for (let it = 0; it < 30; it++) {
    const m = (lo + hi) / 2, p = [a[0] + (b[0] - a[0]) * m, a[1] + (b[1] - a[1]) * m];
    if (d(p) > gap) lo = m; else hi = m;
  }
  pts[pts.length - 1] = [a[0] + (b[0] - a[0]) * lo, a[1] + (b[1] - a[1]) * lo];
  return pts;
}

// Route from (x, z) to (x, z). Returns {line, display, length, steps, eta} or null when unreachable.
export function route(g, from, to, { gap = 0, name = 'destination' } = {}) {
  const cells = astar(g, snap(g, ...from), snap(g, ...to));
  if (!cells) return null;
  let line = cells.length > 1 ? pull(g, cells) : [centre(g, cells[0]), centre(g, cells[0])];
  line = stopShort(line, to, gap);
  const length = polyLength(line);
  return { line, display: smooth(line), length, eta: length / WALK_SPEED, steps: steps(line, name), cells: cells.length };
}

// Turn-by-turn from the pulled polyline: a step per leg, starting with the turn onto it (> 30 degrees).
// Each step: {text, at (metres from the start), pos:[x, z], turn}.
const LEAD = { start: 'Walk', left: 'Turn left, walk', right: 'Turn right, walk',
  'slight left': 'Bear left, walk', 'slight right': 'Bear right, walk' };
export function steps(line, name = 'destination') {
  // a doorway is often several short kinks; fold legs under 0.6 m into one turn so it reads as one
  line = line.slice();
  for (let i = 1; i < line.length - 2;) {
    const a = line[i], b = line[i + 1];
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 0.6) line.splice(i, 2, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
    else i++;
  }
  const out = [];
  let at = 0, legAt = 0, legPos = line[0], turn = 'start';
  const flush = () => {
    if (at - legAt >= 0.05 || !out.length) out.push({ text: `${LEAD[turn]} ${fmtDist(at - legAt)}`, at: legAt, pos: legPos, turn });
  };
  for (let i = 1; i < line.length; i++) {
    const ax = line[i][0] - line[i - 1][0], az = line[i][1] - line[i - 1][1];
    at += Math.hypot(ax, az);
    if (i === line.length - 1) break;
    const bx = line[i + 1][0] - line[i][0], bz = line[i + 1][1] - line[i][1];
    const ang = Math.atan2(ax * bz - az * bx, ax * bx + az * bz) * 180 / Math.PI;   // + = right (y up, looking -z)
    if (Math.abs(ang) <= 30) continue;
    flush();
    legAt = at; legPos = line[i];
    turn = (Math.abs(ang) < 60 ? 'slight ' : '') + (ang > 0 ? 'right' : 'left');
  }
  flush();
  out.push({ text: `Arrive at ${name}`, at, pos: line[line.length - 1], turn: 'arrive' });
  return out;
}

export const fmtDist = (m) => (m < 1 ? `${Math.round(m * 100)} cm` : `${m.toFixed(m < 10 ? 1 : 0)} m`);
export const fmtEta = (s) => (s < 60 ? `${Math.max(1, Math.round(s))} s` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`);
