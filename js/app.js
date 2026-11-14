import { supabase, isConfigured } from './supabase.js';
import { APP_NAME } from './config.js';
import { Call } from './call.js';
import { icon, hydrateIcons } from './icons.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const state = {
  user: null,
  profile: null,
  profiles: new Map(),
  channels: [],
  current: null,     // canal aberto
  view: 'empty',     // 'chat' | 'call' | 'empty'
  call: null,
  callChannel: null,
  lobby: null,
  lobbyReady: false,
  micOn: true,
  deafened: false,
};

// =====================================================================
// Utilidades
// =====================================================================
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function colorFor(id = '') {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `hsl(${h} 50% 45%)`;
}
function avatar(id, name, size = '') {
  const letter = (name || '?').trim().charAt(0).toUpperCase();
  return `<span class="avatar ${size}" style="background:${colorFor(id)}">${esc(letter)}</span>`;
}
function fmtTime(iso) {
  const d = new Date(iso), now = new Date();
  const hm = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return `Hoje às ${hm}`;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Ontem às ${hm}`;
  return `${d.toLocaleDateString('pt-BR')} ${hm}`;
}
function toast(msg, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => el.classList.add('out'), 4500);
  setTimeout(() => el.remove(), 5000);
}
function showScreen(id) {
  $$('.screen').forEach((s) => s.classList.toggle('hidden', s.id !== id));
}
function translateError(err) {
  const m = err?.message || String(err);
  if (/Invalid login credentials/i.test(m)) return 'E-mail ou senha incorretos.';
  if (/Email not confirmed/i.test(m)) return 'Confirme seu e-mail (link enviado na caixa de entrada) antes de entrar.';
  if (/already registered/i.test(m)) return 'Este e-mail já está cadastrado. Use "Entrar".';
  if (/Password should be at least/i.test(m)) return 'A senha precisa ter pelo menos 6 caracteres.';
  if (/rate limit/i.test(m)) return 'Muitas tentativas. Aguarde alguns minutos e tente de novo.';
  return m;
}

// Sons curtos de entrar/sair da chamada (gerados no navegador)
let sfxCtx;
function beep(up = true) {
  if (state.deafened) return;
  try {
    sfxCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    const o = sfxCtx.createOscillator(), g = sfxCtx.createGain(), t = sfxCtx.currentTime;
    o.type = 'sine';
    o.frequency.setValueAtTime(up ? 520 : 700, t);
    o.frequency.linearRampToValueAtTime(up ? 800 : 440, t + 0.14);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.12, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
    o.connect(g).connect(sfxCtx.destination);
    o.start(t); o.stop(t + 0.25);
  } catch { /* sem som */ }
}

// =====================================================================
// Autenticação
// =====================================================================
let authMode = 'login';

function authMsg(text, type = 'info') {
  const el = $('#auth-msg');
  el.textContent = text;
  el.className = `form-msg ${type === 'error' ? 'error' : ''}`;
}

function setAuthMode(mode) {
  authMode = mode;
  $$('#auth-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  $('#username-field').classList.toggle('hidden', mode !== 'signup');
  $('#auth-username').required = mode === 'signup';
  $('#auth-password').autocomplete = mode === 'signup' ? 'new-password' : 'current-password';
  $('#auth-submit').textContent = mode === 'signup' ? 'Criar conta' : 'Entrar';
  $('#auth-msg').classList.add('hidden');
}

async function submitAuth(e) {
  e.preventDefault();
  const email = $('#auth-email').value.trim();
  const password = $('#auth-password').value;
  const username = $('#auth-username').value.trim();
  const btn = $('#auth-submit');
  btn.disabled = true;
  $('#auth-msg').classList.add('hidden');
  try {
    if (authMode === 'login') {
      const { data, error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) throw error;
      await afterLogin(data.session);
    } else {
      if (username.length < 2) throw new Error('Escolha um nome de usuário com pelo menos 2 caracteres.');
      const { data, error } = await supabase.auth.signUp({
        email, password,
        options: { data: { username }, emailRedirectTo: location.origin + location.pathname },
      });
      if (error) throw error;
      if (data.session) {
        await afterLogin(data.session);
      } else {
        setAuthMode('login');
        authMsg('Conta criada! Abra o link de confirmação que enviamos para o seu e-mail e depois faça login.');
      }
    }
  } catch (err) {
    authMsg(translateError(err), 'error');
  } finally {
    btn.disabled = false;
  }
}

async function afterLogin(session) {
  state.user = session.user;
  const { data: profile, error } = await supabase
    .from('profiles').select('*').eq('id', state.user.id).maybeSingle();
  if (error || !profile) {
    showScreen('auth-screen');
    authMsg('Não foi possível carregar seu perfil. O banco já foi configurado com o arquivo supabase/schema.sql?', 'error');
    return;
  }
  state.profile = profile;
  if (profile.status !== 'approved') return showWaiting(profile.status);
  await startApp();
}

let waitTimer;
function showWaiting(status) {
  showScreen('waiting-screen');
  clearInterval(waitTimer);
  const blocked = status === 'blocked';
  $('#waiting-title').textContent = blocked ? 'Acesso bloqueado' : 'Aguardando aprovação';
  $('#waiting-text').textContent = blocked
    ? 'Sua conta foi bloqueada por um administrador.'
    : `Olá, ${state.profile.username}! Sua conta foi criada, mas um administrador precisa liberar o seu acesso. Esta tela atualiza sozinha.`;
  $('#waiting-check').classList.toggle('hidden', blocked);
  $('.waiting-icon').textContent = blocked ? '🚫' : '⏳';
  if (!blocked) waitTimer = setInterval(checkApproval, 10000);
}

async function checkApproval() {
  const { data } = await supabase.from('profiles').select('*').eq('id', state.user.id).maybeSingle();
  if (!data) return;
  state.profile = data;
  if (data.status === 'approved') { clearInterval(waitTimer); await startApp(); }
  else if (data.status === 'blocked') showWaiting('blocked');
}

async function logout() {
  if (state.call) await leaveVoice(false);
  await supabase.auth.signOut();
  location.reload();
}

// =====================================================================
// App principal
// =====================================================================
async function startApp() {
  showScreen('app');
  renderMe();
  applyAdminUI();
  updateMeButtons();
  await Promise.all([loadProfiles(), loadChannels()]);
  await connectLobby();
  const first = state.channels.find((c) => c.kind === 'text');
  if (first) openTextChannel(first); else setView('empty');
}

function renderMe() {
  $('#me-avatar').innerHTML = avatar(state.user.id, state.profile.username);
  $('#me-name').textContent = state.profile.username;
}

function applyAdminUI() {
  const admin = !!state.profile.is_admin;
  $('#btn-admin').classList.toggle('hidden', !admin);
  $$('.add-channel').forEach((b) => b.classList.toggle('hidden', !admin));
  updatePendingBadge();
}

function updatePendingBadge() {
  const n = [...state.profiles.values()].filter((p) => p.status === 'pending').length;
  const badge = $('#pending-badge');
  badge.textContent = n;
  badge.classList.toggle('hidden', !state.profile?.is_admin || n === 0);
}

async function loadProfiles() {
  const { data, error } = await supabase.from('profiles').select('id, username, status, is_admin, created_at');
  if (error) return toast('Erro ao carregar usuários: ' + error.message, 'error');
  state.profiles = new Map(data.map((p) => [p.id, p]));
  renderMembers();
  updatePendingBadge();
}

async function loadChannels() {
  const { data, error } = await supabase.from('channels').select('*')
    .order('position').order('created_at');
  if (error) return toast('Erro ao carregar canais: ' + error.message, 'error');
  state.channels = data;
  renderChannels();
  if (state.current && !data.some((c) => c.id === state.current.id)) {
    if (state.call?.channelId === state.current.id) await leaveVoice(false);
    const first = data.find((c) => c.kind === 'text');
    first ? openTextChannel(first) : setView('empty');
  }
}

// ---------------------------------------------------------------- tempo real
async function connectLobby() {
  await supabase.realtime.setAuth();
  const lobby = supabase.channel('lobby', {
    config: { private: true, presence: { key: crypto.randomUUID() } },
  });
  state.lobby = lobby;
  lobby
    .on('presence', { event: 'sync' }, () => { renderVoiceMembers(); renderMembers(); })
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, ({ new: m }) => {
      if (state.view === 'chat' && state.current?.id === m.channel_id) appendMessage(m, m.user_id === state.user.id);
    })
    .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'messages' }, ({ old }) => {
      if ($(`#messages [data-id="${old.id}"]`)) loadMessages();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'channels' }, () => loadChannels())
    .on('postgres_changes', { event: '*', schema: 'public', table: 'profiles' }, onProfileChange)
    .subscribe((status) => {
      if (status === 'SUBSCRIBED') { state.lobbyReady = true; trackLobby(); }
      else if (status === 'CHANNEL_ERROR') {
        toast('Falha na conexão em tempo real. Confira a configuração do Realtime (README, passo 3).', 'error');
      }
    });
}

function trackLobby() {
  if (!state.lobby || !state.lobbyReady) return;
  state.lobby.track({
    userId: state.user.id,
    name: state.profile.username,
    voice: state.call?.channelId ?? null,
    mic: state.call ? state.call.micOn && !!state.call.micStream : state.micOn,
    screen: !!state.call?.screenStream,
  }).catch(() => {});
}

function onProfileChange({ eventType, new: p, old }) {
  if (eventType === 'DELETE') {
    state.profiles.delete(old.id);
  } else {
    state.profiles.set(p.id, { ...state.profiles.get(p.id), ...p });
    if (p.id === state.user.id) {
      state.profile = { ...state.profile, ...p };
      if (p.status !== 'approved') { toast('Seu acesso foi revogado.', 'error'); setTimeout(logout, 1500); return; }
      renderMe();
      applyAdminUI();
    }
  }
  renderMembers();
  updatePendingBadge();
  if ($('#admin-dialog').open) renderAdmin();
}

// ---------------------------------------------------------------- barra lateral
function renderChannels() {
  const text = $('#text-channels'), voice = $('#voice-channels');
  text.innerHTML = '';
  voice.innerHTML = '';
  const admin = state.profile?.is_admin;
  for (const ch of state.channels) {
    const li = document.createElement('li');
    li.className = 'channel';
    li.dataset.id = ch.id;
    li.innerHTML = `
      <button class="channel-btn">
        ${icon(ch.kind === 'text' ? 'hash' : 'volume')}
        <span class="ch-name"></span>
        ${admin ? `<span class="ch-del" title="Excluir canal">${icon('trash')}</span>` : ''}
      </button>
      ${ch.kind === 'voice' ? '<ul class="voice-members"></ul>' : ''}`;
    li.querySelector('.ch-name').textContent = ch.name;
    li.querySelector('.channel-btn').addEventListener('click', (e) => {
      if (e.target.closest('.ch-del')) return deleteChannel(ch);
      ch.kind === 'text' ? openTextChannel(ch) : joinVoice(ch);
    });
    (ch.kind === 'text' ? text : voice).append(li);
  }
  highlightActive();
  renderVoiceMembers();
}

function highlightActive() {
  $$('.channel').forEach((li) => {
    li.querySelector('.channel-btn').classList.toggle('active', li.dataset.id === state.current?.id && state.view !== 'empty');
  });
}

function renderVoiceMembers() {
  const ps = state.lobby?.presenceState() || {};
  const byChannel = {};
  for (const metas of Object.values(ps)) {
    for (const m of metas) if (m.voice) (byChannel[m.voice] ||= []).push(m);
  }
  for (const li of $$('#voice-channels .channel')) {
    const ul = li.querySelector('.voice-members');
    ul.innerHTML = (byChannel[li.dataset.id] || []).map((m) => `
      <li>${avatar(m.userId, m.name, 'xs')}<span class="vm-name">${esc(m.name)}</span>
        ${m.mic === false ? icon('mic-off') : ''}${m.screen ? '<span class="live">AO VIVO</span>' : ''}</li>`).join('');
  }
}

function renderMembers() {
  const online = new Set();
  for (const metas of Object.values(state.lobby?.presenceState() || {})) for (const m of metas) online.add(m.userId);
  const people = [...state.profiles.values()]
    .filter((p) => p.status === 'approved')
    .sort((a, b) => a.username.localeCompare(b.username, 'pt-BR'));
  const on = people.filter((p) => online.has(p.id));
  const off = people.filter((p) => !online.has(p.id));
  const item = (p, cls) => `<li class="member ${cls}">${avatar(p.id, p.username, 'sm')}<span>${esc(p.username)}</span>${p.is_admin ? '<span class="tag">admin</span>' : ''}</li>`;
  $('#online-count').textContent = on.length;
  $('#offline-count').textContent = off.length;
  $('#members-online').innerHTML = on.map((p) => item(p, '')).join('');
  $('#members-offline').innerHTML = off.map((p) => item(p, 'offline')).join('');
}

function setView(view) {
  state.view = view;
  $('#chat-view').classList.toggle('hidden', view !== 'chat');
  $('#call-view').classList.toggle('hidden', view !== 'call');
  $('#empty-view').classList.toggle('hidden', view !== 'empty');
  if (view === 'empty') $('#header-title').innerHTML = '';
  highlightActive();
  document.body.classList.remove('nav-open');
}

// ---------------------------------------------------------------- chat
async function openTextChannel(ch) {
  state.current = ch;
  setView('chat');
  $('#header-title').innerHTML = `${icon('hash')}<span>${esc(ch.name)}</span>`;
  $('#message-input').placeholder = `Conversar em #${ch.name}`;
  await loadMessages();
  $('#message-input').focus();
}

async function loadMessages() {
  const ch = state.current;
  if (!ch || ch.kind !== 'text') return;
  const list = $('#messages');
  if (!list.children.length) list.innerHTML = '<div class="chat-empty muted">Carregando…</div>';
  const { data, error } = await supabase.from('messages').select('*')
    .eq('channel_id', ch.id).order('created_at', { ascending: false }).limit(100);
  if (state.current?.id !== ch.id) return;
  if (error) { list.innerHTML = `<div class="chat-empty">Erro: ${esc(error.message)}</div>`; return; }
  list.innerHTML = '';
  if (!data.length) {
    list.innerHTML = `<div class="chat-empty"><h2>Bem-vindo(a) a #${esc(ch.name)}!</h2><p class="muted">Este é o começo do canal.</p></div>`;
  }
  data.reverse().forEach((m) => appendMessage(m, false));
  list.scrollTop = list.scrollHeight;
}

function appendMessage(m, forceScroll = true) {
  const list = $('#messages');
  if (list.querySelector(`[data-id="${m.id}"]`)) return;
  list.querySelector('.chat-empty')?.remove();
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 120;
  const last = list.lastElementChild;
  const grouped = last?.dataset.user === m.user_id &&
    new Date(m.created_at) - new Date(last.dataset.time) < 5 * 60 * 1000;
  const author = state.profiles.get(m.user_id)?.username || 'Usuário';
  const canDelete = m.user_id === state.user.id || state.profile.is_admin;

  const el = document.createElement('div');
  el.className = 'message' + (grouped ? ' grouped' : '');
  el.dataset.id = m.id;
  el.dataset.user = m.user_id;
  el.dataset.time = m.created_at;
  const hm = new Date(m.created_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  el.innerHTML = (grouped
    ? `<span class="msg-time-hover">${hm}</span>`
    : avatar(m.user_id, author)) +
    `<div class="msg-body">
      ${grouped ? '' : `<div class="msg-head"><span class="msg-author">${esc(author)}</span><span class="msg-time">${fmtTime(m.created_at)}</span></div>`}
      <div class="msg-text"></div>
    </div>
    ${canDelete ? `<button class="msg-del" title="Apagar mensagem">${icon('trash')}</button>` : ''}`;
  el.querySelector('.msg-text').textContent = m.content;
  el.querySelector('.msg-del')?.addEventListener('click', async () => {
    const { error } = await supabase.from('messages').delete().eq('id', m.id);
    if (error) toast('Não foi possível apagar: ' + error.message, 'error');
    else loadMessages();
  });
  list.append(el);
  if (forceScroll || atBottom) list.scrollTop = list.scrollHeight;
}

async function sendMessage(e) {
  e.preventDefault();
  const input = $('#message-input');
  const content = input.value.trim();
  if (!content || state.current?.kind !== 'text') return;
  input.value = '';
  autoGrow();
  const { data, error } = await supabase.from('messages')
    .insert({ channel_id: state.current.id, user_id: state.user.id, content })
    .select().single();
  if (error) {
    toast('Erro ao enviar: ' + error.message, 'error');
    input.value = content;
    return;
  }
  appendMessage(data, true);
}

function autoGrow() {
  const t = $('#message-input');
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight, 200) + 'px';
}

// ---------------------------------------------------------------- canais (admin)
function openChannelDialog(kind) {
  $('#channel-kind').value = kind;
  $('#channel-dialog-title').textContent = kind === 'text' ? 'Criar canal de texto' : 'Criar canal de voz';
  $('#channel-name').value = '';
  $('#channel-dialog').showModal();
}

async function createChannel(e) {
  e.preventDefault();
  const kind = $('#channel-kind').value;
  let name = $('#channel-name').value.trim();
  if (kind === 'text') name = name.toLowerCase().replace(/\s+/g, '-');
  if (!name) return;
  const { error } = await supabase.from('channels').insert({ name, kind, created_by: state.user.id });
  if (error) return toast('Erro ao criar canal: ' + error.message, 'error');
  $('#channel-dialog').close();
  loadChannels();
}

async function deleteChannel(ch) {
  if (!confirm(`Excluir o canal "${ch.name}"?${ch.kind === 'text' ? ' Todas as mensagens serão apagadas.' : ''}`)) return;
  const { error } = await supabase.from('channels').delete().eq('id', ch.id);
  if (error) return toast('Erro ao excluir: ' + error.message, 'error');
  loadChannels();
}

// ---------------------------------------------------------------- painel admin
async function openAdmin() {
  $('#admin-dialog').showModal();
  $('#admin-list').innerHTML = '<p class="muted">Carregando…</p>';
  await renderAdmin();
}

async function renderAdmin() {
  const box = $('#admin-list');
  const { data, error } = await supabase.rpc('admin_list_users');
  if (error) { box.innerHTML = `<p class="form-msg error">${esc(error.message)}</p>`; return; }
  const pending = data.filter((u) => u.status === 'pending').length;
  $('#admin-summary').textContent = `${data.length} usuário(s) · ${pending} aguardando liberação`;
  const label = { pending: 'Pendente', approved: 'Liberado', blocked: 'Bloqueado' };
  box.innerHTML = data.map((u) => `
    <div class="admin-row" data-id="${u.id}">
      ${avatar(u.id, u.username)}
      <div class="admin-user">
        <strong>${esc(u.username)} ${u.is_admin ? '<span class="tag">admin</span>' : ''}</strong>
        <small>${esc(u.email)} · desde ${new Date(u.created_at).toLocaleDateString('pt-BR')}</small>
      </div>
      <span class="status ${u.status}">${label[u.status]}</span>
      <div class="admin-actions">${adminActions(u)}</div>
    </div>`).join('') || '<p class="muted">Nenhum usuário.</p>';
}

function adminActions(u) {
  if (u.id === state.user.id) return '<small class="muted">você</small>';
  const b = (act, text, cls = '') => `<button class="btn small ${cls}" data-act="${act}">${text}</button>`;
  let h = '';
  if (u.status !== 'approved') h += b('approve', 'Liberar', 'primary');
  if (u.status !== 'blocked') h += b('block', 'Bloquear', 'danger');
  if (u.status === 'approved') h += u.is_admin ? b('unadmin', 'Tirar admin') : b('admin', 'Tornar admin');
  return h;
}

async function onAdminClick(e) {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const id = btn.closest('.admin-row').dataset.id;
  const patch = {
    approve: { status: 'approved' },
    block: { status: 'blocked', is_admin: false },
    admin: { is_admin: true },
    unadmin: { is_admin: false },
  }[btn.dataset.act];
  btn.disabled = true;
  const { error } = await supabase.from('profiles').update(patch).eq('id', id);
  if (error) toast('Erro: ' + error.message, 'error');
  else if (btn.dataset.act === 'approve') toast('Usuário liberado!');
  await Promise.all([renderAdmin(), loadProfiles()]);
}

// =====================================================================
// Chamadas
// =====================================================================
async function joinVoice(ch) {
  if (state.call?.channelId === ch.id) { openCallView(ch); return; }
  if (state.call) await leaveVoice(false);

  const call = new Call({
    channelId: ch.id,
    user: { id: state.user.id, name: state.profile.username },
    micOn: state.micOn,
    onUpdate: renderCall,
    onError: (m) => toast(m, 'error'),
    onPeerJoin: () => beep(true),
    onPeerLeave: () => beep(false),
  });
  call.setDeafened(state.deafened);
  state.call = call;
  state.callChannel = ch;
  openCallView(ch);
  updateVoiceBar();
  try {
    await call.join();
  } catch (e) {
    toast('Não foi possível entrar na chamada: ' + (e?.message || e), 'error');
    await leaveVoice();
    return;
  }
  if (state.call !== call) return;
  beep(true);
  state.micOn = call.micOn;
  updateMeButtons();
  updateVoiceBar();
  trackLobby();
}

async function leaveVoice(goBack = true) {
  const call = state.call;
  if (!call) return;
  state.call = null;
  state.callChannel = null;
  await call.leave();
  $('#call-grid').innerHTML = '';
  tiles.clear();
  updateVoiceBar();
  trackLobby();
  beep(false);
  if (goBack && state.view === 'call') {
    const first = state.channels.find((c) => c.kind === 'text');
    first ? openTextChannel(first) : setView('empty');
  }
}

function openCallView(ch) {
  state.current = ch;
  setView('call');
  $('#header-title').innerHTML = `${icon('volume')}<span>${esc(ch.name)}</span>`;
  renderCall();
}

function updateVoiceBar() {
  const inCall = !!state.call;
  $('#voice-bar').classList.toggle('hidden', !inCall);
  $('#voice-channel-name').textContent = state.callChannel?.name || '';
  $('#me-status').textContent = inCall ? `Em chamada · ${state.callChannel?.name}` : 'Online';
}

function setBtn(sel, ic, cls, title, base) {
  const b = $(sel);
  const key = ic + '|' + cls;
  if (b.dataset.key !== key) {
    b.innerHTML = icon(ic);
    b.className = `${base} ${cls}`.trim();
    b.dataset.key = key;
  }
  b.title = title;
}

function updateMeButtons() {
  const micOn = state.call ? state.call.micOn && !!state.call.micStream : state.micOn;
  setBtn('#btn-mic', micOn ? 'mic' : 'mic-off', micOn ? '' : 'off', micOn ? 'Silenciar microfone' : 'Ativar microfone', 'icon-btn');
  setBtn('#btn-deafen', state.deafened ? 'headphones-off' : 'headphones', state.deafened ? 'off' : '',
    state.deafened ? 'Ativar áudio' : 'Desativar áudio', 'icon-btn');
}

function updateCallControls() {
  const c = state.call;
  if (!c) return;
  const mic = c.micOn && !!c.micStream;
  setBtn('#cc-mic', mic ? 'mic' : 'mic-off', mic ? '' : 'off', mic ? 'Silenciar' : 'Ativar microfone', 'ctrl');
  setBtn('#cc-cam', c.camStream ? 'video' : 'video-off', c.camStream ? 'on' : '', c.camStream ? 'Desligar câmera' : 'Ligar câmera', 'ctrl');
  setBtn('#cc-screen', 'screen', c.screenStream ? 'on' : '', c.screenStream ? 'Parar de compartilhar' : 'Compartilhar tela', 'ctrl');
}

async function toggleMic() {
  if (state.call) {
    await state.call.toggleMic();
    state.micOn = state.call.micOn;
  } else {
    state.micOn = !state.micOn;
  }
  updateMeButtons();
  trackLobby();
}

function toggleDeafen() {
  state.deafened = !state.deafened;
  state.call?.setDeafened(state.deafened);
  updateMeButtons();
}

// ---------------------------------------------------------------- grade de vídeo
const tiles = new Map();
let lastLobbyKey = '';

function renderCall() {
  const c = state.call;
  if (!c) return;
  updateCallControls();
  updateMeButtons();
  // mantém a barra lateral (quem está na sala) sincronizada
  const lobbyKey = `${c.micOn}|${!!c.micStream}|${!!c.screenStream}`;
  if (lobbyKey !== lastLobbyKey) { lastLobbyKey = lobbyKey; trackLobby(); }
  if (state.view !== 'call') return;

  const grid = $('#call-grid');
  const parts = c.participants();
  const wanted = [];
  for (const p of parts) if (p.screen) wanted.push({ key: `${p.id}:screen`, p, kind: 'screen', stream: p.screen });
  for (const p of parts) wanted.push({ key: `${p.id}:user`, p, kind: 'user', stream: p.cam });

  const keys = new Set(wanted.map((w) => w.key));
  for (const [k, el] of tiles) if (!keys.has(k)) { el.remove(); tiles.delete(k); }

  wanted.forEach((w, i) => {
    let el = tiles.get(w.key);
    if (!el) { el = createTile(w.kind); tiles.set(w.key, el); }
    updateTile(el, w);
    if (grid.children[i] !== el) {
      grid.insertBefore(el, grid.children[i] || null);
      const v = el.querySelector('video');
      if (v.srcObject) v.play().catch(() => {});
    }
  });
  grid.classList.toggle('has-screen', wanted.some((w) => w.kind === 'screen'));
  grid.dataset.count = wanted.length;
}

function createTile(kind) {
  const el = document.createElement('div');
  el.className = `tile ${kind}`;
  el.innerHTML = `
    <video autoplay playsinline muted></video>
    <div class="tile-avatar"></div>
    <div class="tile-label"><span class="tile-mic"></span><span class="tile-name"></span><span class="tile-state"></span></div>
    <button class="tile-full" title="Tela cheia">${icon('maximize')}</button>`;
  const full = () => (document.fullscreenElement ? document.exitFullscreen() : el.requestFullscreen?.());
  el.querySelector('.tile-full').addEventListener('click', full);
  el.addEventListener('dblclick', full);
  return el;
}

function updateTile(el, { p, kind, stream }) {
  const video = el.querySelector('video');
  if (video.srcObject !== (stream || null)) {
    video.srcObject = stream || null;
    if (stream) video.play().catch(() => {});
  }
  el.classList.toggle('has-video', !!stream);
  el.classList.toggle('mirror', kind === 'user' && p.isLocal);
  el.classList.toggle('speaking', kind === 'user' && p.speaking);

  const av = el.querySelector('.tile-avatar');
  if (av.dataset.uid !== p.userId) { av.innerHTML = avatar(p.userId, p.name, 'xl'); av.dataset.uid = p.userId; }

  const you = p.isLocal ? ' (você)' : '';
  el.querySelector('.tile-name').textContent = kind === 'screen' ? `Tela de ${p.name}${you}` : `${p.name}${you}`;

  const mic = el.querySelector('.tile-mic');
  const micHtml = kind === 'user' && !p.mic ? icon('mic-off') : '';
  if (mic.dataset.v !== String(!!micHtml)) { mic.innerHTML = micHtml; mic.dataset.v = String(!!micHtml); }

  el.querySelector('.tile-state').textContent = p.isLocal ? '' : ({
    new: 'conectando…', connecting: 'conectando…', disconnected: 'reconectando…', failed: 'sem conexão',
  }[p.connState] || '');
}

// =====================================================================
// Eventos da interface
// =====================================================================
function bindUI() {
  $('#auth-tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-mode]');
    if (b) setAuthMode(b.dataset.mode);
  });
  $('#auth-form').addEventListener('submit', submitAuth);
  $('#waiting-check').addEventListener('click', checkApproval);
  $('#waiting-logout').addEventListener('click', logout);

  $('#btn-logout').addEventListener('click', () => { if (confirm('Sair da sua conta?')) logout(); });
  $('#btn-mic').addEventListener('click', toggleMic);
  $('#btn-deafen').addEventListener('click', toggleDeafen);
  $('#btn-admin').addEventListener('click', openAdmin);
  $('#btn-menu').addEventListener('click', () => document.body.classList.toggle('nav-open'));
  $('#me-info').addEventListener('click', renameMe);

  $$('.add-channel').forEach((b) => b.addEventListener('click', () => openChannelDialog(b.dataset.kind)));
  $('#channel-form').addEventListener('submit', createChannel);
  $$('dialog [data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));
  $('#admin-list').addEventListener('click', onAdminClick);

  $('#message-form').addEventListener('submit', sendMessage);
  $('#message-input').addEventListener('input', autoGrow);
  $('#message-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#message-form').requestSubmit(); }
  });

  $('#cc-mic').addEventListener('click', toggleMic);
  $('#cc-cam').addEventListener('click', () => state.call?.toggleCam());
  $('#cc-screen').addEventListener('click', () => state.call?.toggleScreen());
  $('#cc-leave').addEventListener('click', () => leaveVoice());
  $('#vb-leave').addEventListener('click', () => leaveVoice());

  window.addEventListener('beforeunload', () => { state.call?.leave(); });
}

async function renameMe() {
  const name = prompt('Seu nome de usuário:', state.profile.username)?.trim();
  if (!name || name === state.profile.username) return;
  if (name.length < 2 || name.length > 32) return toast('O nome precisa ter entre 2 e 32 caracteres.', 'error');
  const { error } = await supabase.from('profiles').update({ username: name }).eq('id', state.user.id);
  if (error) return toast('Erro: ' + error.message, 'error');
  state.profile.username = name;
  renderMe();
  trackLobby();
  toast('Nome atualizado!');
}

// =====================================================================
// Início
// =====================================================================
async function init() {
  document.title = APP_NAME;
  $$('.app-name').forEach((e) => { e.textContent = APP_NAME; });
  $$('.brand-logo').forEach((e) => { e.textContent = APP_NAME.charAt(0).toUpperCase(); });
  hydrateIcons();
  bindUI();

  if (!isConfigured) {
    showScreen('auth-screen');
    authMsg('Falta configurar: preencha SUPABASE_URL e SUPABASE_ANON_KEY no arquivo js/config.js (veja o README).', 'error');
    $('#auth-submit').disabled = true;
    return;
  }

  try {
    const { data: { session } } = await supabase.auth.getSession();
    if (session) await afterLogin(session);
    else showScreen('auth-screen');
  } catch (e) {
    showScreen('auth-screen');
    authMsg('Erro ao conectar ao Supabase: ' + (e?.message || e), 'error');
  }
}

init();
