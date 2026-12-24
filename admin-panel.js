// Panel Admin (hanya dibuat di DOM bila server mengakui admin) + saklar CCTV senyap.
(function () {
  let user = null, base = '', vault = '', box = null;
  const css = document.createElement('style');
  css.textContent = '#cctvForm,#cctvList,[data-mk="cctv"],[data-mk="pub"],[data-mk="add"],[data-locact^="cctv"]{display:none!important}';
  const show = (on) => { window.__noCctv = !on; if (on) css.remove(); else document.head.appendChild(css); };
  let timer = null;
  const gcss = document.createElement('style');
  gcss.textContent = '[data-sb="kendaraan"],#btnTabKendaraan{display:none!important}';
  const hideGps = (on) => { if (on) document.head.appendChild(gcss); else gcss.remove(); };
  const mine = () => localStorage.getItem('adm_cctv_off') !== '1';   // admin boleh mematikan CCTV untuk dirinya sendiri (perangkat ini)
  const API = 'https://gps-worker.tepangbkj8.workers.dev';
  async function api(path, body) {
    if (!user) throw new Error('Login belum siap, tutup lalu buka lagi panel ini');
    const token = await Promise.race([user.getIdToken(), new Promise((_, no) => setTimeout(() => no(new Error('Token login tidak didapat dalam 8 detik')), 8000))]);
    let r;
    try { r = await fetch(base + '/api/admin/' + path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'X-Admin-Vault-Token': vault }, body: body && JSON.stringify(body) }); }
    catch (e) { throw new Error('Jaringan/CORS ke ' + base + ': ' + e.message); }
    const j = await r.json().catch(() => ({ ok: false }));
    if (!j.ok && !j.bio) j.error = `HTTP ${r.status}: ${j.error || 'ditolak'}`;
    return j;
  }
  function ui(html, actions) {
    box.innerHTML = '<div class="adm-head">' + window.ADM_ICON + '<b>Admin Vault</b><button id="admClose">Tutup</button></div>' + html + '<p id="admMsg"></p>';
    box.querySelector('#admClose').onclick = () => box.close();
    for (const id in actions) box.querySelector('#' + id).onclick = () => actions[id]().catch((e) => msg('Gagal: ' + (e.name || 'Error') + ' - ' + (e.message || e)));
  }
  const msg = (t) => { box.querySelector('#admMsg').textContent = t; };
  const val = (id) => box.querySelector('#' + id).value;
  const form = '<input id="admPass" type="password" placeholder="Passphrase (min. 12)"><br>';
  const codeInput = '<input id="admCode" autocomplete="one-time-code" placeholder="Kode authenticator / recovery"><button id="admGo">Masuk</button>';
  const enc = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const dec = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const ids = (list) => (list || []).map((c) => ({ ...c, id: dec(c.id) }));
  const bridge = () => window.BukuKasNativeBridge?.hasBiometric?.() ? window.BukuKasNativeBridge : null;
  async function native(mode, params) {
    const r = await bridge().biometricWebAuthn(mode, { ...params, origin: location.origin }, 'Verifikasi sidik jari', 'Admin Vault');
    if (!r.ok) throw new Error('Sidik jari Android: ' + (r.error || 'gagal') + ' (bisa masuk dengan kode pemulihan)');
    return JSON.parse(r.payload);
  }
  const needWeb = () => { if (!window.PublicKeyCredential) throw new Error('Sidik jari tidak didukung di sini, pakai kode pemulihan'); };
  async function assertion(o) {
    if (bridge()) return native('assert', { challenge: o.challenge, rpId: o.rpId });
    needWeb();
    const c = await navigator.credentials.get({ publicKey: { ...o, challenge: dec(o.challenge), allowCredentials: ids(o.allowCredentials) } });
    return { id: c.id, clientDataJSON: enc(c.response.clientDataJSON), authenticatorData: enc(c.response.authenticatorData), signature: enc(c.response.signature) };
  }
  async function register() {
    const r = await api('bio-options', {});
    if (!r.ok) return msg(r.error);
    const o = r.publicKey;
    if (bridge()) { const p = await native('register', { challenge: o.challenge, rpId: o.rp.id }); const y = await api('bio-register', p); return msg(y.ok ? 'Sidik jari terdaftar' : y.error); }
    needWeb();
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
  async function gpsList() {
    const x = await api('gps-list', {}); if (!x.ok) return msg(x.error);
    const esc = (t) => String(t).replace(/[&<>"]/g, (c) => '&#' + c.charCodeAt(0) + ';');
    ui('<p><b>Akses GPS Anggota</b></p>' + (x.rows.map((m, i) => '<div class="adm-row"><span>' + esc(m.email) + ' · ' + m.status + '</span><span><button data-i="' + i + '" data-s="approved">Setujui</button><button data-i="' + i + '" data-s="rejected">Tolak</button></span></div>').join('') || '<p>Belum ada permintaan.</p>') + '<button id="admBack">Kembali</button>', { admBack: panel });
    box.querySelectorAll('button[data-s]').forEach((b) => { b.onclick = async () => { await api('gps-set', { email: x.rows[+b.dataset.i].email, status: b.dataset.s }); gpsList(); }; });
  }
  async function panel() {
    const r = await api('cctv', {}), g = await api('gps-vis', {});
    if (!r.ok) return login(true);
    ui(`<p class="adm-badge ${r.enabled ? 'on' : 'off'}">CCTV Publik: ${r.enabled ? 'AKTIF' : 'NONAKTIF (Akses Admin Tetap Aktif)'}</p><label class="adm-row">CCTV untuk pengguna biasa<input type="checkbox" class="adm-switch" id="admCctv" ${r.enabled ? 'checked' : ''}></label> <p class="adm-badge ${g.enabled ? 'on' : 'off'}">GPS kendaraan: ${g.enabled ? 'TERLIHAT ANGGOTA' : 'DISEMBUNYIKAN (Admin tetap aktif)'}</p><label class="adm-row">GPS kendaraan untuk anggota lain<input type="checkbox" class="adm-switch" id="admGpsVis" ${g.enabled ? 'checked' : ''}></label><label class="adm-row">Tampilkan CCTV di akun saya<input type="checkbox" class="adm-switch" id="admMine" ${mine() ? 'checked' : ''}></label><button id="admGps">Persetujuan Akses GPS</button> <button id="admOdo">Reset odometer drift</button> <button id="admBio">Daftarkan sidik jari</button> <button id="admSim">Simulasi</button>`, {
      admCctv: async () => { const x = await api('cctv', { enabled: !r.enabled }); if (x.ok) await panel(); else login(true); },
      admGpsVis: async () => { await api('gps-vis', { enabled: !g.enabled }); await panel(); },
      admMine: async () => { localStorage.setItem('adm_cctv_off', mine() ? '1' : '0'); show(mine()); },
      admGps: gpsList,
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
    seen = user = d.user; base = d.base || API; vault = '';
    openers.forEach((b) => b.remove()); openers = [];
    if (box) { box.remove(); box = null; }
    clearInterval(timer);
    const admin = !!user && String(user.email).toLowerCase() === 'tebbyiliansyah29@gmail.com';
    const flags = () => fetch(base + '/api/app-flags').then((r) => r.json()).then((f) => { show(f.canAccessCctv !== false); hideGps(f.gpsVisible === false); }).catch(() => {});
    if (!admin) { window.stopSimulasi?.(); return void flags(); }
    hideGps(false);
    const grant = () => api('access').then((a) => a.ok ? show(mine()) : flags()).catch(flags);   // admin tetap punya akses
    grant(); timer = setInterval(grant, 30 * 60000);
    box = document.createElement('dialog');
    box.className = 'adm-sheet';
    box.addEventListener('change', (e) => { if (e.target.id === 'admCctv') e.target.onclick?.(); });
    document.body.appendChild(box);
    opener(document.body, '🔐', 'position:fixed;top:calc(env(safe-area-inset-top,0px) + 64px);right:8px;z-index:9999;width:44px;height:44px;padding:0;background:Canvas');
    const slot = document.getElementById('adminVaultSlot');
    if (slot) opener(slot, '🔐 Admin Vault (Authenticator & Kontrol)', 'margin:8px 0');
  }
  addEventListener('ck-auth', (e) => onAuth(e.detail));
  onAuth(window.__ckAuth);   // login yang sudah terjadi sebelum skrip ini dimuat
})();
