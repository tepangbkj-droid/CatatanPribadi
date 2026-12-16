// Panel Admin (hanya dibuat di DOM bila server mengakui admin) + saklar CCTV senyap.
(function () {
  let user = null, base = '', vault = '', box = null;
  const css = document.createElement('style');
  css.textContent = '#cctvForm,#cctvList,[data-mk="cctv"],[data-mk="pub"],[data-mk="add"],[data-locact^="cctv"]{display:none!important}';
  const show = (on) => { window.__noCctv = !on; if (on) css.remove(); else document.head.appendChild(css); };
  let timer = null;
  async function api(path, body) {
    const r = await fetch(base + '/api/admin/' + path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + (user && typeof user.getIdToken === "function" ? await user.getIdToken() : (window.__fbIdToken || localStorage.getItem("fb_id_token") || "")), 'Content-Type': 'application/json', 'X-Admin-Vault-Token': vault }, body: body && JSON.stringify(body) });
    return r.json();
  }
  function ui(html, actions) {
    box.innerHTML = '<div class="adm-head">' + window.ADM_ICON + '<b>Admin Vault</b><button id="admClose">Tutup</button></div>' + html + '<p id="admMsg"></p>';
    box.querySelector('#admClose').onclick = () => box.close();
    for (const id in actions) box.querySelector('#' + id).onclick = () => actions[id]().catch((e) => msg("Error: " + (e && e.message ? e.message : "Gagal terhubung")));
  }
  const msg = (t) => { box.querySelector('#admMsg').textContent = t; };
  const val = (id) => box.querySelector('#' + id).value;
  const form = '<input id="admPass" type="password" placeholder="Passphrase (min. 12)"><br>';
  const codeInput = '<input id="admCode" autocomplete="one-time-code" placeholder="Kode authenticator / recovery"><button id="admGo">Masuk</button>';
  const enc = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const dec = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const ids = (list) => (list || []).map((c) => ({ ...c, id: dec(c.id) }));
  async function assertion(o) {
    const c = await navigator.credentials.get({ publicKey: { ...o, challenge: dec(o.challenge), allowCredentials: ids(o.allowCredentials) } });
    return { id: c.id, clientDataJSON: enc(c.response.clientDataJSON), authenticatorData: enc(c.response.authenticatorData), signature: enc(c.response.signature) };
  }
  async function register() {
    const r = await api('bio-options', {});
    if (!r.ok) return msg(r.error);
    const o = r.publicKey;
    const c = await navigator.credentials.create({ publicKey: { ...o, challenge: dec(o.challenge), user: { ...o.user, id: dec(o.user.id) }, excludeCredentials: ids(o.excludeCredentials) } });
    const x = await api('bio-register', { id: c.id, clientDataJSON: enc(c.response.clientDataJSON), publicKey: enc(c.response.getPublicKey()), authenticatorData: enc(c.response.getAuthenticatorData()) });
    msg(x.ok ? 'Sidik jari terdaftar' : x.error);
  }
  async function enter(path, pass) {
    const body = { passphrase: pass, code: val('admCode') };
    let r = await api(path, body);
    if (r.bio) r = await api(path, { ...body, assertion: await assertion(r.bio) });
    if (!r.ok) return msg(r.error);
    vault = r.token; await panel();
    if (r.recovery) msg('SIMPAN 8 kode pemulihan (hanya tampil sekali): ' + r.recovery.join(' '));
  }
  async function panel() {
    const r = await api('cctv', {});
    if (!r.ok) return login(true);
    ui(`<p class="adm-badge ${r.enabled ? 'on' : 'off'}">CCTV Publik: ${r.enabled ? 'AKTIF' : 'NONAKTIF (Akses Admin Tetap Aktif)'}</p><label class="adm-row">CCTV untuk pengguna biasa<input type="checkbox" class="adm-switch" id="admCctv" ${r.enabled ? 'checked' : ''}></label> <button id="admOdo">Reset odometer drift</button> <button id="admBio">Daftarkan sidik jari</button> <button id="admSim">Simulasi</button>`, {
      admCctv: async () => { const x = await api('cctv', { enabled: !r.enabled }); if (x.ok) await panel(); else login(true); },
      admBio: register,
      admSim: async () => { const x = await api('trips', {}); if (x.ok) { box.close(); window.openSimulasi(x.trips); } else login(true); },
      admOdo: async () => { if (box.dataset.sure !== '1') { box.dataset.sure = '1'; return msg('Tekan sekali lagi untuk reset'); } box.dataset.sure = ''; const x = await api('odometer-reset', {}); msg(x.ok ? x.changed + ' sesi direset' : x.error); }
    });
  }
  function login(setupDone) {
    if (setupDone) return ui(form + codeInput, { admGo: () => enter('login', val('admPass')) });
    ui(form + '<button id="admSetup">Setup authenticator</button>', { admSetup: async () => {
      const pass = val('admPass'), r = await api('setup', { passphrase: pass });
      if (!r.ok) return msg(r.error);
      ui(`<p>Masukkan secret ini ke Aegis / Google Authenticator:<br><code style="word-break:break-all">${r.secret}</code><br><a href="${r.url}">Buka di authenticator</a></p>` + codeInput, { admGo: () => enter('confirm', pass) });
    } });
  }
  let openers = [], seen = null;
  async function start() {
    const s = await api('status').catch(() => null);
    if (s && s.ok) return login(s.setup);
    // tetap tampil, dengan alasan kegagalannya
    ui(`<p>Server admin belum siap: ${s ? String(s.error || 'ditolak (pakai login Google)') : 'tidak terhubung'}</p><button id="admRetry">Coba lagi</button>`, { admRetry: start });
  }
  function opener(parent, text, style) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = text; b.className = 'btn btn-ghost'; b.style.cssText = style;
    b.onclick = async () => { box.showModal(); if (!vault) await start(); };
    parent.appendChild(b); openers.push(b);
  }
  function onAuth(d) {
    if (!d || d.user === seen) return;
    seen = user = d.user; base = d.base; vault = '';
    openers.forEach((b) => b.remove()); openers = [];
    if (box) { box.remove(); box = null; }
    if (!base) return;
    clearInterval(timer);
    const admin = !!user && String(user.email).toLowerCase() === 'tebbyiliansyah29@gmail.com';
    const flags = () => fetch(base + '/api/app-flags').then((r) => r.json()).then((f) => show(f.canAccessCctv !== false)).catch(() => {});
    if (!admin) { window.stopSimulasi?.(); return void flags(); }
    const grant = () => api('access').then((a) => a.ok ? show(true) : flags()).catch(flags);   // admin tetap punya akses
    grant(); timer = setInterval(grant, 30 * 60000);
    box = document.createElement('dialog');
    box.className = 'adm-sheet';
    document.body.appendChild(box);
    opener(document.body, '🔐', 'position:fixed;top:calc(env(safe-area-inset-top,0px) + 64px);right:8px;z-index:9999;width:44px;height:44px;padding:0;background:Canvas');
    const slot = document.getElementById('adminVaultSlot');
    if (slot) opener(slot, '🔐 Admin Vault (Authenticator & Kontrol)', 'margin:8px 0');
  }
  addEventListener('ck-auth', (e) => onAuth(e.detail));
  onAuth(window.__ckAuth);   // login yang sudah terjadi sebelum skrip ini dimuat
})();
