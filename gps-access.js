// Banner untuk anggota yang akses GPS-nya belum disetujui Admin. Data GPS sendiri tidak pernah dikirim server ke mereka.
(function () {
  const W = 'https://gps-worker.tepangbkj8.workers.dev', native = window.fetch.bind(window);
  let bar = null;
  function show(status) {
    if (!bar) {
      bar = document.createElement('div');
      bar.style.cssText = 'position:fixed;left:8px;right:8px;top:calc(env(safe-area-inset-top,0px) + 8px);z-index:9998;padding:10px 12px;border-radius:14px;background:#f59e0b;color:#111;font:14px system-ui;display:flex;gap:8px;align-items:center';
      bar.innerHTML = '<span style="flex:1"></span><button type="button" style="border:0;border-radius:10px;padding:8px 12px;background:#111;color:#fff">Minta Akses</button>';
      document.body.appendChild(bar);
      bar.querySelector('button').onclick = async () => {
        const u = window.__ckAuth && window.__ckAuth.user; if (!u) return;
        const r = await native(W + '/api/gps-access/request', { method: 'POST', headers: { Authorization: 'Bearer ' + await u.getIdToken() } }).then((x) => x.json()).catch(() => null);
        if (r) show(r.status);
      };
    }
    bar.firstChild.textContent = status === 'rejected' ? 'Akses lokasi GPS ditolak Admin' : 'Akses lokasi GPS menunggu persetujuan Admin';
    bar.querySelector('button').hidden = status === 'pending';
  }
  window.fetch = async function (input, init) {
    const res = await native(input, init);
    try {
      const url = typeof input === 'string' ? input : input.url;
      if (res.status === 403 && url.indexOf(W) === 0 && /\/(pos|alarms|api\/sync|api\/device\/)/.test(url)) {
        const j = await res.clone().json().catch(() => null);
        if (j && j.allowed === false && !j.hidden) show(j.status);
      }
    } catch (e) {}
    return res;
  };
})();
