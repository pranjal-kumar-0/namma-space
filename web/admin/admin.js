// Trailo admin: sign in, upload scans, manage them. The editor itself is the viewer at /admin/edit.
import { icon } from '/icons.js';

const $app = document.getElementById('app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const enc = encodeURIComponent;

async function api(url, opts = {}) {
  const r = await fetch(url, { ...opts, headers: { 'X-Trailo': '1', ...(opts.headers || {}) } });
  let body = null;
  try { body = await r.json(); } catch { /* no body */ }
  if (!r.ok) {
    if (r.status === 401 && !url.includes('/login')) showLogin();
    const e = new Error(typeof body?.detail === 'string' ? body.detail : `Server replied ${r.status}`);
    e.status = r.status; e.body = body;
    throw e;
  }
  return body;
}
const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

let toastTimer;
function toast(msg, err = false) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.toggle('err', err);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), err ? 8000 : 3500);
}

// ---------------------------------------------------------------- login
let pollTimer = null;
function showLogin(note = '') {
  clearTimeout(pollTimer);
  $app.innerHTML = `<div class="login"><form class="card" id="loginForm">
    <div class="brand"><i></i>Trailo Admin</div>
    <h1>Sign in</h1><p>Manage scans, places and labels.</p>
    <label>Password <input class="input" type="password" name="pw" autocomplete="current-password" autofocus required></label>
    <p class="err" id="loginErr" role="alert">${esc(note)}</p>
    <button class="btn primary" style="height:44px">Sign in</button></form></div>`;
  document.getElementById('loginForm').onsubmit = async (e) => {
    e.preventDefault();
    const err = document.getElementById('loginErr'), b = e.target.querySelector('button');
    b.disabled = true; err.textContent = '';
    try {
      await api('/api/admin/login', json('POST', { password: e.target.pw.value }));
      start();
    } catch (x) {
      err.textContent = x.status === 401 ? 'That password is not right.' : x.message;
      b.disabled = false;
      e.target.pw.select();
    }
  };
}
function showUnconfigured() {
  $app.innerHTML = `<div class="login"><div class="card" style="max-width:420px;padding:28px"><div class="brand"><i></i>Trailo Admin</div>
    <h1 style="font-size:22px;margin:14px 0 6px">Admin is not configured</h1>
    <p style="color:var(--text-2);margin:0">Set <code>ADMIN_PASSWORD</code> in the server environment or its <code>.env</code> file, then restart the server.</p></div></div>`;
}

// ---------------------------------------------------------------- dashboard
let jobs = [], defaultScan = null, editingName = null, tracked = null;
const STAGES = { frames: ['Reading frames', .05], poses: ['Placing cameras', .15], depth: ['Measuring depth', .45], fusion: ['Building point cloud', .05],
  walls: ['Finding walls', .02], objects: ['Finding furniture', .20], mesh: ['Building surface mesh', .05], texture: ['Baking texture', .03] };
function fraction(j) {
  let acc = 0;
  for (const [k, [, w]] of Object.entries(STAGES)) { if (k === j.stage) return acc + w * (j.frac || 0); acc += w; }
  return j.status === 'done' ? 1 : 0;
}
const mb = (b) => (b == null ? 'none' : `${(b / 1e6).toFixed(b < 1e7 ? 1 : 0)} MB`);
const when = (t) => (t ? new Date(t * 1000).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
const editUrl = (id) => `/admin/edit?scan=${enc(id)}`;

function shell() {
  $app.innerHTML = `<header class="bar"><div class="brand"><i></i>Trailo Admin</div>
      <a class="btn ghost sm" href="/" target="_blank" rel="noopener">View site</a>
      <button class="btn ghost sm" id="signOut">Sign out</button></header>
    <main>
      <section class="card" id="uploadCard">
        <div class="sec-h"><h2>Upload a scan</h2><p>A Polycam LiDAR export (.glb or .zip) or a phone video. New scans start as drafts.</p></div>
        <div class="drop" id="drop"><div class="txt"><b>Drop a file here</b><span>Large files upload in pieces and resume if the connection drops.</span></div>
          <button class="btn primary" id="pick">${icon('upload')}Choose file</button></div>
        <input id="file" type="file" accept="video/*,.zip,.glb" hidden>
        <div class="prog" id="prog" hidden></div>
      </section>
      <section class="card">
        <div class="sec-h"><h2>Scans</h2><span class="grow"></span><p id="scanCount"></p></div>
        <div id="banner"></div>
        <div class="table-wrap" id="scans"></div>
      </section>
    </main>
    <dialog id="delDlg"><form method="dialog" id="delForm"></form></dialog>`;
  document.getElementById('signOut').onclick = async () => { await api('/api/admin/logout', { method: 'POST' }).catch(() => {}); showLogin(); };
  const file = document.getElementById('file'), drop = document.getElementById('drop');
  document.getElementById('pick').onclick = () => file.click();
  file.onchange = () => file.files[0] && upload(file.files[0]);
  let depth = 0;
  addEventListener('dragenter', (e) => { if (e.dataTransfer?.types.includes('Files')) { depth++; drop.classList.add('over'); } });
  addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; drop.classList.remove('over'); } });
  addEventListener('dragover', (e) => e.preventDefault());
  addEventListener('drop', (e) => { e.preventDefault(); depth = 0; drop.classList.remove('over'); if (e.dataTransfer?.files[0]) upload(e.dataTransfer.files[0]); });
  document.getElementById('scans').addEventListener('click', onTable);
  // the table scrolls sideways, which would clip the More menu: pin an open menu to the viewport instead
  document.getElementById('scans').addEventListener('toggle', (e) => {
    const d = e.target;
    if (!d.matches?.('details.more')) return;
    const m = d.querySelector('.menu');
    if (!d.open) { m.style.cssText = ''; return; }
    document.querySelectorAll('details.more[open]').forEach((o) => { if (o !== d) o.removeAttribute('open'); });
    const r = d.querySelector('summary').getBoundingClientRect();
    const h = m.offsetHeight, top0 = 64;                       // keep clear of the sticky header
    Object.assign(m.style, { position: 'fixed', zIndex: 60, right: `${Math.max(8, innerWidth - r.right)}px`, overflowY: 'auto' });
    const below = innerHeight - r.bottom - 12, above = r.top - top0 - 4;
    if (h > below && above > below) Object.assign(m.style, { top: 'auto', bottom: `${innerHeight - r.top + 4}px`, maxHeight: `${above}px` });
    else Object.assign(m.style, { bottom: 'auto', top: `${r.bottom + 4}px`, maxHeight: `${below}px` });
  }, true);
  const closeMenus = () => document.querySelectorAll('details.more[open]').forEach((o) => o.removeAttribute('open'));
  addEventListener('scroll', closeMenus, true);
  addEventListener('resize', closeMenus);
  addEventListener('pointerdown', (e) => { if (!e.target.closest('details.more')) closeMenus(); });
  document.getElementById('scans').addEventListener('change', onTableChange);
}

async function refresh() {
  try {
    [jobs, { default_scan: defaultScan }] = await Promise.all([api('/api/jobs'), fetch('/api/site').then((r) => r.json())]);
    document.getElementById('banner').innerHTML = '';
  } catch (e) {
    if (e.status !== 401) document.getElementById('banner').innerHTML = `<p class="banner">Couldn’t load scans: ${esc(e.message)}</p>`;
    return;
  }
  renderTable();
  renderProgress();
  const busy = jobs.some((j) => j.status === 'queued' || j.status === 'running');
  clearTimeout(pollTimer);
  pollTimer = setTimeout(refresh, busy ? 2000 : 8000);
}

function renderTable() {
  const box = document.getElementById('scans');
  if (!box || box.querySelector('.nm input')) return;     // don't rebuild under someone who is typing a name
  document.getElementById('scanCount').textContent = jobs.length ? `${jobs.length} scan${jobs.length > 1 ? 's' : ''}, ${jobs.filter((j) => j.published).length} published` : '';
  if (!jobs.length) { box.innerHTML = '<div class="empty"><b>No scans yet</b>Upload a Polycam .glb or a phone video above.</div>'; return; }
  const open = new Set([...box.querySelectorAll('details[open]')].map((d) => d.dataset.id));
  box.innerHTML = `<table><thead><tr><th>Name</th><th>Status</th><th>Model, full / lite / tiny</th><th>Map</th><th>Places</th><th>Published</th><th>Default</th><th></th></tr></thead><tbody>${jobs.map(row).join('')}</tbody></table>`;
  box.querySelectorAll('details').forEach((d) => { if (open.has(d.dataset.id)) d.open = true; });
}
function row(j) {
  const done = j.status === 'done', id = esc(j.id), isDef = j.id === defaultScan;
  let status;
  if (done) status = `<span class="pill ${j.published ? 'live' : ''}">${j.published ? 'Published' : 'Draft'}</span>`;
  else if (j.status === 'error') status = `<span class="pill fail">Failed</span><span class="sub">${esc(j.error || '')}</span>`;
  else if (j.status === 'queued') status = `<span class="pill run">Queued${j.queue_position > 1 ? `, ${j.queue_position - 1} ahead` : ''}</span>`;
  else status = `<span class="pill run">${Math.round(fraction(j) * 100)}%</span><span class="sub">${esc(STAGES[j.stage]?.[0] || '')}</span>`;
  const kb = (b) => (b == null ? 'none' : `${Math.round(b / 1000)} KB`);
  const sizes = j.sizes?.full != null ? `${mb(j.sizes.full)} / ${j.sizes.lite != null ? mb(j.sizes.lite) : 'no lite'} / ${kb(j.sizes.tiny)}` : 'point cloud';
  const onMap = done ? `<span class="pill ${j.geo ? 'live' : ''}">${j.geo ? 'On map' : 'Not placed'}</span>` : '';
  const places = done && j.places != null ? `${j.places} place${j.places === 1 ? '' : 's'}, ${j.zones} zone${j.zones === 1 ? '' : 's'}` : '';
  const name = editingName === j.id ? '' : `<button data-act="rename" data-id="${id}" title="Rename">${esc(j.name)}</button>`;
  return `<tr data-id="${id}"><td class="name"><div class="nm">${name}</div><span class="sub">${when(j.created)}</span></td>
    <td>${status}</td><td class="num">${sizes}</td><td>${onMap}</td><td class="num">${places}</td>
    <td><input class="switch" type="checkbox" data-act="publish" data-id="${id}" aria-label="Published" ${j.published ? 'checked' : ''} ${done && !(isDef && j.published) ? '' : 'disabled'}
      ${isDef ? 'title="The default scan stays published"' : ''}></td>
    <td><input type="radio" name="def" data-act="default" data-id="${id}" aria-label="Default scan" ${isDef ? 'checked' : ''} ${done && j.published ? '' : 'disabled'}
      ${done && !j.published ? 'title="Publish it first"' : ''}></td>
    <td><div class="acts">${done ? `<a class="btn sm" href="${editUrl(j.id)}">Open editor</a>
      <details class="more" data-id="${id}"><summary class="btn ghost sm" aria-label="More actions">More</summary><div class="menu">
        <button data-act="rename" data-id="${id}">Rename</button>
        <a href="/?scan=${enc(j.id)}" target="_blank" rel="noopener" ${j.published ? '' : 'hidden'}>View public</a>
        <a href="/markers.html?scan=${enc(j.id)}" target="_blank" rel="noopener">Print AR markers</a>
        <button data-act="place" data-id="${id}">Place on map</button>
        <button data-act="connect" data-id="${id}">Connect to another scan</button><hr>
        <button data-act="nav" data-id="${id}">Rebuild nav</button>
        <button data-act="lite" data-id="${id}">Build lite model</button>
        <button data-act="tiny" data-id="${id}">Build tiny model</button><hr>
        <button class="danger" data-act="delete" data-id="${id}" ${isDef ? 'disabled title="Make another scan the default first"' : ''}>Delete…</button></div></details>`
    : (j.status === 'error' ? `<button class="btn sm danger" data-act="delete" data-id="${id}">Delete</button>` : '')}</div></td></tr>`;
}

async function onTable(e) {
  const b = e.target.closest('[data-act]');
  if (!b || b.tagName === 'INPUT') return;
  const id = b.dataset.id, j = jobs.find((x) => x.id === id);
  b.closest('details')?.removeAttribute('open');
  try {
    if (b.dataset.act === 'rename') return startRename(b.closest('tr').querySelector('.nm button') || b, j);
    if (b.dataset.act === 'nav') { toast('Rebuilding the walkable map…'); const r = await api(`/api/admin/scans/${enc(id)}/rebuild-nav`, { method: 'POST' }); toast(`Walkable map rebuilt, ${r.walkable_m2} m²`); }
    if (b.dataset.act === 'lite') { toast('Building the lite model. This can take a minute.'); await api(`/api/admin/scans/${enc(id)}/compress`, { method: 'POST' }); toast('Lite model ready'); await refresh(); }
    if (b.dataset.act === 'tiny') { toast('Building the tiny map model…'); await api(`/api/admin/scans/${enc(id)}/compress?tiny_only=1`, { method: 'POST' }); toast('Tiny model ready'); await refresh(); }
    if (b.dataset.act === 'place') { const m = await import('/admin/placemap.js'); return m.placeOnMap({ job: j, api, json, toast, onSaved: refresh }); }
    if (b.dataset.act === 'connect') { const m = await import('/admin/connect.js'); return m.connectScan({ job: j, jobs, api, json, toast }); }
    if (b.dataset.act === 'delete') return confirmDelete(j);
  } catch (err) { toast(err.message, true); }
}
async function onTableChange(e) {
  const t = e.target, id = t.dataset.id;
  try {
    if (t.dataset.act === 'publish') { await api(`/api/admin/scans/${enc(id)}`, json('PATCH', { published: t.checked })); toast(t.checked ? 'Published. Visitors can see it now.' : 'Moved to drafts.'); }
    if (t.dataset.act === 'default') { await api('/api/admin/default', json('POST', { scan: id })); toast('Default scan changed'); }
  } catch (err) { toast(err.message, true); }
  await refresh();
}

function startRename(btn, j) {
  editingName = j.id;
  const nm = btn.closest('.nm');
  nm.innerHTML = `<input class="input" value="${esc(j.name)}" maxlength="80" aria-label="Scan name">`;
  const input = nm.firstChild;
  input.focus(); input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return; done = true;
    const v = input.value.trim();
    editingName = null;
    nm.innerHTML = '';
    if (save && v && v !== j.name) {
      try { await api(`/api/admin/scans/${enc(j.id)}`, json('PATCH', { name: v })); } catch (err) { toast(err.message, true); }
    }
    await refresh();
  };
  input.onkeydown = (e) => { if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false); };
  input.onblur = () => finish(true);
}

function confirmDelete(j) {
  const dlg = document.getElementById('delDlg'), f = document.getElementById('delForm');
  f.innerHTML = `<h3>Delete ${esc(j.name)}?</h3><p>This removes the scan, its places, zones and labels for good. Type the name to confirm.</p>
    <input class="input" id="delName" autocomplete="off" placeholder="${esc(j.name)}" aria-label="Scan name">
    <div class="row"><button type="button" class="btn" id="delNo">Cancel</button><button class="btn danger solid" id="delYes" disabled>Delete scan</button></div>`;
  const input = document.getElementById('delName'), yes = document.getElementById('delYes');
  input.oninput = () => (yes.disabled = input.value.trim() !== j.name);
  document.getElementById('delNo').onclick = () => dlg.close();
  f.onsubmit = async (e) => {
    e.preventDefault();
    try { await api(`/api/admin/scans/${enc(j.id)}`, { method: 'DELETE' }); toast('Scan deleted'); } catch (err) { toast(err.message, true); }
    dlg.close();
    refresh();
  };
  dlg.showModal();
  input.focus();
}

// ---------------------------------------------------------------- chunked, resumable upload
const CHUNK = 8 * 1024 * 1024;
const fmtMB = (b) => (b / 1048576).toFixed(b < 10485760 ? 1 : 0) + ' MB';
let uploading = false, up = null;

function renderProgress() {
  const box = document.getElementById('prog');
  if (!box) return;
  if (!up && !tracked) { box.hidden = true; return; }
  box.hidden = false;
  if (up) {
    box.innerHTML = `<div class="prog-row"><b>Uploading ${esc(up.name)}</b><span class="grow">${esc(up.text)}</span><span class="num">${Math.round(up.frac * 100)}%</span></div>
      <div class="track"><div style="width:${Math.max(2, up.frac * 100)}%"></div></div>`;
    return;
  }
  const j = jobs.find((x) => x.id === tracked);
  if (!j) { tracked = null; box.hidden = true; return; }
  if (j.status === 'done') {
    box.innerHTML = `<div class="prog-row"><b>${esc(j.name)} is ready</b><span class="grow">Saved as a draft. Label it, then publish it from the table.</span>
      <a class="btn primary sm" href="${editUrl(j.id)}">Open editor</a>
      <button class="btn ghost sm" data-dismiss>Dismiss</button></div>`;
    box.querySelector('[data-dismiss]').onclick = () => { tracked = null; renderProgress(); };
  } else if (j.status === 'error') {
    box.innerHTML = `<div class="prog-row"><b>${esc(j.name)} failed</b><span class="grow">${esc(j.error || 'Processing failed. Try a slower video with more floor in view.')}</span>
      <button class="btn ghost sm" data-dismiss>Dismiss</button></div>`;
    box.querySelector('[data-dismiss]').onclick = () => { tracked = null; renderProgress(); };
  } else {
    const f = fraction(j);
    box.innerHTML = `<div class="prog-row"><b>Processing ${esc(j.name)}</b><span class="grow">${j.status === 'queued' ? 'Queued' : esc(STAGES[j.stage]?.[0] || '')}</span><span class="num">${Math.round(f * 100)}%</span></div>
      <div class="track"><div style="width:${Math.max(2, f * 100)}%"></div></div>`;
  }
}

async function upload(file) {
  if (uploading) { toast('An upload is already running.', true); return; }
  if (!file.type.startsWith('video/') && !/\.(mp4|mov|m4v|webm|mkv|3gp|zip|glb)$/i.test(file.name)) {
    toast(`“${file.name}” isn’t a video, Polycam .zip or .glb.`, true);
    return;
  }
  uploading = true; tracked = null;
  const key = `upload:${file.name}:${file.size}:${file.lastModified}`;
  up = { name: file.name, frac: 0, text: 'Starting' };
  renderProgress();
  try {
    let id = localStorage.getItem(key), received = 0;
    if (id) { try { received = (await api(`/api/uploads/${id}`)).received; } catch { id = null; } }
    if (!id) {
      ({ id, received } = await api('/api/uploads', json('POST', { filename: file.name, size: file.size })));
      localStorage.setItem(key, id);
    } else if (received) toast(`Resuming upload from ${fmtMB(received)}`);
    const t0 = performance.now(), start = received;
    while (received < file.size) {
      const chunk = file.slice(received, received + CHUNK);
      let tries = 0;
      for (;;) {
        try { received = (await api(`/api/uploads/${id}?offset=${received}`, { method: 'PUT', body: chunk })).received; break; } catch (e) {
          if (e.status === 409 && e.body?.detail?.received != null) { received = e.body.detail.received; break; }
          if (e.status && e.status < 500 && e.status !== 408 && e.status !== 429) throw e;
          if (++tries > 6) throw new Error('The connection keeps dropping. Choose the same file again to resume.');
          up.text = `Connection lost, retrying (${tries} of 6)`; renderProgress();
          await new Promise((r) => setTimeout(r, 1000 * 2 ** Math.min(tries, 4)));
        }
      }
      const rate = (received - start) / Math.max((performance.now() - t0) / 1000, .1), left = rate > 0 ? Math.round((file.size - received) / rate) : 0;
      up.frac = received / file.size;
      up.text = `${fmtMB(received)} of ${fmtMB(file.size)}, ${left > 2 ? `${left} s left` : 'almost done'}`;
      renderProgress();
    }
    const job = await api(`/api/uploads/${id}/finish`, { method: 'POST' });
    localStorage.removeItem(key);
    tracked = job.id;
    toast('Uploaded. Processing usually takes 1 to 3 minutes.');
  } catch (e) {
    toast(e.message || 'Upload failed.', true);
  } finally {
    uploading = false; up = null;
    document.getElementById('file').value = '';
    refresh();
  }
}
addEventListener('beforeunload', (e) => { if (uploading) e.preventDefault(); });

// ---------------------------------------------------------------- start
async function start() {
  try {
    const me = await api('/api/admin/me');
    if (!me.admin) return showLogin();
  } catch (e) {
    return e.status === 503 ? showUnconfigured() : showLogin(e.status === 401 ? '' : e.message);
  }
  shell();
  refresh();
}
start();
