// Admin "Connect to another scan": join two neighbouring scans through a door so visitors can walk and get
// directions from one into the other. The door and the alignment come from where both scans sit on the map
// (roomkit/links.py), so the only preparation is placing both, next to each other, with Place on map. A plan of
// the two shows where the door was found; clicking moves it (a corridor beside a room touches it all along).
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// opts: {job, jobs, api, json, toast}
export async function connectScan({ job, jobs, api, json, toast }) {
  const dlg = document.createElement('dialog');
  dlg.className = 'linkdlg';
  document.body.append(dlg);
  dlg.addEventListener('close', () => dlg.remove());
  const others = jobs.filter((j) => j.id !== job.id && j.status === 'done');
  async function render() {
    const links = await api(`/api/links?scan=${encodeURIComponent(job.id)}`).catch(() => []);
    const linked = new Set(links.map((l) => l.other.id));
    const free = others.filter((j) => !linked.has(j.id));
    dlg.innerHTML = `<h3>Connect ${esc(job.name)}</h3>
      <p>Join it to a neighbouring scan through a door: visitors then walk and get directions from one into the other.
        Place both on the map first, touching where the door is.</p>
      ${links.length ? `<ul class="links">${links.map((l) => `<li><span>Door to <b>${esc(l.other.name)}</b> <small>${l.door.width.toFixed(1)} m wide</small></span>
        <button class="btn sm danger" type="button" data-del="${esc(l.id)}">Disconnect</button></li>`).join('')}</ul>` : ''}
      ${free.length ? `<label class="field">Connect to <select class="input" id="lkOther">${free.map((j) => `<option value="${esc(j.id)}" ${j.geo ? '' : 'disabled'}>${esc(j.name)}${j.geo ? '' : ' (not on the map yet)'}</option>`).join('')}</select></label>` : ''}
      ${free.length && job.geo ? '<canvas class="lkplan" id="lkPlan" width="820" height="520" aria-label="Plan of the two scans; click the door between them"></canvas><p class="md-hint" id="lkHint">Finding the door…</p>' : ''}
      ${job.geo ? '' : '<p class="err">Place this scan on the map first.</p>'}
      <p class="err" id="lkErr" role="alert"></p>
      <div class="row"><button type="button" class="btn" id="lkClose">Close</button>
        ${free.length ? `<button type="button" class="btn primary" id="lkGo" ${job.geo ? '' : 'disabled'}>Connect</button>` : ''}</div>`;
    dlg.querySelector('#lkClose').onclick = () => dlg.close();
    dlg.querySelectorAll('[data-del]').forEach((b) => { b.onclick = async () => {
      try { await api(`/api/admin/links/${encodeURIComponent(b.dataset.del)}`, { method: 'DELETE' }); toast('Disconnected'); render(); } catch (e) { dlg.querySelector('#lkErr').textContent = e.message; }
    }; });
    const go = dlg.querySelector('#lkGo'), sel = dlg.querySelector('#lkOther'), cv = dlg.querySelector('#lkPlan');
    let near = null, plan = null;
    // the plan: this scan in grey, the other placed by the map positions in blue, the door in green
    async function preview() {
      if (!cv || !sel?.value) return;
      const hint = dlg.querySelector('#lkHint'), err = dlg.querySelector('#lkErr');
      err.textContent = '';
      try {
        const [l, fa, fb] = await Promise.all([
          api('/api/admin/links', json('POST', { a: job.id, b: sel.value, near, dry_run: true })),
          plan?.b === sel.value ? plan.fa : api(`/api/admin/scans/${encodeURIComponent(job.id)}/footprint`).then((r) => r.footprint),
          plan?.b === sel.value ? plan.fbRaw : api(`/api/admin/scans/${encodeURIComponent(sel.value)}/footprint`).then((r) => r.footprint)]);
        const a = l.T.yaw_deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
        const fbT = fb.map(([x, z]) => [x * c - z * s + l.T.x, x * s + z * c + l.T.z]);
        plan = { b: sel.value, fa, fbRaw: fb, fb: fbT, door: l.door };
        draw();
        hint.textContent = `Door found${near ? ' near your click' : ''}: ${l.door.width.toFixed(1)} m wide, floors ${Math.abs(l.T.y) < 0.05 ? 'level' : `${(l.T.y * 100).toFixed(0)} cm apart`}. Click the plan where the door really is to move it.`;
      } catch (e) { hint.textContent = ''; err.textContent = e.message; }
    }
    // drawn north-up like the map: scan (x, z) -> (east, north) with this scan's heading (roomkit/geo.py)
    const h = (job.geo?.heading_deg || 0) * Math.PI / 180, hc = Math.cos(h), hs = Math.sin(h);
    const toEN = ([px, pz]) => [px * hc - pz * hs, px * hs + pz * hc];        // (east, -north), so north is up on screen
    const fromEN = (e, sn) => [e * hc + sn * hs, -e * hs + sn * hc];
    let view = null;
    function draw() {
      const x = cv.getContext('2d'), pts = [...plan.fa, ...plan.fb].map(toEN), W = cv.width, H = cv.height;
      const x0 = Math.min(...pts.map((p) => p[0])), x1 = Math.max(...pts.map((p) => p[0])), z0 = Math.min(...pts.map((p) => p[1])), z1 = Math.max(...pts.map((p) => p[1]));
      const k = Math.min((W - 40) / (x1 - x0 || 1), (H - 40) / (z1 - z0 || 1));
      view = { k, ox: (W - (x1 - x0) * k) / 2 - x0 * k, oz: (H - (z1 - z0) * k) / 2 - z0 * k };
      const P = (p) => { const [e, sn] = toEN(p); return [e * k + view.ox, sn * k + view.oz]; };
      x.clearRect(0, 0, W, H);
      for (const [fp, fill, line] of [[plan.fa, 'rgba(100,116,139,.25)', '#64748b'], [plan.fb, 'rgba(37,99,235,.2)', '#2563eb']]) {
        x.beginPath(); fp.forEach((p, i) => x[i ? 'lineTo' : 'moveTo'](...P(p))); x.closePath();
        x.fillStyle = fill; x.fill(); x.strokeStyle = line; x.lineWidth = 2; x.stroke();
      }
      const d = plan.door, [dx, dz] = P(d.at), r = Math.max(7, d.width / 2 * k), [ux, uz] = toEN(d.dir);
      x.strokeStyle = '#16a34a'; x.lineWidth = 5; x.beginPath();
      x.moveTo(dx + uz * r, dz - ux * r); x.lineTo(dx - uz * r, dz + ux * r); x.stroke();
      x.fillStyle = '#16a34a'; x.beginPath(); x.arc(dx, dz, 6, 0, 7); x.fill();
    }
    if (cv) cv.onclick = (e) => {
      if (!view) return;
      const r = cv.getBoundingClientRect(), sx = (e.clientX - r.left) * cv.width / r.width, sz = (e.clientY - r.top) * cv.height / r.height;
      near = fromEN((sx - view.ox) / view.k, (sz - view.oz) / view.k);
      preview();
    };
    if (sel) sel.onchange = () => { near = null; plan = null; preview(); };
    preview();
    if (go) go.onclick = async () => {
      go.disabled = true; go.textContent = 'Connecting…';
      try {
        const l = await api('/api/admin/links', json('POST', { a: job.id, b: sel.value, near }));
        toast(`Connected to ${l.other.name}. The door is marked with arrows in the viewer.`);
        render();
      } catch (e) { dlg.querySelector('#lkErr').textContent = e.message; go.disabled = false; go.textContent = 'Connect'; }
    };
  }
  await render();
  dlg.showModal();
}
