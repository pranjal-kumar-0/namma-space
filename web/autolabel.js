// Labels panel and "Auto-label with AI", loaded by the editor only (/admin/edit).
// Geometry proposes the regions on the server; this module renders the views the model needs (top-down plan with
// numbered outlines, eye-level shots), posts them, then shows the answers as ghost zones and hollow pins to accept
// or reject. Nothing is saved until Accept.
const H = { 'Content-Type': 'application/json', 'X-Trailo': '1' };
const COLORS = ['#2563eb', '#dc2626', '#16a34a', '#d97706', '#7c3aed', '#0891b2', '#db2777', '#65a30d'];

async function call(url, opts = {}) {
  const r = await fetch(url, { ...opts, headers: { ...H, ...(opts.headers || {}) } });
  const body = await r.json().catch(() => null);
  if (!r.ok) throw new Error(typeof body?.detail === 'string' ? body.detail : `Server replied ${r.status}`);
  return body;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export function init(ctx) {
  const { THREE, CSS2DObject, scene, camera, renderer, layers, cutPlane, Z, esc, toast, icon, CATEGORIES, catColor, catIcon } = ctx;
  const panel = ctx.panel ?? document.getElementById('labels');
  const btn = document.getElementById('labelsBtn');
  const scan = ctx.scan();
  let labels = [], sel = -1, proposals = [], status = null, busy = false, hot = null;
  const ghost = new THREE.Group();
  scene.add(ghost);

  const cats = Object.entries(CATEGORIES).filter(([k]) => k !== 'anchor');
  const catOptions = (cur) => cats.map(([k, [l]]) => `<option value="${k}" ${k === cur ? 'selected' : ''}>${esc(l)}</option>`).join('');
  const catOf = (name) => labels.find((l) => l.name.toLowerCase() === name.toLowerCase())?.category;

  // ------------------------------------------------------------ vocabulary
  let saveTimer;
  const saveLabels = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => call(`/api/scans/${encodeURIComponent(scan)}/labels`, { method: 'PUT', body: JSON.stringify({ labels }) })
      .catch((e) => toast(e.message, true)), 400);
  };
  call(`/api/scans/${encodeURIComponent(scan)}/labels`).then((r) => { labels = r.labels; render(); }).catch((e) => toast(e.message, true));

  // ------------------------------------------------------------ panel
  function render() {
    const chips = labels.map((l, i) => `<span class="lchip" role="button" tabindex="0" aria-pressed="${i === sel}" data-i="${i}" style="--c:${catColor(l.category)}">
      ${esc(l.name)}<button class="x" data-rm="${i}" aria-label="Remove ${esc(l.name)}">${icon('xs')}</button></span>`).join('');
    const cur = labels[sel];
    const edit = cur ? `<div class="ledit"><label>Category<select class="input" data-f="category">${catOptions(cur.category)}</select></label>
      <label>Hint for the AI <input class="input" data-f="note" value="${esc(cur.note || '')}" maxlength="120" placeholder="e.g. near the big screen"></label></div>` : '';
    const stat = status ? `<div class="lstat ${status.err ? 'err' : ''}">${status.err ? '' : '<div class="spin"></div>'}<span>${esc(status.text)}</span></div>` : '';
    const props = proposals.length ? `<div class="props-h"><b>${proposals.length} proposed</b>
        <button class="btn ghost sm" data-all>Accept all</button><button class="btn ghost sm" data-discard>Discard</button></div>
      ${proposals.map(propRow).join('')}` : '';
    panel.innerHTML = `<div class="lp-h"><h2>Labels</h2><button class="ib" data-close aria-label="Close">${icon('xs')}</button></div>
      <div class="lp-body">
        <p class="sub">The names this space can use. The AI picks from this list, so add what your venue has.</p>
        <div class="lchips">${chips}</div>${edit}
        <form class="ladd"><input class="input" name="n" maxlength="40" placeholder="Add a label, e.g. Juspay booth" aria-label="New label"><button class="btn">Add</button></form>
        <button class="btn primary lg wide" data-run ${busy ? 'disabled' : ''}>${icon('sparkL')}Auto-label with AI</button>
        ${stat}${props}
      </div>`;
  }
  function propRow(p) {
    const known = labels.some((l) => l.name.toLowerCase() === p.name.toLowerCase());
    const opts = (known ? '' : `<option value="${esc(p.name)}" selected>${esc(p.name)}</option>`)
      + labels.map((l) => `<option value="${esc(l.name)}" ${l.name.toLowerCase() === p.name.toLowerCase() ? 'selected' : ''}>${esc(l.name)}</option>`).join('');
    const pct = Math.round(p.confidence * 100);
    return `<div class="prop${hot === p.pid ? ' hot' : ''}" data-pid="${p.pid}" title="${esc(p.reason || '')}">
      <div class="prop-top"><span class="chip" style="--c:${catColor(p.category)}">${catIcon(p.category)}</span>
        <select class="input" data-name aria-label="Label">${opts}</select></div>
      <div class="prop-meta"><span>${p.kind === 'zone' ? `Zone, ${Z.fmtArea(Z.polyArea(p.polygon))}` : 'Place'}</span>${p.suggested ? '<span class="tag-ai">Suggested, not in your list</span>' : ''}
        <span class="conf"><i style="width:${pct}%"></i></span><span class="num">${pct}%</span></div>
      ${p.reason ? `<p class="prop-why">${esc(p.reason)}</p>` : ''}
      <div class="prop-acts"><button class="btn sm primary" data-ok>Accept</button><button class="btn sm" data-no>Reject</button></div></div>`;
  }

  panel.addEventListener('click', (e) => {
    const t = e.target;
    if (t.closest('[data-close]')) return toggle(false);
    const rm = t.closest('[data-rm]');
    if (rm) { labels.splice(+rm.dataset.rm, 1); sel = -1; saveLabels(); return render(); }
    const chip = t.closest('.lchip');
    if (chip) { sel = sel === +chip.dataset.i ? -1 : +chip.dataset.i; return render(); }
    if (t.closest('[data-run]')) return run();
    if (t.closest('[data-all]')) return acceptAll();
    if (t.closest('[data-discard]')) { proposals = []; paintGhosts(); return render(); }
    const row = t.closest('.prop');
    if (row && t.closest('[data-ok]')) return accept([row.dataset.pid]);
    if (row && t.closest('[data-no]')) { proposals = proposals.filter((p) => p.pid !== row.dataset.pid); paintGhosts(); render(); }
  });
  panel.addEventListener('keydown', (e) => {
    const chip = e.target.closest?.('.lchip');
    if (chip && (e.key === 'Enter' || e.key === ' ') && e.target === chip) { e.preventDefault(); chip.click(); }
  });
  panel.addEventListener('change', (e) => {
    const t = e.target;
    if (t.matches('[data-f]') && labels[sel]) { labels[sel][t.dataset.f] = t.value; saveLabels(); render(); }
    const row = t.closest?.('.prop');
    if (row && t.matches('[data-name]')) {
      const p = proposals.find((x) => x.pid === row.dataset.pid);
      p.name = t.value; p.suggested = false;
      p.category = catOf(t.value) || p.category;
      paintGhosts(); render();
    }
  });
  panel.addEventListener('input', (e) => {
    if (e.target.matches('[data-f=note]') && labels[sel]) { labels[sel].note = e.target.value; saveLabels(); }
  });
  panel.addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target, name = f.n.value.trim();
    if (!name) return;
    if (!labels.some((l) => l.name.toLowerCase() === name.toLowerCase())) { labels.push({ name, category: 'room', note: '' }); sel = labels.length - 1; saveLabels(); }
    render();
  });
  const hover = (e, on) => {
    const row = e.target.closest?.('.prop');
    const pid = on && row ? row.dataset.pid : null;
    if (pid === hot) return;
    hot = pid;
    panel.querySelectorAll('.prop').forEach((r) => r.classList.toggle('hot', r.dataset.pid === hot));
    paintGhosts();
  };
  panel.addEventListener('pointerover', (e) => hover(e, true));
  panel.addEventListener('pointerleave', (e) => hover(e, false));

  function toggle(on = panel.hidden) {
    panel.hidden = !on;
    btn.setAttribute('aria-expanded', String(on));
    btn.classList.toggle('on', on);
    if (on) { ctx.closeMenu(); render(); }
  }
  btn.addEventListener('click', () => toggle());

  // ------------------------------------------------------------ ghosts in the scene
  function paintGhosts() {
    for (const o of [...ghost.children]) {
      ghost.remove(o);
      o.traverse((c) => { c.geometry?.dispose(); c.material?.dispose?.(); c.element?.remove?.(); });
    }
    for (const p of proposals) {
      const color = new THREE.Color(catColor(p.category)), on = p.pid === hot;
      const tag = document.createElement('div');
      tag.className = 'ghost-lab';
      tag.textContent = `${p.name} ${Math.round(p.confidence * 100)}%`;
      if (p.kind === 'zone') {
        const shape = new THREE.Shape(p.polygon.map(([x, z]) => new THREE.Vector2(x, -z)));
        const fill = new THREE.Mesh(new THREE.ShapeGeometry(shape), new THREE.MeshBasicMaterial({
          color, transparent: true, opacity: on ? 0.32 : 0.14, depthTest: false, depthWrite: false, side: THREE.DoubleSide }));
        fill.rotation.x = -Math.PI / 2; fill.position.y = 0.03; fill.renderOrder = 8;
        const line = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(p.polygon.map(([x, z]) => new THREE.Vector3(x, 0.04, z))),
          new THREE.LineDashedMaterial({ color, dashSize: 0.25, gapSize: 0.15, depthTest: false }));
        line.computeLineDistances(); line.renderOrder = 9;
        const lab = new CSS2DObject(tag);
        lab.position.set(p.pos[0], 0.05, p.pos[2]);
        ghost.add(fill, line, lab);
      } else {
        const pin = document.createElement('div');
        pin.className = 'ghost-pin';
        pin.style.setProperty('--c', catColor(p.category));
        pin.append(tag);
        tag.style.marginTop = '-26px'; tag.style.position = 'absolute'; tag.style.left = '11px';
        const o = new CSS2DObject(pin);
        o.position.set(p.pos[0], p.pos[1] + (p.object ? 0.15 : 0.9), p.pos[2]);
        ghost.add(o);
      }
    }
  }

  // ------------------------------------------------------------ accept
  async function accept(pids) {
    const done = [];
    for (const pid of pids) {
      const p = proposals.find((x) => x.pid === pid);
      if (!p) continue;
      const body = p.kind === 'zone'
        ? { name: p.name, category: p.category, kind: 'zone', polygon: p.polygon, pos: p.pos, aliases: [], source: 'ai' }
        : { name: p.name, category: p.category, pos: p.pos, aliases: [], source: 'ai', ...(p.object ? { object: true } : {}) };
      try { await ctx.savePoi(scan, body); done.push(pid); } catch (e) { toast(`${p.name}: ${e.message}`, true); }
    }
    proposals = proposals.filter((p) => !done.includes(p.pid));
    await ctx.reload();
    paintGhosts(); render();
    if (done.length) toast(done.length === 1 ? 'Saved. It is a normal place now and can be edited.' : `Saved ${done.length} places. They can be edited like any other.`);
  }
  const acceptAll = () => accept(proposals.filter((p) => !p.suggested).map((p) => p.pid));

  // ------------------------------------------------------------ rendering views for the model
  function snapshot(cam, w, h, cut, hideLayers) {
    const rt = new THREE.WebGLRenderTarget(w, h, { samples: 4 });
    rt.texture.colorSpace = THREE.SRGBColorSpace;
    const hide = [ghost, layers.pins, layers.zones, layers.nav, layers.cams, ctx.grid, ctx.marker, ctx.youMark, ...hideLayers];
    const was = hide.map((o) => o.visible);
    hide.forEach((o) => (o.visible = false));
    const plane = cutPlane.constant, prev = renderer.getRenderTarget();
    cutPlane.constant = cut;
    try {
      renderer.setRenderTarget(rt);
      renderer.render(scene, cam);
      const buf = new Uint8Array(w * h * 4);
      renderer.readRenderTargetPixels(rt, 0, 0, w, h, buf);
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const g = c.getContext('2d'), img = g.createImageData(w, h);
      for (let y = 0; y < h; y++) img.data.set(buf.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
      g.putImageData(img, 0, 0);
      return c;
    } finally {
      renderer.setRenderTarget(prev);
      cutPlane.constant = plane;
      hide.forEach((o, i) => (o.visible = was[i]));
      rt.dispose();
    }
  }
  const jpeg = (c, q = 0.8) => c.toDataURL('image/jpeg', q);

  function topDown(info) {
    const { origin: [ox, oz], cell, w, h } = info.nav, W = w * cell, D = h * cell;
    const mpp = Math.max(W, D) / 1024, pw = Math.max(64, Math.round(W / mpp)), ph = Math.max(64, Math.round(D / mpp));
    const cam = new THREE.OrthographicCamera(-W / 2, W / 2, D / 2, -D / 2, 0.1, 80);
    cam.up.set(0, 0, -1);
    cam.position.set(ox + W / 2, 30, oz + D / 2);
    cam.lookAt(ox + W / 2, 0, oz + D / 2);
    cam.updateMatrixWorld();
    const c = snapshot(cam, pw, ph, 2.2, [layers.ceiling]);
    const g = c.getContext('2d'), px = ([x, z]) => [(x - ox) / mpp, (z - oz) / mpp];
    info.regions.forEach((r, i) => {
      const col = COLORS[i % COLORS.length];
      g.beginPath();
      r.polygon.forEach((p, k) => (k ? g.lineTo(...px(p)) : g.moveTo(...px(p))));
      g.closePath();
      g.fillStyle = col + '26'; g.fill();
      g.lineWidth = 3; g.strokeStyle = col; g.stroke();
      const [lx, lz] = px(r.label_point);
      g.font = '700 44px Inter, Arial, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.lineWidth = 7; g.strokeStyle = '#fff'; g.strokeText(String(r.id), lx, lz);
      g.fillStyle = col; g.fillText(String(r.id), lx, lz);
    });
    return { c, mapping: { origin: [ox, oz], mpp, width: pw, height: ph } };
  }

  function eyeView(r) {
    const [lx, lz] = r.label_point;
    let [ax, az] = r.axis;
    const reach = (s) => { let d = 0; while (d < 20 && Z.inPoly(r.polygon, lx + s * ax * (d + 0.25), lz + s * az * (d + 0.25))) d += 0.25; return d; };
    if (reach(-1) > reach(1)) { ax = -ax; az = -az; }
    const cam = new THREE.PerspectiveCamera(72, 4 / 3, 0.05, 100);
    cam.position.set(lx, 1.5, lz);
    cam.lookAt(lx + ax * 5, 1.35, lz + az * 5);
    cam.updateMatrixWorld();
    return snapshot(cam, 640, 480, 1e5, [layers.ceiling, layers.floor]);
  }

  async function run() {
    if (busy) return;
    busy = true; proposals = []; paintGhosts();
    const say = async (text) => { status = { text }; render(); await wait(30); };
    try {
      await say('Reading the scan…');
      const info = await call(`/api/admin/scans/${encodeURIComponent(scan)}/regions`);
      if (!info.regions.length) throw new Error('No rooms were found in this scan’s walkable map.');
      document.getElementById('topView')?.click();
      await wait(50);
      const top = topDown(info);
      const images = [{ name: 'top', region: null, data: jpeg(top.c) }];
      for (const r of info.regions.slice(0, Math.max(0, info.max_images - 1))) {
        images.push({ name: `region-${r.id}`, region: r.id, data: jpeg(eyeView(r)) });
        await wait(10);
      }
      window.__lastImages = images;
      await say('Asking the model…');
      const res = await call(`/api/admin/scans/${encodeURIComponent(scan)}/autolabel`, {
        method: 'POST', body: JSON.stringify({ images, mapping: top.mapping, labels }) });
      proposals = res.proposals;
      status = proposals.length ? null : { text: `The model found nothing new to label${res.dropped ? ` (${res.dropped} dropped as unsure or already labelled)` : ''}.` };
      paintGhosts();
    } catch (e) {
      status = { text: e.message, err: true };
    } finally { busy = false; render(); }
  }

  render();
  if (innerWidth >= 1100 || ctx.autorun) toggle(true);
  if (ctx.autorun) setTimeout(run, 400);
  window.__autolabel = { run, get proposals() { return proposals; } };   // handy in the console and for tests
}
