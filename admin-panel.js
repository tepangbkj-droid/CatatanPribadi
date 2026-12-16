// Panel Admin (hanya dibuat di DOM bila server mengakui admin) + saklar CCTV senyap.
(function () {
  let user = null, base = '', vault = '', box = null;
  const css = document.createElement('style');
  css.textContent = '#cctvForm,#cctvList,[data-mk="cctv"],[data-mk="pub"],[data-mk="add"],[data-locact^="cctv"]{display:none!important}';
  const show = (on) => on ? css.remove() : document.head.appendChild(css);
  async function api(path, body) {
    const r = await fetch(base + '/api/admin/' + path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + await user.getIdToken(), 'Content-Type': 'application/json', 'X-Admin-Vault-Token': vault }, body: body && JSON.stringify(body) });
    return r.json();
  }
  function ui(html, actions) {
    box.innerHTML = '<summary>🔐 Admin</summary>' + html + '<p id="admMsg"></p>';
    for (const id in actions) box.querySelector('#' + id).onclick = () => actions[id]().catch(() => msg('Gagal terhubung'));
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
    ui(`<p>CCTV: ${r.enabled ? 'AKTIF' : 'NONAKTIF'}</p><button id="admCctv">${r.enabled ? 'Matikan' : 'Nyalakan'}</button> <button id="admOdo">Reset odometer drift</button> <button id="admBio">Daftarkan sidik jari</button> <button id="admSim">Simulasi</button>`, {
      admCctv: async () => { const x = await api('cctv', { enabled: !r.enabled }); if (x.ok) { show(x.enabled); await panel(); } else login(true); },
      admBio: register,
      admSim: async () => { const x = await api('trips', {}); if (x.ok) await window.openSimulasi(x.trips); else login(true); },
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
  addEventListener('ck-auth', async (e) => {
    user = e.detail.user; base = e.detail.base; vault = '';
    if (box) { box.remove(); box = null; }
    if (!base) return;
    try { show((await (await fetch(base + '/api/app-flags')).json()).cctv !== false); } catch (x) {}
    if (!user || String(user.email).toLowerCase() !== 'tebbyiliansyah29@gmail.com') return;
    const s = await api('status').catch(() => null);
    if (!s || !s.ok) return;
    box = document.createElement('details');
    box.style.cssText = 'position:fixed;right:8px;bottom:90px;z-index:9999;max-width:88vw;padding:8px;border-radius:10px;background:Canvas;color:CanvasText;border:1px solid gray';
    document.body.appendChild(box); login(s.setup);
  });
})();
