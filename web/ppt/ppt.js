// Trailo pitch deck: stage scaling, navigation, GSAP timelines and the live canvases.
// Debug: ?static=1 jumps every timeline to its final state (used for screenshots).
import * as N from '../nav.js';
import { makeSearch, catIcon, catColor, catLabel } from '../pois.js';
import { icon } from '../icons.js';
import { parseVoice } from '../voice.js';
import { NOTES } from './notes.js';

const Q = new URLSearchParams(location.search);
const STATIC = Q.get('static') === '1' || Q.get('t') !== null;
const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;
const INSTANT = STATIC || REDUCED;
const AT = Q.get('t') === null ? null : parseFloat(Q.get('t'));   // debug: freeze the slide timeline at t seconds
const SCAN = 'default_model';
const BLUE = '#2b50f6', INK = '#0b1220';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const fmtInt = (n) => Math.round(n).toLocaleString('en-US');

// Sizes measured on outputs/default_model (bytes), shown in the file strip.
const BYTES = { glb: 13108448, pts: 5998654, scn: 3663, nav: 121268, poi: 2924 };
const mb = (b) => (b / 1e6).toFixed(1) + ' MB';
const kb = (b) => (b / 1e3 < 10 ? (b / 1e3).toFixed(1) : Math.round(b / 1e3)) + ' KB';

// ------------------------------------------------------------------ stage
const stage = $('#stage');
function fit() {
  const s = Math.min(innerWidth / 1920, innerHeight / 1080);
  stage.style.transform = `translate(${-960 * s}px, ${-540 * s}px) scale(${s})`;
}
addEventListener('resize', fit); fit();

document.querySelectorAll('[data-icon]').forEach((el) => { el.innerHTML = icon(el.dataset.icon); });

// ------------------------------------------------------------------ data
const base = `/results/${SCAN}/`;
const getJson = (n) => fetch(base + n).then((r) => r.json());
const [nav, allPois, scene] = await Promise.all([getJson('nav.json'), getJson('pois.json'), getJson('scene.json')]);
const pois = allPois.filter((p) => p.kind !== 'anchor');   // AR anchors are not search results
const G = N.loadGrid(nav);
const poi = (id) => pois.find((p) => p.id === id);
const at = (p) => [p.pos[0], p.pos[2]];

// ------------------------------------------------------------------ grid canvas
const DPR = 2;
class GridView {
  constructor(cv, maxW, maxH) {
    let i0 = 1e9, i1 = -1, j0 = 1e9, j1 = -1;
    for (let j = 0; j < G.h; j++) for (let i = 0; i < G.w; i++) if (G.clr[j * G.w + i]) { if (i < i0) i0 = i; if (i > i1) i1 = i; if (j < j0) j0 = j; if (j > j1) j1 = j; }
    const m = 4; this.i0 = i0 - m; this.j0 = j0 - m; this.bw = i1 - i0 + 1 + 2 * m; this.bh = j1 - j0 + 1 + 2 * m;
    this.s = Math.min(maxW / this.bw, maxH / this.bh);
    cv.style.width = this.bw * this.s + 'px'; cv.style.height = this.bh * this.s + 'px';
    cv.width = Math.round(this.bw * this.s * DPR); cv.height = Math.round(this.bh * this.s * DPR);
    this.cv = cv; this.ctx = cv.getContext('2d'); this.k = this.s * DPR;
    this.base = this.layer(); this.over = this.layer(); this.last = 0;
    const id = this.base.getContext('2d').createImageData(this.bw, this.bh), d = id.data;
    for (let j = 0; j < this.bh; j++) for (let i = 0; i < this.bw; i++) {
      const c = G.clr[(this.j0 + j) * G.w + this.i0 + i] || 0, o = (j * this.bw + i) * 4;
      if (!c) continue;
      const t = Math.round(Math.min(1, Math.max(0, (c - 25) / 125)) * 6) / 6;
      d[o] = 226 + (43 - 226) * t; d[o + 1] = 232 + (80 - 232) * t; d[o + 2] = 255 + (246 - 255) * t; d[o + 3] = 255;
    }
    this.base.getContext('2d').putImageData(id, 0, 0);
    this.oimg = this.over.getContext('2d').createImageData(this.bw, this.bh);
  }
  layer() { const c = document.createElement('canvas'); c.width = this.bw; c.height = this.bh; return c; }
  px(x, z) { return [((x - G.ox) / G.cell - this.i0) * this.k, ((z - G.oz) / G.cell - this.j0) * this.k]; }
  explore(order, n) {
    const d = this.oimg.data;
    if (n < this.last) { d.fill(0); this.last = 0; }
    for (let q = this.last; q < n; q++) {
      const c = order[q], i = c % G.w - this.i0, j = Math.floor(c / G.w) - this.j0, o = (j * this.bw + i) * 4;
      d[o] = 11; d[o + 1] = 18; d[o + 2] = 32; d[o + 3] = 120;
    }
    this.last = n;
    this.over.getContext('2d').putImageData(this.oimg, 0, 0);
  }
  clear(showBase = 1, showOver = 1) {
    const c = this.ctx; c.clearRect(0, 0, this.cv.width, this.cv.height);
    c.imageSmoothingEnabled = false;
    c.globalAlpha = showBase; c.drawImage(this.base, 0, 0, this.cv.width, this.cv.height);
    if (showOver) { c.globalAlpha = 1; c.drawImage(this.over, 0, 0, this.cv.width, this.cv.height); }
    c.globalAlpha = 1;
  }
  line(pts, frac, { color = INK, w = 4, dash = null, alpha = 1 } = {}) {
    if (frac <= 0) return;
    const c = this.ctx, P = pts.map((p) => this.px(p[0], p[1]));
    let total = 0; for (let i = 1; i < P.length; i++) total += Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]);
    let left = total * Math.min(1, frac);
    c.save(); c.globalAlpha = alpha; c.strokeStyle = color; c.lineWidth = w * DPR; c.lineJoin = 'round'; c.lineCap = 'round';
    if (dash) c.setLineDash(dash.map((v) => v * DPR));
    c.beginPath(); c.moveTo(...P[0]);
    for (let i = 1; i < P.length && left > 0; i++) {
      const seg = Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]);
      if (seg <= left) { c.lineTo(...P[i]); left -= seg; }
      else { const u = left / seg; c.lineTo(P[i - 1][0] + (P[i][0] - P[i - 1][0]) * u, P[i - 1][1] + (P[i][1] - P[i - 1][1]) * u); left = 0; }
    }
    c.stroke(); c.restore();
  }
  dot(x, z, r, fill, stroke = '#fff', sw = 3) {
    const c = this.ctx, [px, py] = this.px(x, z);
    c.save(); c.beginPath(); c.arc(px, py, r * DPR, 0, 7); c.fillStyle = fill; c.fill();
    if (sw) { c.lineWidth = sw * DPR; c.strokeStyle = stroke; c.stroke(); } c.restore();
  }
  pointAt(pts, frac) {
    let total = 0; for (let i = 1; i < pts.length; i++) total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    let left = total * Math.min(1, Math.max(0, frac));
    for (let i = 1; i < pts.length; i++) {
      const seg = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      if (seg >= left) { const u = seg ? left / seg : 0; return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * u, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * u]; }
      left -= seg;
    }
    return pts[pts.length - 1];
  }
}

// A* that also records the order cells are closed in (same cost model as web/nav.js).
function astarTrace(from, to) {
  const s = N.snap(G, ...from), g = N.snap(G, ...to), NN = G.w * G.h;
  const cost = new Float32Array(NN).fill(Infinity), prev = new Int32Array(NN).fill(-1), closed = new Uint8Array(NN);
  const gi = g % G.w, gj = (g - gi) / G.w, order = [];
  const hf = (k) => { const dx = Math.abs(k % G.w - gi), dz = Math.abs(Math.floor(k / G.w) - gj); return G.cell * (Math.max(dx, dz) + (Math.SQRT2 - 1) * Math.min(dx, dz)); };
  const heap = [[hf(s), s]]; cost[s] = 0;
  const push = (e) => { heap.push(e); let i = heap.length - 1; while (i) { const u = (i - 1) >> 1; if (heap[u][0] <= e[0]) break; heap[i] = heap[u]; i = u; } heap[i] = e; };
  const pop = () => { const top = heap[0], e = heap.pop(); if (heap.length) { let i = 0; for (;;) { let c = 2 * i + 1; if (c >= heap.length) break; if (c + 1 < heap.length && heap[c + 1][0] < heap[c][0]) c++; if (heap[c][0] >= e[0]) break; heap[i] = heap[c]; i = c; } heap[i] = e; } return top; };
  const D = [[1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1], [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2]];
  while (heap.length) {
    const k = pop()[1];
    if (closed[k]) continue; closed[k] = 1; order.push(k);
    if (k === g) break;
    const i = k % G.w, j = (k - i) / G.w;
    for (const [di, dj, len] of D) {
      const ni = i + di, nj = j + dj; if (ni < 0 || nj < 0 || ni >= G.w || nj >= G.h) continue;
      const n = nj * G.w + ni;
      if (!G.clr[n] || (di && dj && (!G.clr[j * G.w + ni] || !G.clr[nj * G.w + i]))) continue;
      const c = cost[k] + len * G.cell * (1 + 30 / G.clr[n]);
      if (c < cost[n]) { cost[n] = c; prev[n] = k; push([c + hf(n), n]); }
    }
  }
  return Int32Array.from(order);
}

// ------------------------------------------------------------------ small helpers
const typeIcon = { start: 'straight', left: 'left', right: 'right', 'slight left': 'slightLeft', 'slight right': 'slightRight', arrive: 'arrive' };
function countTo(el, to, fmt) { const o = { v: 0 }; return gsap.to(o, { v: to, duration: 1.2, ease: 'power2.out', onUpdate: () => { el.textContent = fmt(o.v); } }); }
const qs = (el, s) => $$(s, el);

// ------------------------------------------------------------------ slide timelines
const slides = $$('.slide');
const tls = [], hooks = {};

function baseTl(el) {
  const tl = gsap.timeline({ paused: true, defaults: { ease: 'power3.out' } });
  tl.fromTo(qs(el, '.eyebrow'), { y: 14, autoAlpha: 0 }, { y: 0, autoAlpha: 1, duration: 0.6 }, 0);
  tl.fromTo(qs(el, '.h .ln > span'), { yPercent: 112 }, { yPercent: 0, duration: 1, stagger: 0.1, ease: 'expo.out' }, 0.06);
  tl.fromTo(qs(el, '[data-s]'), { y: 26, autoAlpha: 0 }, { y: 0, autoAlpha: 1, duration: 0.8, stagger: 0.07 }, 0.4);
  return tl;
}

// 1 title: hero map with the route drawing in
{
  const el = slides[0], tl = baseTl(el), cv = $('#heroCv');
  const v = new GridView(cv, 432, 770);
  const r = N.route(G, at(poi('main-door')), at(poi('windows')), { name: 'Windows' });
  const o = { q: 0 };
  const draw = () => {
    v.clear(1, 0);
    v.line(r.display, o.q, { color: INK, w: 5 });
    v.dot(...at(poi('main-door')), 7, '#fff', INK, 3);
    if (o.q > 0.02) { const p = v.pointAt(r.display, o.q); v.dot(p[0], p[1], 9, BLUE, '#fff', 3.5); }
    if (o.q >= 0.999) v.dot(...r.display[r.display.length - 1], 9, INK, '#fff', 3.5);
  };
  draw();
  tl.to(o, { q: 1, duration: 2.8, ease: 'power2.inOut', onUpdate: draw }, 0.9);
  tls[0] = tl;
}

// 2 problem
tls[1] = baseTl(slides[1]);

// 3 SOP: walls draw, the walk loops once, anchors and corners appear
{
  const el = slides[2], tl = baseTl(el);
  const walls = $$('#planSvg g:first-of-type path');
  walls.forEach((p) => { const L = p.getTotalLength(); gsap.set(p, { strokeDasharray: L, strokeDashoffset: L }); });
  tl.to(walls, { strokeDashoffset: 0, duration: 1.1, stagger: 0.12, ease: 'power2.inOut' }, 0.5);
  tl.fromTo('#doors', { opacity: 0 }, { opacity: 1, duration: 0.6 }, 1.4);
  const wp = $('#walk2'), L = wp.getTotalLength();
  wp.removeAttribute('pathLength'); gsap.set(wp, { strokeDasharray: L, strokeDashoffset: L });
  const you = $('#you'), o = { p: 0 };
  const place = () => { const pt = wp.getPointAtLength(o.p * L); you.setAttribute('cx', pt.x); you.setAttribute('cy', pt.y); };
  place();
  tl.to(wp, { strokeDashoffset: 0, duration: 4, ease: 'none' }, 1.5);
  tl.to(o, { p: 1, duration: 4, ease: 'none', onUpdate: place }, 1.5);
  tl.fromTo('#corners circle', { scale: 0, transformOrigin: '50% 50%' }, { scale: 1, duration: 0.4, stagger: 0.9, ease: 'back.out(2)' }, 1.5);
  tl.fromTo('#anchorsQ', { opacity: 0, y: 8 }, { opacity: 1, y: 0, duration: 0.6 }, 2.2);
  tl.fromTo('#loopRing', { opacity: 0, scale: 0.4, transformOrigin: '104px 104px' }, { opacity: 1, scale: 1, duration: 0.7, ease: 'power2.out' }, 5.2);
  tl.to('#loopRing', { opacity: 0, duration: 0.8 }, 6.1);
  tls[2] = tl;
}

// 4 pipeline: rules fill in, circles darken, file strip follows
{
  const el = slides[3], tl = baseTl(el);
  $('#impT').textContent = '2.4 s for the demo scan.';
  $('#fGlb').textContent = mb(BYTES.glb); $('#fPts').textContent = mb(BYTES.pts); $('#fScn').textContent = kb(BYTES.scn);
  $('#fNav').textContent = kb(BYTES.nav); $('#fPoi').textContent = kb(BYTES.poi);
  const steps = qs(el, '.step');
  steps.forEach((s, i) => {
    tl.fromTo(s, { y: 26, autoAlpha: 0 }, { y: 0, autoAlpha: 1, duration: 0.7 }, 0.5 + i * 0.28);
    tl.fromTo($('.rule-l i', s), { scaleX: 0 }, { scaleX: 1, duration: 0.9, ease: 'power2.inOut' }, 0.6 + i * 0.28);
    tl.fromTo($('.n', s), { backgroundColor: '#dde2ed', color: '#8a93a6' }, { backgroundColor: INK, color: '#fff', duration: 0.5, ease: 'none' }, 0.9 + i * 0.28);
  });
  tl.fromTo(qs(el, '.file'), { autoAlpha: 0, y: 12 }, { autoAlpha: 1, y: 0, duration: 0.5, stagger: 0.12 }, 2.2);
  tl.fromTo(qs(el, '.cap'), { autoAlpha: 0 }, { autoAlpha: 1, duration: 0.6 }, 3);
  tls[3] = tl;
}

// 5 reconstruction: count-ups; the 3D view runs on its own loop (see initModel)
{
  const el = slides[4], tl = baseTl(el);
  const st = scene.stats || {};
  const fm = (n) => fmtInt(n);
  tl.add(countTo($('#stPts'), st.points || 0, fm), 0.7);
  tl.add(countTo($('#stVtx'), st.vertices || 0, fm), 0.8);
  tl.add(countTo($('#stWall'), scene.walls.length, fm), 0.9);
  tls[4] = tl;
}

// 6 walkable grid: base, then A* explores, then the path draws in
let traceMs = 0;
{
  const el = slides[5], tl = baseTl(el), cv = $('#gridCv');
  const v = new GridView(cv, 600, 750);
  const from = at(poi('dustbin')), to = at(poi('windows'));
  const order = astarTrace(from, to);
  const rt = N.route(G, from, to, { name: 'Windows' });
  const t0 = performance.now(); for (let i = 0; i < 20; i++) N.astar(G, N.snap(G, ...from), N.snap(G, ...to)); traceMs = (performance.now() - t0) / 20;
  const o = { p: 0, q: 0, a: 0 };
  const draw = () => {
    v.explore(order, Math.floor(o.p * order.length));
    v.clear(o.a, 1);
    v.line(rt.display, o.q, { color: INK, w: 5 });
    v.dot(...rt.display[0], 7, '#fff', INK, 3);
    v.dot(...rt.display[rt.display.length - 1], 9, o.q > 0.98 ? BLUE : INK, '#fff', 3.5);
    $('#gExp').textContent = fmtInt(o.p * order.length);
    $('#gLen').textContent = o.q > 0 ? (rt.length * Math.min(1, o.q * 1.0)).toFixed(1) + ' m' : '0 m';
    $('#gMs').textContent = o.q > 0 ? traceMs.toFixed(1) + ' ms' : '0 ms';
  };
  draw();
  const sw = $('#legSw'); [25, 45, 65, 85, 105].forEach((c) => { const t = (c - 25) / 95, s = document.createElement('i'); s.style.cssText = `width:44px;height:14px;border-radius:4px;background:rgb(${226 + (43 - 226) * t | 0},${232 + (80 - 232) * t | 0},${255 + (246 - 255) * t | 0})`; sw.append(s); });
  tl.to(o, { a: 1, duration: 0.9, ease: 'power1.out', onUpdate: draw }, 0.4);
  tl.to(o, { p: 1, duration: 3, ease: 'power2.inOut', onUpdate: draw }, 1.2);
  tl.to(o, { q: 1, duration: 1.4, ease: 'power2.inOut', onUpdate: draw }, 4.2);
  tls[5] = tl;
}

// 7 search: the real search code, typed one character at a time
{
  const el = slides[6], tl = baseTl(el);
  const search = makeSearch(pois);
  const start = N.snap(G, 0.3, 3.5), field = N.distanceField(G, start);
  const distOf = (p) => field[N.snap(G, p.pos[0], p.pos[2])];
  const TEXT = 'nearest dooor';
  const results = Array.from({ length: TEXT.length + 1 }, (_, n) => (n >= 8 ? search(TEXT.slice(0, n), distOf).slice(0, 3) : []));
  const typed = $('#typed'), box = $('#results');
  let shown = -1;
  const render = (n) => {
    if (n === shown) return; shown = n;
    typed.textContent = TEXT.slice(0, n);
    const rs = results[n];
    box.innerHTML = rs.length ? rs.map((r, i) => `<div class="row${i ? '' : ' first'}"><div class="dot" style="--c:${catColor(r.poi.category)}">${catIcon(r.poi.category)}</div><div><div class="nm">${r.poi.name}</div><div class="ct">${catLabel(r.poi.category)}${r.poi.kind === 'zone' ? ' · zone' : ''}</div></div><div class="ds">${N.fmtDist(r.dist)}<small>walk</small></div></div>`).join('')
      : `<div class="empty">${n < 8 ? 'Search places, rooms and objects' : ''}</div>`;
  };
  render(0);
  const SAID = 'take me to the dustbin', pv = parseVoice(SAID), vr = search(pv.query, distOf)[0];
  const said = $('#said'), parsed = $('#parsed'); let vShown = -1;
  const renderVoice = (n) => {
    if (n === vShown) return; vShown = n;
    const words = SAID.split(' ');
    said.textContent = n >= 1 ? words.slice(0, n).join(' ') : 'Tap and say where to go';
    said.style.color = n >= 1 ? '' : '#8a93a6';
    parsed.innerHTML = n >= words.length ? `<div class="cap" style="margin-bottom:12px">Heard as the query "${pv.query}"</div><div class="res" style="margin:0"><div class="row first"><div class="dot" style="--c:${catColor(vr.poi.category)}">${catIcon(vr.poi.category)}</div><div><div class="nm">${vr.poi.name}</div><div class="ct">${catLabel(vr.poi.category)}</div></div><div class="ds">${N.fmtDist(vr.dist)}<small>walk</small></div></div></div>` : '';
  };
  renderVoice(0);
  const o = { c: 0 }, vo = { w: 0 };
  tl.to(o, { c: TEXT.length, duration: TEXT.length * 0.13, ease: 'none', onUpdate: () => render(Math.floor(o.c + 1e-6)) }, 1.2);
  tl.to(vo, { w: SAID.split(' ').length, duration: 1.6, ease: 'none', onUpdate: () => renderVoice(Math.floor(vo.w + 1e-6)) }, 4.6);
  tls[6] = tl;
}

// 8 navigation: walk, step off the path, reroute, arrive
{
  const el = slides[7], tl = baseTl(el), cv = $('#navCv');
  const v = new GridView(cv, 600, 750);
  const A = at(poi('side-door')), B = at(poi('dustbin'));
  const r1 = N.route(G, A, B, { gap: 0.5, name: 'Dustbin' });
  // step off the path about halfway: a point 1.2 m to the side that is still walkable
  const mid = v.pointAt(r1.display, 0.5), mid2 = v.pointAt(r1.display, 0.52);
  const tx = mid2[0] - mid[0], tz = mid2[1] - mid[1], tl2 = Math.hypot(tx, tz) || 1;
  let off = null;
  for (const sgn of [1, -1]) for (const d of [1.2, 1, 0.8, 0.6]) {
    const x = mid[0] - (tz / tl2) * d * sgn, z = mid[1] + (tx / tl2) * d * sgn;
    if (N.clearanceAt(G, x, z) > 30) { off = [x, z]; break; }
  }
  off = off || mid;
  const r2 = N.route(G, off, B, { gap: 0.5, name: 'Dustbin' });
  const o = { t: 0 };
  let curSteps = null;
  const list = (r, i) => {
    const key = r === curSteps ? i : -1;
    const rows = r.steps.slice(Math.max(0, Math.min(i, r.steps.length - 4)), Math.max(0, Math.min(i, r.steps.length - 4)) + 4);
    const first = r.steps.indexOf(rows[0]);
    $('#shSteps').innerHTML = rows.map((s, k) => `<li class="${first + k === i ? 'cur' : ''}"><span class="si">${icon(typeIcon[s.turn] || 'straight')}</span>${s.text}<span class="at">${s.at < 0.05 ? 'start' : N.fmtDist(s.at)}</span></li>`).join('');
  };
  let lastKey = '';
  const draw = () => {
    const t = o.t;
    let route = r1, f, phase;
    if (t < 0.5) { phase = 1; f = (t / 0.5) * 0.5; }
    else if (t < 0.62) { phase = 2; f = 0.5; }
    else if (t < 0.72) { phase = 3; f = 0; route = r2; }
    else { phase = 4; f = (t - 0.72) / 0.28; route = r2; }
    v.clear(1, 0);
    if (phase === 1 || phase === 2) v.line(r1.display, 1, { color: INK, w: 5 });
    if (phase >= 3) { v.line(r1.display, 1, { color: '#9aa3b5', w: 3, dash: [2, 7], alpha: 0.6 }); v.line(r2.display, phase === 3 ? (t - 0.62) / 0.1 : 1, { color: BLUE, w: 5 }); }
    v.dot(...r1.display[0], 6, '#fff', INK, 3); v.dot(...r1.display[r1.display.length - 1], 9, INK, '#fff', 3.5);
    let p;
    if (phase === 1) p = v.pointAt(r1.display, f);
    else if (phase === 2) { const u = (t - 0.5) / 0.12, e = u * u * (3 - 2 * u); const m0 = v.pointAt(r1.display, 0.5); p = [m0[0] + (off[0] - m0[0]) * e, m0[1] + (off[1] - m0[1]) * e]; }
    else if (phase === 3) p = off;
    else p = v.pointAt(r2.display, f);
    v.dot(p[0], p[1], 10, phase === 2 ? '#e11d48' : BLUE, '#fff', 3.5);
    // sheet
    const total = route.length, done = phase === 4 ? route.length * f : 0;
    const remain = phase === 1 ? r1.length * (1 - f) : phase === 2 ? r1.length * 0.5 : phase === 3 ? r2.length : r2.length * (1 - f);
    let idx = 0; const dd = phase === 1 ? r1.length * f : done;
    route.steps.forEach((s, i) => { if (dd >= s.at - 0.01) idx = i; });
    if (phase === 4 && f > 0.995) idx = route.steps.length - 1;
    const key = (route === r1 ? 'a' : 'b') + idx; if (key !== lastKey) { lastKey = key; list(route, idx); }
    $('#shEta').textContent = phase === 4 && f > 0.995 ? 'Arrived' : N.fmtEta(remain / 1.2);
    $('#shDist').textContent = phase === 4 && f > 0.995 ? '' : N.fmtDist(remain) + ' left';
    $('#shVia').textContent = phase >= 3 ? 'Rerouted' : 'Route';
    const toast = $('#toast');
    toast.textContent = phase === 4 && f > 0.995 ? 'You have arrived at Dustbin' : phase === 2 || (phase === 3 && t < 0.66) ? 'Off route. Rerouting' : 'Rerouted';
    const showToast = phase === 2 || phase === 3 || (phase === 4 && (f < 0.12 || f > 0.995));
    toast.style.opacity = showToast ? 1 : 0;
  };
  draw();
  tl.to(o, { t: 1, duration: 9, ease: 'none', onUpdate: draw }, 1.6);
  tls[7] = tl;
}

// 9 AR: the calibration diagram, then the HUD mock
{
  const el = slides[8], tl = baseTl(el);
  const route = $('#arRoute'), L = route.getTotalLength(), dots = [];
  const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  for (let d = 0; d <= L - 6; d += 22) { const pt = route.getPointAtLength(d), c = document.createElementNS('http://www.w3.org/2000/svg', 'circle'); c.setAttribute('cx', pt.x); c.setAttribute('cy', pt.y); c.setAttribute('r', 4.5); c.setAttribute('fill', BLUE); g.append(c); dots.push(c); }
  route.replaceWith(g);
  // chevrons on the phone floor, bending left
  const chev = $('#chev'), NS = 'http://www.w3.org/2000/svg';
  const C = [];
  for (let i = 0; i < 6; i++) {
    const u = i / 5, y = 332 - i * 50 - u * 8, sc = 1 - u * 0.62, x = 148 - Math.pow(u, 1.6) * 66, w = 74 * sc, h = 34 * sc;
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', `M${x - w} ${y} L${x} ${y - h} L${x + w} ${y} L${x + w} ${y + h * 0.42} L${x} ${y - h * 0.58} L${x - w} ${y + h * 0.42} Z`);
    p.setAttribute('opacity', 0.35 + 0.65 * (1 - u)); chev.append(p); C.push(p);
  }
  tl.fromTo('#arWall', { opacity: 0 }, { opacity: 1, duration: 0.6 }, 0.6);
  tl.fromTo('#arMarker', { scale: 0, transformOrigin: '460px 72px' }, { scale: 1, duration: 0.6, ease: 'back.out(2)' }, 0.9);
  tl.fromTo('#arFace, #arFaceT', { opacity: 0 }, { opacity: 1, duration: 0.5, stagger: 0.1 }, 1.5);
  tl.fromTo('#arOff', { opacity: 0 }, { opacity: 1, duration: 0.5 }, 1.9);
  tl.fromTo('#arPhone', { opacity: 0, y: 14 }, { opacity: 1, y: 0, duration: 0.6 }, 2.2);
  tl.fromTo('#arXr', { opacity: 0 }, { opacity: 1, duration: 0.4 }, 2.8);
  tl.fromTo('#arXrT', { opacity: 0 }, { opacity: 1, duration: 0.4 }, 2.8);
  tl.fromTo('#arXrRot', { rotation: -32, svgOrigin: '0 0' }, { rotation: 0, duration: 1.3, ease: 'power3.inOut' }, 3.3);
  tl.fromTo('#arEq', { opacity: 0, y: 12 }, { opacity: 1, y: 0, duration: 0.6 }, 3.6);
  tl.fromTo(dots, { opacity: 0, scale: 0.2, transformOrigin: 'center' }, { opacity: 1, scale: 1, duration: 0.35, stagger: 0.07 }, 4.5);
  tl.fromTo('#arDest, #arDestT', { opacity: 0 }, { opacity: 1, duration: 0.5 }, 5.2);
  tl.fromTo(C.slice().reverse(), { opacity: 0, y: 24 }, { opacity: (i, t) => t.getAttribute('opacity'), y: 0, duration: 0.5, stagger: 0.12 }, 1.4);
  tl.fromTo(qs(el, '.hud'), { y: -20, autoAlpha: 0 }, { y: 0, autoAlpha: 1, duration: 0.7 }, 1.2);
  tl.fromTo(qs(el, '.rem'), { y: 20, autoAlpha: 0 }, { y: 0, autoAlpha: 1, duration: 0.7 }, 1.4);
  tls[8] = tl;
}

// 10 live demo
{
  const el = slides[9], tl = baseTl(el);
  tls[9] = tl;
  import('https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/+esm').then((m) => {
    const qr = m.default(0, 'M'); qr.addData('https://room3d.kathrinaelangbam.xyz/#default_model', 'Byte'); qr.make();
    const n = qr.getModuleCount(); let d = '';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
    $('#qrBox').innerHTML = `<svg viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges" role="img" aria-label="QR code for the live app"><path d="${d}" fill="${INK}"/></svg>`;
  }).catch(() => { $('#qrBox').textContent = 'QR unavailable offline'; });
}

// 11 numbers
tls[10] = baseTl(slides[10]);
// 12 thanks
tls[11] = baseTl(slides[11]);

// ------------------------------------------------------------------ 3D reconstruction (slide 5)
let model = { active: false, ready: null };
async function initModel() {
  const THREE = await import('three');
  const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
  const { MeshoptDecoder } = await import('three/addons/libs/meshopt_decoder.module.js');
  const cv = $('#cv3'), card = $('.stage3d');
  const renderer = new THREE.WebGLRenderer({ canvas: cv, antialias: true });
  renderer.setPixelRatio(1.5);
  renderer.setClearColor(0xeef1f7, 1);
  renderer.localClippingEnabled = true;
  const scn = new THREE.Scene(), cam = new THREE.PerspectiveCamera(38, 1, 0.1, 200);
  const cut = new THREE.Plane(new THREE.Vector3(0, -1, 0), 2.45);
  const sizeIt = () => { if (!card.clientWidth) return; const w = card.clientWidth - 32, h = card.clientHeight - 32; renderer.setSize(w, h, false); cam.aspect = w / h; cam.updateProjectionMatrix(); };
  sizeIt();
  const fb = async (name) => { const r = await fetch(base + name); if (!r.ok) throw new Error(name + ' ' + r.status); return r.arrayBuffer(); };
  let buf, which = 'lite';
  try { buf = await fb('model.lite.glb'); } catch { which = 'full'; buf = await fb('model.glb'); }
  const loader = new GLTFLoader(); loader.setMeshoptDecoder(MeshoptDecoder);
  const gltf = await new Promise((res, rej) => loader.parse(buf, '', res, rej));
  gltf.scene.traverse((o) => {
    if (!o.isMesh) return;
    const m = o.material, nm = new THREE.MeshBasicMaterial({ map: m.map || null, color: m.map ? 0xffffff : m.color, vertexColors: !!o.geometry.attributes.color, side: THREE.DoubleSide, clippingPlanes: [cut] });
    o.material = nm;
  });
  scn.add(gltf.scene);
  const fe = scene.floor_extent;   // centre on the floor, not the mesh box: stray scan fragments would shift it
  const target = new THREE.Vector3((fe.min[0] + fe.max[0]) / 2, 0.9, (fe.min[1] + fe.max[1]) / 2), R = 32;
  const st = { az: 0.6, el: 0.92, drag: false };
  const place = () => { cam.position.set(target.x + R * Math.cos(st.el) * Math.sin(st.az), target.y + R * Math.sin(st.el), target.z + R * Math.cos(st.el) * Math.cos(st.az)); cam.lookAt(target); renderer.render(scn, cam); };
  cv.addEventListener('pointerdown', (e) => { st.drag = true; st.x = e.clientX; st.y = e.clientY; cv.setPointerCapture(e.pointerId); cv.style.cursor = 'grabbing'; });
  cv.addEventListener('pointermove', (e) => { if (!st.drag) return; st.az -= (e.clientX - st.x) * 0.006; st.el = Math.min(1.35, Math.max(0.25, st.el + (e.clientY - st.y) * 0.005)); st.x = e.clientX; st.y = e.clientY; if (!model.active) place(); });
  cv.addEventListener('pointerup', () => { st.drag = false; cv.style.cursor = 'grab'; });
  cv.addEventListener('click', (e) => e.stopPropagation());
  let last = performance.now();
  const loop = (now) => { if (!model.active) return; requestAnimationFrame(loop); const dt = Math.min(0.05, (now - last) / 1000); last = now; if (!st.drag && !REDUCED && !STATIC) st.az += dt * 0.13; sizeIt(); place(); };
  model.start = () => { if (model.active) return; model.active = true; last = performance.now(); requestAnimationFrame(loop); };
  model.stop = () => { model.active = false; };
  model.render = () => { sizeIt(); place(); };
  const sz = buf.byteLength;
  $('#cap3').textContent = `default_model · ${which === 'lite' ? 'lite' : 'full'} mesh ${mb(sz)} · drag to orbit`;
  if (which === 'lite') {
    $('#liteV').innerHTML = `${(sz / 1e6).toFixed(1)}<small>MB</small>`;
    $('#liteD').textContent = `${Math.round((1 - sz / BYTES.glb) * 100)}% smaller than the full mesh`;
  }
  $('#ld3').classList.add('gone');
  model.which = which; model.size = sz;
}
model.ready = initModel().catch((e) => { console.error('model', e); $('#ld3 .cap').textContent = 'Model unavailable'; });

// ------------------------------------------------------------------ navigation
let cur = -1, busy = null;
const bar = $('#bar i'), count = $('#count'), notes = $('#notes');
const pad2 = (n) => String(n + 1).padStart(2, '0');

function renderNotes(n) {
  const d = NOTES[n] || { say: [], qa: [] };
  notes.innerHTML = `<h4>${pad2(n)} · ${slides[n].dataset.title} · say</h4><ul>${d.say.map((s) => `<li>${s}</li>`).join('')}</ul>`
    + (d.qa.length ? `<h4>Judge questions</h4><ul>${d.qa.map(([q, a]) => `<li><b>${q}</b> ${a}</li>`).join('')}</ul>` : '');
}

function enter(n) {
  if (n === 4) { model.ready.then(() => { if (cur !== 4) return; if (INSTANT) model.render?.(); else model.start?.(); }); }
}
function leave(n) { if (n === 4) model.stop?.(); }

function go(n, opts = {}) {
  n = Math.max(0, Math.min(slides.length - 1, n));
  if (n === cur) return;
  const prev = cur, dir = n > prev ? 1 : -1;
  cur = n;
  history.replaceState(null, '', `${location.search}#${n + 1}`);
  count.innerHTML = `<b>${pad2(n)}</b> / ${String(slides.length).padStart(2, '0')}`;
  gsap.to(bar, { width: ((n + 1) / slides.length) * 100 + '%', duration: INSTANT ? 0 : 0.6, ease: 'power3.out' });
  renderNotes(n);
  if (busy) busy.progress(1);
  const inEl = slides[n], outEl = prev >= 0 ? slides[prev] : null;
  if (INSTANT || opts.instant || !outEl) {
    slides.forEach((s, i) => { s.classList.toggle('on', i === n); if (i !== n) tls[i].pause(0); });
    gsap.set(inEl, { clearProps: 'all' });
    if (AT !== null) tls[n].pause(AT); else if (INSTANT) tls[n].progress(1); else tls[n].play(0);
    if (prev >= 0) leave(prev); enter(n);
    return;
  }
  leave(prev);
  busy = gsap.to(outEl, { x: -dir * 80, autoAlpha: 0, duration: 0.5, ease: 'power2.in', onComplete: () => { outEl.classList.remove('on'); gsap.set(outEl, { clearProps: 'all' }); tls[prev].pause(0); busy = null; } });
  inEl.classList.add('on');
  tls[n].pause(0);
  gsap.fromTo(inEl, { x: dir * 70, autoAlpha: 0 }, { x: 0, autoAlpha: 1, duration: 0.75, ease: 'power3.out', delay: 0.3, clearProps: 'transform' });
  gsap.delayedCall(0.38, () => { if (cur === n) tls[n].play(0); });
  enter(n);
}

const next = () => go(cur + 1), back = () => go(cur - 1);
addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key;
  if (['ArrowRight', 'ArrowDown', ' ', 'PageDown', 'Enter'].includes(k)) { e.preventDefault(); next(); }
  else if (['ArrowLeft', 'ArrowUp', 'PageUp', 'Backspace'].includes(k)) { e.preventDefault(); back(); }
  else if (k === 'Home') go(0); else if (k === 'End') go(slides.length - 1);
  else if (k === 'f' || k === 'F') { document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.(); }
  else if (k === 'n' || k === 'N') notes.classList.toggle('open');
});
$('#viewport').addEventListener('click', (e) => { if (e.target.closest('#notes')) return; (e.clientX < innerWidth * 0.2 ? back : next)(); });
addEventListener('hashchange', () => { const n = parseInt(location.hash.slice(1), 10); if (n) go(n - 1, { instant: true }); });
if (Q.get('notes') === '1') notes.classList.add('open');

const start = parseInt(location.hash.slice(1), 10);
await document.fonts.ready;
go(start ? start - 1 : 0, { instant: true });
if (STATIC) await model.ready.then(() => { if (cur === 4) model.render?.(); });
window.__go = go;
window.__ready = true;
if (!STATIC) { const h = $('#hint'); setTimeout(() => h.classList.add('show'), 600); setTimeout(() => h.classList.remove('show'), 5000); }
