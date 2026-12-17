// Admin "Connect to another scan": join two neighbouring scans through a door so visitors can walk and get
// directions from one into the other. The door and the alignment come from where both scans sit on the map
// (roomkit/links.py), so the only preparation is placing both, next to each other, with Place on map.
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
      ${job.geo ? '' : '<p class="err">Place this scan on the map first.</p>'}
      <p class="err" id="lkErr" role="alert"></p>
      <div class="row"><button type="button" class="btn" id="lkClose">Close</button>
        ${free.length ? `<button type="button" class="btn primary" id="lkGo" ${job.geo ? '' : 'disabled'}>Connect</button>` : ''}</div>`;
    dlg.querySelector('#lkClose').onclick = () => dlg.close();
    dlg.querySelectorAll('[data-del]').forEach((b) => { b.onclick = async () => {
      try { await api(`/api/admin/links/${encodeURIComponent(b.dataset.del)}`, { method: 'DELETE' }); toast('Disconnected'); render(); } catch (e) { dlg.querySelector('#lkErr').textContent = e.message; }
    }; });
    const go = dlg.querySelector('#lkGo');
    if (go) go.onclick = async () => {
      go.disabled = true; go.textContent = 'Finding the door…';
      try {
        const l = await api('/api/admin/links', json('POST', { a: job.id, b: dlg.querySelector('#lkOther').value }));
        toast(`Connected to ${l.other.name}. The door is marked with arrows in the viewer.`);
        render();
      } catch (e) { dlg.querySelector('#lkErr').textContent = e.message; go.disabled = false; go.textContent = 'Connect'; }
    };
  }
  await render();
  dlg.showModal();
}
