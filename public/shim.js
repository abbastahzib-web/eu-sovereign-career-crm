// Gives the CRM page one small capability API (app.use), backed by this
// server's own database, file store and optional EU hosted AI drafting.
(function () {
  'use strict';
  const H = { 'Content-Type': 'application/json', 'X-CRM': '1' };
  async function call(method, url, body) {
    const r = await fetch(url, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin' });
    if (r.status === 401) { location.href = '/login'; throw { code: 'session_expired' }; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw { code: j.code || 'error_' + r.status, message: j.error || j.message || '' };
    return j;
  }

  /* ---------- live queries: poll the store revision, refresh listeners on change ---------- */
  const listeners = new Set();
  let rev = -1, polling = false;
  async function refreshAll() { for (const l of [...listeners]) l.run(); }
  async function poll() {
    try { const j = await call('GET', '/api/rev'); if (j.rev !== rev) { rev = j.rev; await refreshAll(); } } catch (e) {}
  }
  function startPolling() {
    if (polling) return; polling = true;
    setInterval(() => { if (!document.hidden) poll(); }, 4000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
  }
  const afterWrite = () => setTimeout(poll, 30);

  const docSnap = (id, d) => ({ id, exists: !!(d && d.exists !== false && d.data), data: () => (d && d.data ? structuredClone(d.data) : undefined), metadata: { fromCache: false } });
  const colSnap = docs => {
    const list = docs.map(d => docSnap(d.id, { data: d.data }));
    return { docs: list, size: list.length, empty: !list.length, metadata: { fromCache: false }, forEach: f => list.forEach(f) };
  };

  function docRef(path) {
    const id = path.split('/').pop();
    const get = async () => { const j = await call('GET', '/api/doc?path=' + encodeURIComponent(path)); return docSnap(id, j.exists ? j : null); };
    return {
      id, path, get,
      set: async (data, opts) => { await call('POST', '/api/doc', { path, op: opts && opts.merge ? 'merge' : 'set', data }); afterWrite(); },
      update: async data => { await call('POST', '/api/doc', { path, op: 'update', data }); afterWrite(); },
      delete: async () => { await call('POST', '/api/doc', { path, op: 'delete' }); afterWrite(); },
      onSnapshot(next, err) {
        let last = null;
        const l = { run: async () => { try { const s = await get(); const k = JSON.stringify([s.exists, s.data()]); if (k !== last) { last = k; next(s); } } catch (e) { if (err) err(e); } } };
        listeners.add(l); l.run(); startPolling();
        return () => listeners.delete(l);
      }
    };
  }
  function colRef(path) {
    const get = async () => colSnap((await call('GET', '/api/col?path=' + encodeURIComponent(path))).docs);
    return {
      path, get,
      doc: id => docRef(path + '/' + id),
      add: async data => { const j = await call('POST', '/api/add', { path, data }); afterWrite(); return docRef(path + '/' + j.id); },
      onSnapshot(next, err) {
        let last = null;
        const l = { run: async () => { try { const s = await get(); const k = JSON.stringify(s.docs.map(d => [d.id, d.data()])); if (k !== last) { last = k; next(s); } } catch (e) { if (err) err(e); } } };
        listeners.add(l); l.run(); startPolling();
        return () => listeners.delete(l);
      }
    };
  }
  const db = Object.freeze({ doc: docRef, collection: colRef });

  const user = Object.freeze({ canEdit: async () => true, id: async () => 'owner' });

  const assets = Object.freeze({
    upload: async file => {
      const r = await fetch('/api/upload', { method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name || ''), 'X-CRM': '1' }, body: file, credentials: 'same-origin' });
      if (!r.ok) throw { code: 'upload_failed' };
      return { id: (await r.json()).id };
    }
  });

  // Drafting: with a Mistral key on the server the page drafts directly. Without one the page
  // queues the request and any scheduled job holding the API token writes the draft (see README).
  window.crmQueueMode = true;
  call('GET', '/api/rev').then(j => { window.crmQueueMode = !j.ai; }).catch(() => {});
  const sample = async (prompt, opts) => {
    const j = await call('POST', '/api/sample', { prompt, tier: opts && opts.modelTier });
    return { text: j.text, truncated: j.truncated };
  };

  const downloads = Object.freeze({
    save: async ({ filename, data }) => {
      const blob = data instanceof Blob ? data : new Blob([data]);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = filename || 'download';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    }
  });

  const caps = { db, user, assets, sample, downloads };
  window.app = Object.freeze({ use: async name => caps[name] || null });
  window.crmApi = { call };
})();
