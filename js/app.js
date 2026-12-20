import { supabase, isConfigured } from './supabase.js';
import { APP_NAME, SUPABASE_URL } from './config.js';
import { Call, SCREEN_QUALITY } from './call.js';
import { icon, hydrateIcons } from './icons.js';
import { renderMarkdown, isEmojiOnly } from './markdown.js';
import { buildEmojiPicker, QUICK_REACTIONS } from './emoji.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const BUCKET = 'uploads';
const PUBLIC_PREFIX = `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/`;
const MAX_FILE = 10 * 1024 * 1024;   // igual ao limite do bucket no schema.sql
const PAGE = 50;                      // mensagens por página
const IDLE_MS = 10 * 60 * 1000;       // fica "Ausente" depois de 10 min parado

const STATUS_LABEL = {
  online: 'Disponível', idle: 'Ausente', dnd: 'Não perturbe', invisible: 'Invisível', offline: 'Offline',
};
const STATUS_HINT = {
  online: '', idle: '', dnd: 'Você não vai receber notificações', invisible: 'Você aparece offline, mas pode usar tudo normalmente',
};

const state = {
  user: null,
  profile: null,
  profiles: new Map(),
  channels: [],
  dmPartner: new Map(), // canal de DM -> id da outra pessoa
  unread: new Map(),    // canal -> { count, mentions }
  current: null,     // canal aberto
  view: 'empty',     // 'chat' | 'call' | 'empty'
  msgs: [],          // mensagens carregadas do canal aberto (mais antigas primeiro)
  refs: new Map(),   // mensagens respondidas que não estão carregadas (null = apagada)
  hasMore: false,
  loading: false,
  loadingOlder: false,
  stick: true,       // a lista está "grudada" no fim?
  replyTo: null,
  editingId: null,
  editDraft: '',
  pending: [],       // anexos esperando envio
  sending: false,
  typing: new Map(), // userId -> { channelId, until }
  autoIdle: false,
  call: null,
  callChannel: null,
  lobby: null,
  lobbyReady: false,
  micOn: true,
  deafened: false,
  micBeforeDeaf: true, // ao desensurdecer, o microfone volta como estava (igual ao Discord)
  focusKey: null,      // quadro em destaque na chamada (null = automático, 'grid' = grade)
};

// Preferências deste navegador
const PREFS_KEY = 'resenha:prefs';
const prefs = {
  notify: false, sounds: true, micId: '', outId: '', noise: true, echo: true, volumes: {}, hideMembers: false,
  ptt: false, pttKey: 'Backquote', pttLabel: "'", screenQuality: '1080p30',
  ...(() => { try { return JSON.parse(localStorage.getItem(PREFS_KEY)) || {}; } catch { return {}; } })(),
};
function savePrefs() {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* sem armazenamento */ }
}

// =====================================================================
// Utilidades
// =====================================================================
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Só aceita arquivos do nosso próprio bucket (evita links maliciosos em anexos/fotos)
const safeUrl = (u) => typeof u === 'string' && u.startsWith(PUBLIC_PREFIX) && !/["'<>\s]/.test(u);

function colorFor(id = '') {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `hsl(${h} 50% 45%)`;
}
function profileOf(id) {
  return state.profiles.get(id) || (id === state.user?.id ? state.profile : null);
}
function nameOf(id) {
  return profileOf(id)?.username || 'Usuário';
}
function avatar(id, name, size = '', status = null) {
  const p = profileOf(id);
  const letter = (name || '?').trim().charAt(0).toUpperCase();
  const inner = safeUrl(p?.avatar_url) ? `<img src="${esc(p.avatar_url)}" alt="" loading="lazy">` : esc(letter);
  const dot = status ? `<i class="status-dot ${status}"></i>` : '';
  return `<span class="avatar ${size}" style="background:${colorFor(id)}">${inner}${dot}</span>`;
}
function fmtTime(iso) {
  const d = new Date(iso), now = new Date();
  const hm = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return `Hoje às ${hm}`;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Ontem às ${hm}`;
  return `${d.toLocaleDateString('pt-BR')} ${hm}`;
}
const fmtFull = (iso) => new Date(iso).toLocaleString('pt-BR', { dateStyle: 'full', timeStyle: 'short' });
const sameDay = (a, b) => new Date(a.created_at).toDateString() === new Date(b.created_at).toDateString();
function fmtSize(n = 0) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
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
  if (/Bucket not found/i.test(m)) return 'Envio de arquivos não configurado: rode o supabase/schema.sql de novo.';
  if (/exceeded the maximum allowed size|Payload too large/i.test(m)) return 'Arquivo grande demais (máximo 10 MB).';
  return m;
}
function autoGrowEl(t, max = 200) {
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight, max) + 'px';
}
const isTextLike = (ch) => ch && (ch.kind === 'text' || ch.kind === 'dm');

// Sons curtos gerados no navegador
let sfxCtx;
function sfx(kind) {
  if (state.deafened || !prefs.sounds) return;
  try {
    sfxCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    const notes = { join: [[520, 800]], leave: [[700, 440]], ping: [[880, 880], [1320, 1320]] }[kind] || [[600, 600]];
    notes.forEach(([from, to], i) => {
      const o = sfxCtx.createOscillator(), g = sfxCtx.createGain(), t = sfxCtx.currentTime + i * 0.09;
      o.type = 'sine';
      o.frequency.setValueAtTime(from, t);
      o.frequency.linearRampToValueAtTime(to, t + 0.14);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(kind === 'ping' ? 0.08 : 0.12, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
      o.connect(g).connect(sfxCtx.destination);
      o.start(t); o.stop(t + 0.25);
    });
  } catch { /* sem som */ }
}
const beep = (up = true) => sfx(up ? 'join' : 'leave');

// ---------------------------------------------------------------- popovers
let popEl = null, popCleanup = null;
function openPopover(content, anchor, { placement = 'top' } = {}) {
  closePopover();
  const pop = document.createElement('div');
  pop.className = 'popover';
  pop.append(content);
  document.body.append(pop);
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth, h = pop.offsetHeight;
  let left, top;
  if (placement === 'side') {
    left = r.right + 8 + w < innerWidth ? r.right + 8 : r.left - w - 8;
    top = r.top;
  } else {
    left = r.right - w;
    top = r.top - h - 8 >= 8 ? r.top - h - 8 : r.bottom + 8;
  }
  pop.style.left = Math.max(8, Math.min(left, innerWidth - w - 8)) + 'px';
  pop.style.top = Math.max(8, Math.min(top, innerHeight - h - 8)) + 'px';

  const onDown = (e) => { if (!pop.contains(e.target) && !anchor.contains(e.target)) closePopover(); };
  const onKey = (e) => { if (e.key === 'Escape') closePopover(); };
  const timer = setTimeout(() => document.addEventListener('pointerdown', onDown), 0);
  document.addEventListener('keydown', onKey);
  popEl = pop;
  popCleanup = () => {
    clearTimeout(timer);
    document.removeEventListener('pointerdown', onDown);
    document.removeEventListener('keydown', onKey);
  };
  return pop;
}
function closePopover() {
  popCleanup?.();
  popEl?.remove();
  popEl = popCleanup = null;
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
      const invite = pendingInvite();
      const { data, error } = await supabase.auth.signUp({
        email, password,
        options: {
          data: invite ? { username, invite } : { username },
          emailRedirectTo: location.origin + location.pathname,
        },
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
  if (profile.status === 'pending' && pendingInvite()) await redeemInvite(pendingInvite());
  if (state.profile.status !== 'approved') return showWaiting(state.profile.status);
  setPendingInvite(null);
  await startApp();
}

// =====================================================================
// Convites
// =====================================================================
const INVITE_KEY = 'resenha:invite';
const inviteUrl = (code) => `${location.origin}${location.pathname}?invite=${code}`;
// aceita o link inteiro ou só o código
const parseInvite = (text = '') => String(text).trim().match(/(?:invite=)?([a-z0-9]{6,16})\/?$/i)?.[1].toLowerCase() || null;

function pendingInvite() {
  try { return localStorage.getItem(INVITE_KEY); } catch { return null; }
}
function setPendingInvite(code) {
  try { code ? localStorage.setItem(INVITE_KEY, code) : localStorage.removeItem(INVITE_KEY); } catch { /* sem armazenamento */ }
}

// Guarda o convite do link (?invite=...) e limpa a barra de endereço
function captureInviteFromUrl() {
  const url = new URL(location.href);
  const code = parseInvite(url.searchParams.get('invite') || '');
  if (!code) return;
  setPendingInvite(code);
  url.searchParams.delete('invite');
  history.replaceState(null, '', url.pathname + url.search + url.hash);
}

async function showInviteBanner() {
  const code = pendingInvite();
  const box = $('#invite-banner');
  if (!code) return box.classList.add('hidden');
  const { data, error } = await supabase.rpc('invite_info', { c: code });
  const info = data?.[0];
  if (error || !info?.valid) {
    setPendingInvite(null);
    box.className = 'invite-banner error';
    box.textContent = 'Este convite expirou ou não é válido. Peça um link novo para quem te convidou.';
    return;
  }
  const pic = typeof info.inviter_avatar === 'string' && info.inviter_avatar.startsWith(PUBLIC_PREFIX)
    ? `<img src="${esc(info.inviter_avatar)}" alt="">` : esc(info.inviter.charAt(0).toUpperCase());
  box.className = 'invite-banner';
  box.innerHTML = `<span class="avatar">${pic}</span>
    <div><small>${esc(info.inviter)} te convidou para entrar no</small><strong>${esc(APP_NAME)}</strong></div>`;
  setAuthMode('signup');
}

// Conta "aguardando aprovação" + convite válido = liberada na hora
async function redeemInvite(code) {
  const { data, error } = await supabase.rpc('redeem_invite', { c: code });
  if (error || !data) {
    setPendingInvite(null);
    return false;
  }
  setPendingInvite(null);
  const { data: fresh } = await supabase.from('profiles').select('*').eq('id', state.user.id).maybeSingle();
  if (fresh) state.profile = fresh;
  return true;
}

async function useInviteFromWaiting(e) {
  e.preventDefault();
  const code = parseInvite($('#waiting-invite-input').value);
  if (!code) return toast('Cole o link do convite (ou só o código).', 'error');
  if (!(await redeemInvite(code)) || state.profile.status !== 'approved') {
    return toast('Convite inválido, expirado ou já usado o máximo de vezes.', 'error');
  }
  clearInterval(waitTimer);
  toast('Convite aceito. Bem-vindo!');
  await startApp();
}

async function openInviteDialog() {
  $('#invite-dialog').showModal();
  await createInvite();
}

async function createInvite() {
  const input = $('#invite-link');
  input.value = '';
  input.placeholder = 'Gerando link…';
  const hours = $('#invite-hours').value;
  const uses = $('#invite-uses').value;
  const { data, error } = await supabase.rpc('create_invite', {
    hours: hours ? Number(hours) : null,
    max_uses: uses ? Number(uses) : null,
  });
  if (error) {
    input.placeholder = 'Não foi possível gerar o link';
    if (/create_invite|function/i.test(error.message)) {
      toast('Banco desatualizado: rode o supabase/schema.sql de novo no Supabase para liberar os convites.', 'error');
    } else toast('Erro: ' + error.message, 'error');
    return;
  }
  input.value = inviteUrl(data);
  renderInvites();
}

async function copyInvite() {
  const link = $('#invite-link').value;
  if (!link) return;
  try { await navigator.clipboard.writeText(link); } catch {
    $('#invite-link').select();
    document.execCommand?.('copy');
  }
  const b = $('#invite-copy');
  b.textContent = 'Copiado!';
  b.classList.add('ok');
  setTimeout(() => { b.textContent = 'Copiar'; b.classList.remove('ok'); }, 1500);
}

function timeLeft(iso) {
  if (!iso) return 'nunca expira';
  const ms = new Date(iso) - Date.now();
  const h = Math.round(ms / 3600000);
  if (h >= 48) return `expira em ${Math.round(h / 24)} dias`;
  if (h >= 1) return `expira em ${h} h`;
  return `expira em ${Math.max(1, Math.round(ms / 60000))} min`;
}

async function renderInvites() {
  const box = $('#invite-list');
  const { data, error } = await supabase.from('invites')
    .select('code, created_by, max_uses, uses, expires_at, created_at')
    .order('created_at', { ascending: false }).limit(50);
  if (error) { box.innerHTML = `<p class="muted small">${esc(error.message)}</p>`; return; }
  const now = Date.now();
  const live = data.filter((i) => (!i.expires_at || new Date(i.expires_at) > now) && (i.max_uses == null || i.uses < i.max_uses));
  box.innerHTML = live.map((i) => `
    <div class="invite-row" data-code="${esc(i.code)}">
      <code>${esc(i.code)}</code>
      <small class="muted">${i.created_by !== state.user.id ? `de ${esc(nameOf(i.created_by))} · ` : ''}${i.uses}${i.max_uses ? `/${i.max_uses}` : ''} uso(s) · ${timeLeft(i.expires_at)}</small>
      <button class="btn ghost small" data-act="copy">Copiar</button>
      <button class="btn danger small" data-act="revoke">Revogar</button>
    </div>`).join('') || '<p class="muted small">Nenhum convite ativo.</p>';
}

async function onInviteListClick(e) {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const code = b.closest('.invite-row').dataset.code;
  if (b.dataset.act === 'copy') {
    navigator.clipboard?.writeText(inviteUrl(code)).then(() => toast('Link copiado!')).catch(() => {});
    return;
  }
  b.disabled = true;
  const { error } = await supabase.from('invites').delete().eq('code', code);
  if (error) toast('Erro: ' + error.message, 'error');
  if ($('#invite-link').value.endsWith(code)) $('#invite-link').value = '';
  renderInvites();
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
  $('#waiting-invite').classList.toggle('hidden', blocked);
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
  document.body.classList.toggle('hide-members', !!prefs.hideMembers);
  renderMe();
  applyAdminUI();
  updateMeButtons();
  await Promise.all([loadProfiles(), loadChannels(), loadUnreads()]);
  renderMe();
  await connectLobby();
  startIdleWatch();
  const first = state.channels.find((c) => c.kind === 'text');
  if (first) openChannel(first); else setView('empty');
}

function renderMe() {
  const status = myStatus();
  $('#me-avatar').innerHTML = avatar(state.user.id, state.profile.username, '', status);
  $('#me-name').textContent = state.profile.username;
  $('#me-status').textContent = state.call
    ? `Em chamada · ${state.callChannel?.name}`
    : state.profile.custom_status || STATUS_LABEL[status];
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
  const { data, error } = await supabase.from('profiles')
    .select('id, username, status, is_admin, created_at, avatar_url, bio, custom_status, presence');
  if (error) return toast('Erro ao carregar usuários: ' + error.message, 'error');
  state.profiles = new Map(data.map((p) => [p.id, p]));
  renderMembers();
  updatePendingBadge();
}

async function loadChannels() {
  const [{ data, error }, { data: dmRows }] = await Promise.all([
    supabase.from('channels').select('*').order('position').order('created_at'),
    supabase.from('dm_members').select('channel_id, user_id').neq('user_id', state.user.id),
  ]);
  if (error) return toast('Erro ao carregar canais: ' + error.message, 'error');
  state.dmPartner = new Map((dmRows || []).map((r) => [r.channel_id, r.user_id]));
  // DM sem a outra pessoa (conta apagada) some da lista
  state.channels = data.filter((c) => c.kind !== 'dm' || state.dmPartner.has(c.id));
  renderChannels();
  if (!state.current) return;
  const fresh = state.channels.find((c) => c.id === state.current.id);
  if (fresh) {
    state.current = fresh;
    if (state.view !== 'empty') renderHeader();
  } else {
    if (state.call?.channelId === state.current.id) await leaveVoice(false);
    const first = state.channels.find((c) => c.kind === 'text');
    first ? openChannel(first) : setView('empty');
  }
}

// ---------------------------------------------------------------- não lidas
async function loadUnreads() {
  const { data, error } = await supabase.rpc('my_unreads');
  if (error) {
    console.warn('[resenha] não lidas', error);
    toast('Banco desatualizado: rode o supabase/schema.sql de novo no Supabase para liberar os recursos novos.', 'error');
    return;
  }
  state.unread = new Map(data.map((r) => [r.channel_id, { count: r.unread, mentions: r.mentions }]));
  renderChannels();
  updateTitle();
}

const readTimers = new Map();
function markRead(chId) {
  if (state.unread.delete(chId)) { renderChannels(); updateTitle(); }
  clearTimeout(readTimers.get(chId));
  readTimers.set(chId, setTimeout(() => {
    readTimers.delete(chId);
    supabase.rpc('mark_read', { cid: chId }).then(({ error }) => {
      if (error) console.warn('[resenha] marcar como lido', error.message);
    });
  }, 700));
}

function updateTitle() {
  let mentions = 0, any = false;
  for (const u of state.unread.values()) { mentions += u.mentions; any ||= u.count > 0; }
  document.title = mentions ? `(${mentions}) ${APP_NAME}` : any ? `• ${APP_NAME}` : APP_NAME;
}

const isViewing = (chId) =>
  state.view === 'chat' && state.current?.id === chId && document.visibilityState === 'visible';
const mentionsMe = (content = '') =>
  content.includes(`<@${state.user.id}>`) || /@everyone\b/.test(content);
const plainText = (content = '') => content.replace(/<@([0-9a-f-]{36})>/g, (_, id) => '@' + nameOf(id));

function notify(m, ch) {
  if (myStatus() === 'dnd') return;
  sfx('ping');
  if (!prefs.notify || !('Notification' in window) || Notification.permission !== 'granted') return;
  const author = nameOf(m.user_id);
  const title = !ch || ch.kind === 'dm' ? author : `${author} (#${ch.name})`;
  const body = plainText(m.content) || (m.attachments?.length ? '📎 Enviou um anexo' : '');
  try {
    const n = new Notification(title, { body: body.slice(0, 180), tag: m.channel_id });
    n.onclick = () => {
      window.focus();
      const c = state.channels.find((x) => x.id === m.channel_id);
      if (c) openChannel(c);
      n.close();
    };
  } catch { /* navegador sem suporte */ }
}

// ---------------------------------------------------------------- tempo real
async function connectLobby() {
  await supabase.realtime.setAuth();
  const lobby = supabase.channel('lobby', {
    config: { private: true, presence: { key: crypto.randomUUID() } },
  });
  state.lobby = lobby;
  lobby
    .on('presence', { event: 'sync' }, () => { renderChannels(); renderMembers(); if (state.current?.kind === 'dm') renderHeader(); })
    .on('broadcast', { event: 'typing' }, ({ payload }) => onTyping(payload))
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, ({ new: m }) => onMessageInsert(m))
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'messages' }, ({ new: m }) => {
      const cur = state.msgs.find((x) => x.id === m.id);
      if (cur) { Object.assign(cur, m, { reactions: cur.reactions }); updateMessage(m.id); }
    })
    .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'messages' }, ({ old }) => {
      if (state.msgs.some((x) => x.id === old.id)) removeMessage(old.id);
    })
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'reactions' }, ({ new: r }) => {
      const m = state.msgs.find((x) => x.id === r.message_id);
      if (addReactionLocal(m, r.emoji, r.user_id)) updateMessage(m.id);
    })
    .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'reactions' }, ({ old: r }) => {
      const m = state.msgs.find((x) => x.id === r.message_id);
      if (removeReactionLocal(m, r.emoji, r.user_id)) updateMessage(m.id);
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'channels' }, () => loadChannels())
    .on('postgres_changes', { event: '*', schema: 'public', table: 'dm_members' }, () => loadChannels())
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
  const status = myStatus();
  state.lobby.track({
    userId: state.user.id,
    name: state.profile.username,
    status: status === 'invisible' ? 'online' : status,
    invisible: status === 'invisible',
    voice: state.call?.channelId ?? null,
    mic: micIsOn(),
    deaf: state.deafened,
    cam: !!state.call?.camStream,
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
  renderChannels();
  updatePendingBadge();
  if ($('#admin-dialog').open) renderAdmin();
}

// ---------------------------------------------------------------- presença / status
function presenceMap() {
  const rank = { online: 3, dnd: 2, idle: 1 };   // várias abas abertas: vale a "mais ativa"
  const map = new Map();
  for (const metas of Object.values(state.lobby?.presenceState() || {})) {
    for (const m of metas) {
      const prev = map.get(m.userId);
      if (!prev || (rank[m.status] || 3) > (rank[prev.status] || 3)) map.set(m.userId, m);
    }
  }
  return map;
}
function myStatus() {
  const p = state.profile?.presence || 'online';
  return p === 'online' && state.autoIdle ? 'idle' : p;
}
function statusOf(userId, pm = presenceMap()) {
  if (userId === state.user.id) return myStatus();
  const m = pm.get(userId);
  if (!m || m.invisible) return 'offline';
  return m.status || 'online';
}

async function setPresence(presence) {
  const { error } = await supabase.from('profiles').update({ presence }).eq('id', state.user.id);
  if (error) return toast('Erro: ' + error.message, 'error');
  state.profile.presence = presence;
  trackLobby();
  renderMe();
  renderMembers();
}

async function setCustomStatus() {
  const v = prompt('Status personalizado (deixe vazio para remover):', state.profile.custom_status || '');
  if (v === null) return;
  const custom_status = v.trim().slice(0, 60) || null;
  const { error } = await supabase.from('profiles').update({ custom_status }).eq('id', state.user.id);
  if (error) return toast('Erro: ' + error.message, 'error');
  state.profile.custom_status = custom_status;
  renderMe();
  renderMembers();
}

function openStatusMenu(anchor) {
  const el = document.createElement('div');
  el.className = 'menu';
  el.innerHTML = ['online', 'idle', 'dnd', 'invisible'].map((s) => `
    <button data-s="${s}" class="${(state.profile.presence || 'online') === s ? 'active' : ''}">
      <i class="status-dot ${s}"></i>
      <span><strong>${STATUS_LABEL[s]}</strong>${STATUS_HINT[s] ? `<small>${STATUS_HINT[s]}</small>` : ''}</span>
    </button>`).join('') + `<hr>
    <button data-s="custom">${icon('edit')}<span><strong>${state.profile.custom_status ? 'Editar' : 'Definir'} status personalizado</strong></span></button>`;
  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-s]');
    if (!b) return;
    closePopover();
    b.dataset.s === 'custom' ? setCustomStatus() : setPresence(b.dataset.s);
  });
  openPopover(el, anchor);
}

let lastActivity = Date.now();
function startIdleWatch() {
  const bump = () => {
    lastActivity = Date.now();
    if (state.autoIdle) { state.autoIdle = false; trackLobby(); renderMe(); renderMembers(); }
  };
  ['pointermove', 'pointerdown', 'keydown', 'focus'].forEach((ev) => window.addEventListener(ev, bump, { passive: true }));
  setInterval(() => {
    if (!state.autoIdle && !state.call && Date.now() - lastActivity > IDLE_MS) {
      state.autoIdle = true; trackLobby(); renderMe(); renderMembers();
    }
  }, 30000);
}

// ---------------------------------------------------------------- barra lateral
function renderChannels() {
  const lists = { text: $('#text-channels'), voice: $('#voice-channels'), dm: $('#dm-channels') };
  Object.values(lists).forEach((ul) => { ul.innerHTML = ''; });
  const admin = state.profile?.is_admin;
  const pm = presenceMap();
  const dms = state.channels.filter((c) => c.kind === 'dm').sort((a, b) =>
    (state.unread.has(b.id) - state.unread.has(a.id)) ||
    nameOf(state.dmPartner.get(a.id)).localeCompare(nameOf(state.dmPartner.get(b.id)), 'pt-BR'));

  for (const ch of [...state.channels.filter((c) => c.kind !== 'dm'), ...dms]) {
    const u = state.unread.get(ch.id);
    const other = state.dmPartner.get(ch.id);
    const li = document.createElement('li');
    li.className = 'channel' + (u ? ' unread' : '');
    li.dataset.id = ch.id;
    const lead = ch.kind === 'dm'
      ? avatar(other, nameOf(other), 'xs', statusOf(other, pm))
      : icon(ch.kind === 'text' ? 'hash' : 'volume');
    li.innerHTML = `
      <button class="channel-btn">
        ${lead}
        <span class="ch-name"></span>
        ${u?.mentions ? `<span class="mention-badge">${u.mentions > 99 ? '99+' : u.mentions}</span>` : ''}
        ${admin && ch.kind !== 'dm' ? `
          <span class="ch-act ch-edit" title="Editar canal">${icon('settings')}</span>
          <span class="ch-act ch-del" title="Excluir canal">${icon('trash')}</span>` : ''}
      </button>
      ${ch.kind === 'voice' ? '<ul class="voice-members"></ul>' : ''}`;
    li.querySelector('.ch-name').textContent = ch.kind === 'dm' ? nameOf(other) : ch.name;
    li.querySelector('.channel-btn').addEventListener('click', (e) => {
      if (e.target.closest('.ch-del')) return deleteChannel(ch);
      if (e.target.closest('.ch-edit')) return openChannelDialog(ch.kind, ch);
      ch.kind === 'voice' ? joinVoice(ch) : openChannel(ch);
    });
    lists[ch.kind].append(li);
  }
  if (!dms.length) lists.dm.innerHTML = '<li class="dm-hint">Clique em alguém na lista de membros para conversar no privado.</li>';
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
  // quem está falando só é conhecido na sala em que você está
  const talking = new Set(state.call?.participants().filter((p) => p.speaking).map((p) => p.userId) || []);
  for (const li of $$('#voice-channels .channel')) {
    const ul = li.querySelector('.voice-members');
    const here = li.dataset.id === state.call?.channelId;
    const html = (byChannel[li.dataset.id] || []).map((m) => `
      <li class="${here && talking.has(m.userId) ? 'speaking' : ''}" data-uid="${esc(m.userId)}">
        ${avatar(m.userId, m.name, 'xs')}<span class="vm-name">${esc(m.name)}</span>
        <span class="vm-icons">${m.cam ? `<span class="vm-cam">${icon('video')}</span>` : ''}${m.screen ? '<span class="live">AO VIVO</span>' : ''}${m.deaf ? icon('headphones-off') : m.mic === false ? icon('mic-off') : ''}</span></li>`).join('');
    if (ul.dataset.html !== html) { ul.innerHTML = html; ul.dataset.html = html; }
  }
}

function renderMembers() {
  const pm = presenceMap();
  const people = [...state.profiles.values()]
    .filter((p) => p.status === 'approved')
    .sort((a, b) => a.username.localeCompare(b.username, 'pt-BR'));
  const withStatus = people.map((p) => ({ p, st: statusOf(p.id, pm) }));
  const on = withStatus.filter((x) => x.st !== 'offline');
  const off = withStatus.filter((x) => x.st === 'offline');
  const item = ({ p, st }) => `
    <li class="member ${st === 'offline' ? 'offline' : ''}" data-uid="${p.id}">
      ${avatar(p.id, p.username, 'sm', st === 'offline' ? null : st)}
      <div class="member-info">
        <span class="member-name">${esc(p.username)}${p.is_admin ? ' <span class="tag">admin</span>' : ''}</span>
        ${p.custom_status && st !== 'offline' ? `<small>${esc(p.custom_status)}</small>` : ''}
      </div>
    </li>`;
  $('#online-count').textContent = on.length;
  $('#offline-count').textContent = off.length;
  $('#members-online').innerHTML = on.map(item).join('');
  $('#members-offline').innerHTML = off.map(item).join('');
}

function setView(view) {
  state.view = view;
  $('#chat-view').classList.toggle('hidden', view !== 'chat');
  $('#call-view').classList.toggle('hidden', view !== 'call');
  $('#empty-view').classList.toggle('hidden', view !== 'empty');
  $('#chat-actions').classList.toggle('hidden', view !== 'chat');
  if (view === 'empty') $('#header-title').innerHTML = '';
  highlightActive();
  document.body.classList.remove('nav-open');
}

function renderHeader() {
  const ch = state.current;
  if (!ch) return;
  if (ch.kind === 'dm') {
    const o = state.dmPartner.get(ch.id);
    $('#header-title').innerHTML = `${avatar(o, nameOf(o), 'xs', statusOf(o))}
      <span class="header-name" data-uid="${o}">${esc(nameOf(o))}</span>
      ${profileOf(o)?.custom_status ? `<span class="header-topic">${esc(profileOf(o).custom_status)}</span>` : ''}`;
  } else {
    $('#header-title').innerHTML = `${icon(ch.kind === 'voice' ? 'volume' : 'hash')}
      <span class="header-name">${esc(ch.name)}</span>
      ${ch.topic ? `<span class="header-topic" title="${esc(ch.topic)}">${esc(ch.topic)}</span>` : ''}`;
  }
}

function toggleMembers() {
  if (matchMedia('(max-width: 1100px)').matches) {
    document.body.classList.toggle('show-members');
  } else {
    prefs.hideMembers = !prefs.hideMembers;
    savePrefs();
    document.body.classList.toggle('hide-members', prefs.hideMembers);
  }
}

// ---------------------------------------------------------------- cartão de perfil
function openProfile(uid, anchor) {
  const p = profileOf(uid);
  if (!p) return;
  const st = statusOf(uid);
  const el = document.createElement('div');
  el.className = 'profile-card';
  el.innerHTML = `
    <div class="pc-banner" style="background:${colorFor(uid)}"></div>
    <div class="pc-avatar">${avatar(uid, p.username, 'xl', st)}</div>
    <div class="pc-body">
      <h3>${esc(p.username)} ${p.is_admin ? '<span class="tag">admin</span>' : ''}</h3>
      <div class="pc-status"><i class="status-dot inline ${st}"></i>${STATUS_LABEL[st]}</div>
      ${p.custom_status ? `<div class="pc-section"><p>${esc(p.custom_status)}</p></div>` : ''}
      ${p.bio ? `<div class="pc-section"><h4>Sobre mim</h4><p>${esc(p.bio)}</p></div>` : ''}
      <div class="pc-section"><h4>Membro desde</h4>
        <p>${new Date(p.created_at).toLocaleDateString('pt-BR', { day: 'numeric', month: 'long', year: 'numeric' })}</p></div>
      ${uid === state.user.id
        ? '<button class="btn block" data-pc="edit">Editar perfil</button>'
        : '<button class="btn primary block" data-pc="dm">Enviar mensagem</button>'}
    </div>`;
  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-pc]');
    if (!b) return;
    closePopover();
    b.dataset.pc === 'dm' ? openDM(uid) : openSettings('account');
  });
  openPopover(el, anchor, { placement: 'side' });
}

// ---------------------------------------------------------------- mensagens diretas
async function openDM(userId) {
  const { data: cid, error } = await supabase.rpc('open_dm', { other: userId });
  if (error) return toast('Não foi possível abrir a conversa: ' + error.message, 'error');
  if (!state.channels.some((c) => c.id === cid)) await loadChannels();
  const ch = state.channels.find((c) => c.id === cid);
  if (ch) openChannel(ch);
  document.body.classList.remove('show-members');
}

function openDMDialog() {
  $('#dm-filter').value = '';
  renderDMPicker();
  $('#dm-dialog').showModal();
  $('#dm-filter').focus();
}

function renderDMPicker() {
  const q = $('#dm-filter').value.trim().toLowerCase();
  const pm = presenceMap();
  const people = [...state.profiles.values()]
    .filter((p) => p.status === 'approved' && p.id !== state.user.id && p.username.toLowerCase().includes(q))
    .sort((a, b) => a.username.localeCompare(b.username, 'pt-BR'));
  $('#dm-list').innerHTML = people.map((p) => `
    <button data-uid="${p.id}">${avatar(p.id, p.username, 'sm', statusOf(p.id, pm))}<span>${esc(p.username)}</span></button>`).join('')
    || '<p class="muted">Ninguém encontrado.</p>';
}

// =====================================================================
// Chat
// =====================================================================
async function openChannel(ch) {
  if (state.current?.id !== ch.id) {
    cancelReply();
    state.editingId = null;
    clearPending();
    closeMention();
  }
  state.current = ch;
  setView('chat');
  renderHeader();
  const other = state.dmPartner.get(ch.id);
  $('#message-input').placeholder = ch.kind === 'dm' ? `Conversar com @${nameOf(other)}` : `Conversar em #${ch.name}`;
  renderTyping();
  await loadMessages();
  if (state.current?.id === ch.id) markRead(ch.id);
  if (!matchMedia('(pointer: coarse)').matches) $('#message-input').focus();
}

async function fetchMessages(chId, before) {
  let q = supabase.from('messages').select('*')
    .eq('channel_id', chId).order('created_at', { ascending: false }).limit(PAGE);
  if (before) q = q.lt('created_at', before);
  const { data, error } = await q;
  if (error) throw error;
  data.reverse();
  await hydrate(data);
  return data;
}

// Busca reações e as mensagens respondidas que não estão na tela
async function hydrate(list) {
  list.forEach((m) => { m.reactions = []; });
  if (list.length) {
    const byId = new Map(list.map((m) => [m.id, m]));
    const { data } = await supabase.from('reactions').select('message_id, user_id, emoji')
      .in('message_id', [...byId.keys()]).order('created_at');
    for (const r of data || []) addReactionLocal(byId.get(r.message_id), r.emoji, r.user_id);
  }
  await hydrateRefs(list);
}

async function hydrateRefs(list) {
  const known = new Set([...state.msgs, ...list].map((m) => m.id));
  const missing = [...new Set(list.map((m) => m.reply_to)
    .filter((id) => id && !known.has(id) && !state.refs.has(id)))];
  if (!missing.length) return;
  const { data } = await supabase.from('messages').select('id, user_id, content, attachments').in('id', missing);
  for (const r of data || []) state.refs.set(r.id, r);
  for (const id of missing) if (!state.refs.has(id)) state.refs.set(id, null);
}

function addReactionLocal(m, emoji, userId) {
  if (!m) return false;
  let r = m.reactions.find((x) => x.emoji === emoji);
  if (!r) { r = { emoji, users: [] }; m.reactions.push(r); }
  if (r.users.includes(userId)) return false;
  r.users.push(userId);
  return true;
}
function removeReactionLocal(m, emoji, userId) {
  const r = m?.reactions.find((x) => x.emoji === emoji);
  if (!r || !r.users.includes(userId)) return false;
  r.users = r.users.filter((u) => u !== userId);
  if (!r.users.length) m.reactions = m.reactions.filter((x) => x !== r);
  return true;
}

async function loadMessages() {
  const ch = state.current;
  if (!isTextLike(ch)) return;
  const list = $('#messages');
  state.msgs = [];
  state.refs.clear();
  state.hasMore = false;
  state.loading = true;
  list.innerHTML = '<div class="chat-empty muted">Carregando…</div>';
  let data;
  try {
    data = await fetchMessages(ch.id);
  } catch (e) {
    if (state.current?.id === ch.id) list.innerHTML = `<div class="chat-empty">Erro: ${esc(e.message)}</div>`;
    return;
  } finally {
    if (state.current?.id === ch.id) state.loading = false;
  }
  if (state.current?.id !== ch.id) return;
  state.msgs = data;
  state.hasMore = data.length === PAGE;
  renderMessages();
  scrollToBottom();
}

async function loadOlder() {
  const ch = state.current;
  if (!state.hasMore || state.loadingOlder || state.loading || !state.msgs.length) return;
  state.loadingOlder = true;
  try {
    const older = await fetchMessages(ch.id, state.msgs[0].created_at);
    if (state.current?.id !== ch.id) return;
    const list = $('#messages');
    const fromBottom = list.scrollHeight - list.scrollTop;
    state.msgs = [...older, ...state.msgs];
    state.hasMore = older.length === PAGE;
    renderMessages();
    list.scrollTop = list.scrollHeight - fromBottom;
  } catch (e) {
    toast('Erro ao carregar mensagens antigas: ' + e.message, 'error');
  } finally {
    state.loadingOlder = false;
  }
}

function isAtBottom() {
  const l = $('#messages');
  return l.scrollHeight - l.scrollTop - l.clientHeight < 120;
}
function scrollToBottom() {
  const l = $('#messages');
  l.scrollTop = l.scrollHeight;
  state.stick = true;
}

function welcomeEl() {
  const ch = state.current;
  const el = document.createElement('div');
  el.className = 'chat-welcome';
  if (ch.kind === 'dm') {
    const o = state.dmPartner.get(ch.id);
    el.innerHTML = `${avatar(o, nameOf(o))}<h2>${esc(nameOf(o))}</h2>
      <p class="muted">Este é o começo do seu histórico de mensagens diretas com <strong>${esc(nameOf(o))}</strong>.</p>`;
  } else {
    el.innerHTML = `<h2>Bem-vindo(a) a #${esc(ch.name)}!</h2>
      <p class="muted">${ch.topic ? esc(ch.topic) : 'Este é o começo do canal.'}</p>`;
  }
  return el;
}

function daySep(iso) {
  const el = document.createElement('div');
  el.className = 'day-sep';
  el.textContent = new Date(iso).toLocaleDateString('pt-BR', { day: 'numeric', month: 'long', year: 'numeric' });
  return el;
}

function renderMessages() {
  const list = $('#messages');
  list.innerHTML = '';
  if (state.hasMore) list.insertAdjacentHTML('beforeend', '<div class="load-older muted">Role para cima para ver mensagens antigas…</div>');
  else list.append(welcomeEl());
  let prev = null;
  for (const m of state.msgs) {
    if (!prev || !sameDay(prev, m)) list.append(daySep(m.created_at));
    list.append(buildMessageEl(m, prev));
    prev = m;
  }
}

function appendMessage(m) {
  if (state.loading || state.msgs.some((x) => x.id === m.id)) return;
  m.reactions ||= [];
  const list = $('#messages');
  const prev = state.msgs.at(-1);
  const stick = isAtBottom() || m.user_id === state.user.id;
  state.msgs.push(m);
  if (!prev || !sameDay(prev, m)) list.append(daySep(m.created_at));
  list.append(buildMessageEl(m, prev));
  if (stick) scrollToBottom();
  if (m.reply_to && !state.msgs.some((x) => x.id === m.reply_to) && !state.refs.has(m.reply_to)) {
    hydrateRefs([m]).then(() => updateMessage(m.id));
  }
}

function updateMessage(id) {
  const i = state.msgs.findIndex((m) => m.id === id);
  if (i < 0) return;
  const stick = isAtBottom();
  const rebuild = (idx) => {
    const old = $(`#messages .message[data-id="${state.msgs[idx].id}"]`);
    if (!old) return;
    const hadFocus = old.contains(document.activeElement);
    const el = buildMessageEl(state.msgs[idx], state.msgs[idx - 1]);
    old.replaceWith(el);
    if (hadFocus) el.querySelector('.edit-box')?.focus();  // não perde o que está editando
  };
  rebuild(i);
  // quem respondeu esta mensagem mostra o texto novo
  state.msgs.forEach((m, idx) => { if (m.reply_to === id) rebuild(idx); });
  if (stick) scrollToBottom();
}

function removeMessage(id) {
  const list = $('#messages');
  const fromBottom = list.scrollHeight - list.scrollTop;
  state.msgs = state.msgs.filter((m) => m.id !== id);
  state.refs.set(id, null);
  if (state.editingId === id) state.editingId = null;
  if (state.replyTo?.id === id) cancelReply();
  renderMessages();
  list.scrollTop = list.scrollHeight - fromBottom;
}

// ---- converte "@nome" <-> "<@id>" (menções continuam certas se a pessoa mudar de nome)
function toStorage(text) {
  const people = [...state.profiles.values()]
    .filter((p) => p.status === 'approved')
    .sort((a, b) => b.username.length - a.username.length);
  for (const p of people) {
    const re = new RegExp(`(^|[^\\w<])@${escapeRe(p.username)}(?=$|[\\s.,!?;:)\\]}'"])`, 'gi');
    text = text.replace(re, `$1<@${p.id}>`);
  }
  return text;
}
const toEditable = (content) => plainText(content);

const renderContent = (content) => renderMarkdown(content, {
  mention: (id) => `<span class="mention" data-uid="${id}">@${esc(nameOf(id))}</span>`,
});

function buildMessageEl(m, prev) {
  const ch = state.current;
  const me = state.user.id;
  const grouped = !!prev && !m.reply_to && prev.user_id === m.user_id && sameDay(prev, m) &&
    new Date(m.created_at) - new Date(prev.created_at) < 5 * 60 * 1000;
  const author = nameOf(m.user_id);
  const mine = m.user_id === me;
  const canDelete = mine || state.profile.is_admin;
  const canPin = state.profile.is_admin || ch?.kind === 'dm';
  const editing = state.editingId === m.id;
  const hm = new Date(m.created_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

  const el = document.createElement('div');
  el.className = 'message' + (grouped ? ' grouped' : '') + (!mine && mentionsMe(m.content) ? ' mentioned' : '');
  el.dataset.id = m.id;

  const text = editing
    ? `<div class="edit-wrap"><textarea class="edit-box" maxlength="2000" rows="1"></textarea>
        <small class="muted">esc para <a data-act="edit-cancel">cancelar</a> · enter para <a data-act="edit-save">salvar</a></small></div>`
    : m.content
      ? `<div class="msg-text${isEmojiOnly(m.content) ? ' jumbo' : ''}">${renderContent(m.content)}${m.edited_at
        ? `<span class="edited" title="${esc(fmtFull(m.edited_at))}">(editado)</span>` : ''}</div>`
      : '';

  el.innerHTML = `
    ${m.reply_to ? replyPreview(m.reply_to) : ''}
    <div class="msg-main">
      ${grouped
        ? `<span class="msg-time-hover" title="${esc(fmtFull(m.created_at))}">${hm}</span>`
        : `<button class="msg-avatar" data-uid="${m.user_id}">${avatar(m.user_id, author)}</button>`}
      <div class="msg-body">
        ${grouped ? '' : `<div class="msg-head">
          <button class="msg-author" data-uid="${m.user_id}">${esc(author)}</button>
          <span class="msg-time" title="${esc(fmtFull(m.created_at))}">${fmtTime(m.created_at)}</span></div>`}
        ${text}
        ${attachmentsHtml(m.attachments)}
        ${reactionsHtml(m)}
      </div>
    </div>
    <div class="msg-tools">
      ${QUICK_REACTIONS.map((e) => `<button data-act="react" data-emoji="${e}" title="Reagir com ${e}">${e}</button>`).join('')}
      <button data-act="react-more" title="Adicionar reação">${icon('smile')}</button>
      <button data-act="reply" title="Responder">${icon('reply')}</button>
      ${mine ? `<button data-act="edit" title="Editar">${icon('edit')}</button>` : ''}
      ${canPin ? `<button data-act="pin" title="${m.pinned ? 'Desafixar' : 'Fixar'}">${icon('pin')}</button>` : ''}
      ${canDelete ? `<button data-act="delete" class="danger" title="Apagar (Shift+clique apaga sem perguntar)">${icon('trash')}</button>` : ''}
    </div>`;
  if (editing) {
    const box = el.querySelector('.edit-box');
    box.value = state.editDraft;
    requestAnimationFrame(() => autoGrowEl(box, 300));
  }
  return el;
}

function replyPreview(id) {
  const r = state.msgs.find((x) => x.id === id) || state.refs.get(id);
  if (r === undefined) return `<div class="msg-reply deleted">${icon('reply')}<span>Carregando…</span></div>`;
  if (!r) return `<div class="msg-reply deleted">${icon('reply')}<span>Mensagem original apagada</span></div>`;
  const text = plainText(r.content) || (r.attachments?.length ? '📎 Clique para ver o anexo' : '');
  return `<div class="msg-reply" data-jump="${r.id}">${avatar(r.user_id, nameOf(r.user_id), 'xxs')}
    <strong>@${esc(nameOf(r.user_id))}</strong><span>${esc(text.slice(0, 140))}</span></div>`;
}

function attachmentsHtml(list) {
  const items = (Array.isArray(list) ? list : []).filter((a) => safeUrl(a?.url));
  if (!items.length) return '';
  return `<div class="attachments">${items.map((a) => {
    const url = esc(a.url), name = esc(a.name || 'arquivo'), type = String(a.type || '');
    const dl = esc(`${a.url}?download=${encodeURIComponent(a.name || 'arquivo')}`);
    if (type.startsWith('image/')) {
      return `<button class="att-img" data-src="${url}" data-name="${name}"><img src="${url}" alt="${name}" loading="lazy"></button>`;
    }
    if (type.startsWith('video/')) return `<video class="att-video" src="${url}" controls preload="metadata"></video>`;
    return `<div class="att-file">${icon('file')}<span><strong title="${name}">${name}</strong><small>${fmtSize(a.size)}</small>
      ${type.startsWith('audio/') ? `<audio controls preload="none" src="${url}"></audio>` : ''}</span>
      <a class="icon-btn" href="${dl}" title="Baixar">${icon('download')}</a></div>`;
  }).join('')}</div>`;
}

function reactionsHtml(m) {
  if (!m.reactions?.length) return '';
  const me = state.user.id;
  return `<div class="reactions">${m.reactions.map((r) => `
    <button class="reaction${r.users.includes(me) ? ' mine' : ''}" data-emoji="${esc(r.emoji)}"
      title="${esc(r.users.map(nameOf).join(', '))} reagiu com ${esc(r.emoji)}">
      <span>${esc(r.emoji)}</span><b>${r.users.length}</b></button>`).join('')}
    <button class="reaction add" data-act="react-more" title="Adicionar reação">${icon('smile')}</button></div>`;
}

// ---- ações nas mensagens
function onMessagesClick(e) {
  const t = e.target;
  const msgEl = t.closest('.message');
  const m = msgEl && state.msgs.find((x) => x.id === msgEl.dataset.id);

  const spoiler = t.closest('.spoiler:not(.revealed)');
  if (spoiler) { spoiler.classList.add('revealed'); return; }
  const uidEl = t.closest('[data-uid]');
  if (uidEl) { openProfile(uidEl.dataset.uid, uidEl); return; }
  const img = t.closest('.att-img');
  if (img) { openLightbox(img.dataset.src, img.dataset.name); return; }
  const jump = t.closest('[data-jump]');
  if (jump) { jumpTo(jump.dataset.jump); return; }
  const reaction = t.closest('.reaction[data-emoji]');
  if (reaction && m) { toggleReaction(m, reaction.dataset.emoji); return; }

  const btn = t.closest('[data-act]');
  if (!btn || !m) return;
  switch (btn.dataset.act) {
    case 'react': return toggleReaction(m, btn.dataset.emoji);
    case 'react-more':
      return openPopover(buildEmojiPicker((emoji) => { closePopover(); toggleReaction(m, emoji); }), btn);
    case 'reply': return startReply(m);
    case 'edit': return startEdit(m);
    case 'pin': return togglePin(m);
    case 'delete': return deleteMessage(m, e.shiftKey);
    case 'edit-cancel': return cancelEdit();
    case 'edit-save': return saveEdit();
  }
}

async function toggleReaction(m, emoji) {
  const me = state.user.id;
  const mine = m.reactions.find((r) => r.emoji === emoji)?.users.includes(me);
  if (mine) removeReactionLocal(m, emoji, me); else addReactionLocal(m, emoji, me);
  updateMessage(m.id);
  const { error } = mine
    ? await supabase.from('reactions').delete().match({ message_id: m.id, user_id: me, emoji })
    : await supabase.from('reactions').insert({ message_id: m.id, user_id: me, emoji });
  if (error && !/duplicate key/i.test(error.message)) {
    if (mine) addReactionLocal(m, emoji, me); else removeReactionLocal(m, emoji, me);
    updateMessage(m.id);
    toast('Não foi possível reagir: ' + error.message, 'error');
  }
}

function startReply(m) {
  state.replyTo = m;
  renderReplyBar();
  $('#message-input').focus();
}
function cancelReply() {
  state.replyTo = null;
  renderReplyBar();
}
function renderReplyBar() {
  const m = state.replyTo;
  $('#reply-bar').classList.toggle('hidden', !m);
  if (m) $('#reply-bar span').innerHTML = `Respondendo a <strong>${esc(nameOf(m.user_id))}</strong>`;
}

function startEdit(m) {
  state.editingId = m.id;
  state.editDraft = toEditable(m.content);
  updateMessage(m.id);
  const box = $(`#messages .message[data-id="${m.id}"] .edit-box`);
  if (!box) return;
  box.focus();
  box.setSelectionRange(box.value.length, box.value.length);
}

function cancelEdit() {
  const id = state.editingId;
  state.editingId = null;
  if (id) updateMessage(id);
  $('#message-input').focus();
}

async function saveEdit() {
  const id = state.editingId;
  const m = state.msgs.find((x) => x.id === id);
  if (!m) { state.editingId = null; return; }
  const content = toStorage(state.editDraft.trim());
  if (!content && !m.attachments?.length) { cancelEdit(); return deleteMessage(m); }
  if (content === m.content) return cancelEdit();
  if (content.length > 2000) return toast('A mensagem passa de 2000 caracteres.', 'error');
  const before = { content: m.content, edited_at: m.edited_at };
  state.editingId = null;
  Object.assign(m, { content, edited_at: new Date().toISOString() });
  updateMessage(id);
  $('#message-input').focus();
  const { data, error } = await supabase.from('messages').update({ content }).eq('id', id).select().single();
  if (error) {
    Object.assign(m, before);
    toast('Não foi possível editar: ' + error.message, 'error');
  } else {
    Object.assign(m, data, { reactions: m.reactions });
  }
  updateMessage(id);
}

async function togglePin(m) {
  const { data, error } = await supabase.from('messages').update({ pinned: !m.pinned }).eq('id', m.id).select().single();
  if (error) return toast('Erro: ' + error.message, 'error');
  if (data.pinned === m.pinned) return toast('Você não tem permissão para fixar mensagens aqui.', 'error');
  m.pinned = data.pinned;
  updateMessage(m.id);
  toast(m.pinned ? 'Mensagem fixada. Veja todas no 📌 lá em cima.' : 'Mensagem desafixada.');
}

async function deleteMessage(m, skipConfirm = false) {
  if (!skipConfirm && !confirm('Apagar esta mensagem?')) return;
  const { error } = await supabase.from('messages').delete().eq('id', m.id);
  if (error) return toast('Não foi possível apagar: ' + error.message, 'error');
  removeMessage(m.id);
  // apaga os anexos do armazenamento (só funciona para os seus próprios arquivos)
  const paths = (m.attachments || []).filter((a) => safeUrl(a.url))
    .map((a) => decodeURIComponent(a.url.slice(PUBLIC_PREFIX.length)));
  if (m.user_id === state.user.id && paths.length) supabase.storage.from(BUCKET).remove(paths).catch(() => {});
}

async function jumpTo(id) {
  let el = $(`#messages .message[data-id="${id}"]`);
  for (let i = 0; !el && state.hasMore && i < 20; i++) {
    await loadOlder();
    el = $(`#messages .message[data-id="${id}"]`);
  }
  if (!el) return toast('Não encontrei essa mensagem.', 'error');
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.remove('flash');
  void el.offsetWidth;
  el.classList.add('flash');
}

async function goToMessage(chId, id) {
  const ch = state.channels.find((c) => c.id === chId);
  if (!ch) return;
  if (state.current?.id !== ch.id || state.view !== 'chat') await openChannel(ch);
  jumpTo(id);
}

function openLightbox(src, name) {
  $('#lightbox-img').src = src;
  $('#lightbox-img').alt = name || '';
  $('#lightbox-open').href = src;
  $('#lightbox').showModal();
}

// ---- mensagens que chegam em tempo real
function onMessageInsert(m) {
  const mine = m.user_id === state.user.id;
  if (!mine && state.typing.delete(m.user_id)) renderTyping();
  if (state.view === 'chat' && state.current?.id === m.channel_id) appendMessage(m);
  if (mine) return;
  if (isViewing(m.channel_id)) { markRead(m.channel_id); return; }
  const ch = state.channels.find((c) => c.id === m.channel_id);
  if (!ch) loadChannels();   // DM nova que ainda não estava na lista
  const important = !ch || ch.kind === 'dm' || mentionsMe(m.content);
  const u = state.unread.get(m.channel_id) || { count: 0, mentions: 0 };
  u.count++;
  if (important) u.mentions++;
  state.unread.set(m.channel_id, u);
  renderChannels();
  updateTitle();
  if (important) notify(m, ch);
}

// ---- enviar
async function sendMessage(e) {
  e?.preventDefault();
  const input = $('#message-input');
  const ch = state.current;
  if (!isTextLike(ch) || state.sending) return;
  const raw = input.value.trim();
  if (!raw && !state.pending.length) return;
  if (raw.length > 2000) return toast('A mensagem passa de 2000 caracteres.', 'error');
  state.sending = true;
  $('#message-form').classList.add('busy');
  try {
    const attachments = [];
    if (state.pending.length) toast(`Enviando ${state.pending.length} arquivo(s)…`);
    for (const p of state.pending) attachments.push(await uploadFile(p.file));
    const { data, error } = await supabase.from('messages').insert({
      channel_id: ch.id,
      user_id: state.user.id,
      content: toStorage(raw),
      attachments,
      reply_to: state.replyTo?.id ?? null,
    }).select().single();
    if (error) throw error;
    input.value = '';
    autoGrowEl(input);
    clearPending();
    cancelReply();
    lastTypingSent = 0;
    if (state.current?.id === ch.id) appendMessage(data);
    markRead(ch.id);
  } catch (err) {
    toast('Erro ao enviar: ' + translateError(err), 'error');
  } finally {
    state.sending = false;
    $('#message-form').classList.remove('busy');
    input.focus();
  }
}

async function uploadFile(file) {
  if (file.size > MAX_FILE) throw new Error(`"${file.name}" passa do limite de 10 MB.`);
  const safe = (file.name || 'arquivo').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^\w.-]+/g, '_').slice(-80) || 'arquivo';
  const path = `${state.user.id}/${crypto.randomUUID()}/${safe}`;
  const { error } = await supabase.storage.from(BUCKET).upload(path, file, {
    contentType: file.type || 'application/octet-stream', cacheControl: '31536000',
  });
  if (error) throw error;
  const { data } = supabase.storage.from(BUCKET).getPublicUrl(path);
  return { url: data.publicUrl, name: (file.name || safe).slice(0, 200), size: file.size, type: file.type || '' };
}

// ---- anexos esperando envio
function addFiles(files) {
  if (!isTextLike(state.current)) return;
  for (const file of files) {
    if (state.pending.length >= 10) { toast('Máximo de 10 anexos por mensagem.', 'error'); break; }
    if (file.size > MAX_FILE) { toast(`"${file.name}" passa do limite de 10 MB.`, 'error'); continue; }
    state.pending.push({
      id: crypto.randomUUID(), file,
      preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
    });
  }
  renderPending();
  $('#message-input').focus();
}
function renderPending() {
  const box = $('#pending-files');
  box.classList.toggle('hidden', !state.pending.length);
  box.innerHTML = state.pending.map((p) => `
    <div class="pending" data-id="${p.id}">
      ${p.preview ? `<img src="${p.preview}" alt="">` : icon('file')}
      <span title="${esc(p.file.name)}">${esc(p.file.name)}</span>
      <button type="button" title="Remover">${icon('x')}</button>
    </div>`).join('');
}
function clearPending() {
  state.pending.forEach((p) => p.preview && URL.revokeObjectURL(p.preview));
  state.pending = [];
  renderPending();
}

// ---- "fulano está digitando…"
let lastTypingSent = 0;
function sendTyping() {
  const ch = state.current;
  if (!state.lobbyReady || !isTextLike(ch) || !$('#message-input').value.trim()) return;
  const now = Date.now();
  if (now - lastTypingSent < 2500) return;
  lastTypingSent = now;
  state.lobby.send({ type: 'broadcast', event: 'typing', payload: { channelId: ch.id, userId: state.user.id } });
}
function onTyping({ channelId, userId } = {}) {
  if (!userId || userId === state.user.id) return;
  state.typing.set(userId, { channelId, until: Date.now() + 4000 });
  renderTyping();
  setTimeout(renderTyping, 4100);
}
function renderTyping() {
  const now = Date.now();
  const names = [];
  for (const [uid, t] of state.typing) {
    if (t.until < now) state.typing.delete(uid);
    else if (t.channelId === state.current?.id) names.push(nameOf(uid));
  }
  const box = $('#typing');
  if (!names.length) { box.innerHTML = ''; return; }
  const who = names.length > 3
    ? 'Várias pessoas estão digitando…'
    : `${names.map((n) => `<strong>${esc(n)}</strong>`).join(names.length === 2 ? ' e ' : ', ')} ${names.length > 1 ? 'estão' : 'está'} digitando…`;
  box.innerHTML = `<span class="typing-dots"><i></i><i></i><i></i></span>${who}`;
}

// ---- autocompletar @menções
const mention = { open: false, items: [], index: 0, start: 0 };
function updateMentionPopup() {
  const input = $('#message-input');
  const pos = input.selectionStart;
  const match = input.value.slice(0, pos).match(/(^|\s)@([^\s@]{0,32})$/);
  if (!match) return closeMention();
  const q = match[2].toLowerCase();
  const items = [...state.profiles.values()]
    .filter((p) => p.status === 'approved' && p.username.toLowerCase().includes(q))
    .sort((a, b) => (b.username.toLowerCase().startsWith(q) - a.username.toLowerCase().startsWith(q)) ||
      a.username.localeCompare(b.username, 'pt-BR'))
    .slice(0, 8)
    .map((p) => ({ id: p.id, label: p.username }));
  if (state.current?.kind !== 'dm' && 'everyone'.startsWith(q)) items.push({ id: null, label: 'everyone' });
  if (!items.length) return closeMention();
  Object.assign(mention, {
    open: true, items, start: pos - match[2].length - 1,
    index: Math.min(mention.open ? mention.index : 0, items.length - 1),
  });
  renderMentionPopup();
}
function renderMentionPopup() {
  const box = $('#mention-popup');
  box.classList.toggle('hidden', !mention.open);
  if (!mention.open) return;
  box.innerHTML = `<h4>Membros</h4>` + mention.items.map((it, i) => `
    <button type="button" data-i="${i}" class="${i === mention.index ? 'active' : ''}">
      ${it.id ? avatar(it.id, it.label, 'xs') : icon('at')}<span>${esc(it.label)}</span>
      ${it.id ? '' : '<small class="muted">avisa todo mundo</small>'}
    </button>`).join('');
}
function pickMention(i) {
  const it = mention.items[i];
  if (!it) return;
  const input = $('#message-input');
  const pos = input.selectionStart;
  const insert = `@${it.label} `;
  input.value = input.value.slice(0, mention.start) + insert + input.value.slice(pos);
  const caret = mention.start + insert.length;
  input.setSelectionRange(caret, caret);
  closeMention();
  autoGrowEl(input);
  input.focus();
}
function closeMention() {
  mention.open = false;
  mention.index = 0;
  $('#mention-popup').classList.add('hidden');
}

function onComposerKey(e) {
  if (mention.open) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = mention.items.length;
      mention.index = (mention.index + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
      renderMentionPopup();
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pickMention(mention.index); return; }
    if (e.key === 'Escape') { closeMention(); return; }
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendMessage(); return; }
  if (e.key === 'Escape') {
    if (state.replyTo) cancelReply();
    else if (state.pending.length) clearPending();
    return;
  }
  // seta para cima com a caixa vazia: edita sua última mensagem
  if (e.key === 'ArrowUp' && !e.target.value) {
    const last = [...state.msgs].reverse().find((m) => m.user_id === state.user.id);
    if (last) { e.preventDefault(); startEdit(last); }
  }
}

function insertAtCaret(input, text) {
  const s = input.selectionStart ?? input.value.length, end = input.selectionEnd ?? s;
  input.value = input.value.slice(0, s) + text + input.value.slice(end);
  input.setSelectionRange(s + text.length, s + text.length);
  input.focus();
  autoGrowEl(input);
}

// ---------------------------------------------------------------- busca e fixadas
async function runSearch(e) {
  e.preventDefault();
  const q = $('#search-input').value.trim();
  if (!q) return;
  const pattern = `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
  const { data, error } = await supabase.from('messages').select('*')
    .ilike('content', pattern).order('created_at', { ascending: false }).limit(50);
  showResults(`Resultados para “${q}”`, data, error, true);
}

async function showPins() {
  const ch = state.current;
  if (!isTextLike(ch)) return;
  const { data, error } = await supabase.from('messages').select('*')
    .eq('channel_id', ch.id).eq('pinned', true).order('created_at', { ascending: false });
  showResults('Mensagens fixadas', data, error, false, 'Nenhuma mensagem fixada aqui ainda. Passe o mouse numa mensagem e clique no 📌.');
}

function channelLabel(chId) {
  const ch = state.channels.find((c) => c.id === chId);
  if (!ch) return '';
  return ch.kind === 'dm' ? '@' + nameOf(state.dmPartner.get(ch.id)) : '#' + ch.name;
}

function showResults(title, rows, error, withChannel, emptyText = 'Nada encontrado.') {
  $('#results-title').textContent = title;
  const box = $('#results-list');
  if (error) box.innerHTML = `<p class="form-msg error">${esc(error.message)}</p>`;
  else if (!rows.length) box.innerHTML = `<p class="muted">${esc(emptyText)}</p>`;
  else {
    box.innerHTML = rows.map((m) => `
      <div class="result" data-ch="${m.channel_id}" data-id="${m.id}">
        ${avatar(m.user_id, nameOf(m.user_id))}
        <div class="result-body">
          <div class="msg-head"><strong>${esc(nameOf(m.user_id))}</strong>
            ${withChannel ? `<span class="result-ch">${esc(channelLabel(m.channel_id))}</span>` : ''}
            <span class="msg-time">${fmtTime(m.created_at)}</span></div>
          <div class="msg-text">${renderContent(m.content)}</div>
          ${m.attachments?.length ? `<small class="muted">📎 ${m.attachments.length} anexo(s)</small>` : ''}
        </div>
      </div>`).join('');
  }
  if (!$('#results-dialog').open) $('#results-dialog').showModal();
}

// ---------------------------------------------------------------- canais (admin)
function openChannelDialog(kind, ch = null) {
  $('#channel-kind').value = kind;
  $('#channel-id').value = ch?.id || '';
  const what = kind === 'text' ? 'canal de texto' : 'canal de voz';
  $('#channel-dialog-title').textContent = ch ? `Editar ${what}` : `Criar ${what}`;
  $('#channel-submit').textContent = ch ? 'Salvar' : 'Criar canal';
  $('#channel-name').value = ch?.name || '';
  $('#channel-topic').value = ch?.topic || '';
  $('#channel-topic-field').classList.toggle('hidden', kind !== 'text');
  $('#channel-dialog').showModal();
}

async function saveChannel(e) {
  e.preventDefault();
  const kind = $('#channel-kind').value;
  const id = $('#channel-id').value;
  let name = $('#channel-name').value.trim();
  if (kind === 'text') name = name.toLowerCase().replace(/\s+/g, '-');
  if (!name) return;
  const topic = kind === 'text' ? $('#channel-topic').value.trim() || null : null;
  const { error } = id
    ? await supabase.from('channels').update({ name, topic }).eq('id', id)
    : await supabase.from('channels').insert({ name, kind, topic, created_by: state.user.id });
  if (error) return toast('Erro ao salvar canal: ' + error.message, 'error');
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

// ---------------------------------------------------------------- configurações
function openSettings(tab = 'account') {
  closePopover();
  const p = state.profile;
  $('#set-username').value = p.username;
  $('#set-custom').value = p.custom_status || '';
  $('#set-bio').value = p.bio || '';
  $('#set-avatar').innerHTML = avatar(state.user.id, p.username, 'xl');
  $('#set-avatar-remove').classList.toggle('hidden', !p.avatar_url);
  $('#set-noise').checked = prefs.noise;
  $('#set-echo').checked = prefs.echo;
  $('#set-sounds').checked = prefs.sounds;
  $('#set-notify').checked = prefs.notify && 'Notification' in window && Notification.permission === 'granted';
  $('#set-out-field').classList.toggle('hidden', !('setSinkId' in HTMLMediaElement.prototype));
  renderPttSettings();
  showSettingsTab(tab);
  fillDevices();
  $('#settings-dialog').showModal();
}

function showSettingsTab(tab) {
  $$('.settings-nav [data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $$('.settings-body [data-panel]').forEach((s) => s.classList.toggle('hidden', s.dataset.panel !== tab));
}

async function fillDevices() {
  let devices = [];
  try { devices = await navigator.mediaDevices.enumerateDevices(); } catch { /* sem suporte */ }
  const fill = (sel, kind, current, word) => {
    const list = devices.filter((d) => d.kind === kind && d.deviceId !== 'default' && d.deviceId !== 'communications');
    sel.innerHTML = `<option value="">Padrão do sistema</option>` + list.map((d, i) =>
      `<option value="${esc(d.deviceId)}" ${d.deviceId === current ? 'selected' : ''}>${esc(d.label || `${word} ${i + 1}`)}</option>`).join('');
  };
  fill($('#set-mic'), 'audioinput', prefs.micId, 'Microfone');
  fill($('#set-out'), 'audiooutput', prefs.outId, 'Saída');
  $('#set-devices-hint').classList.toggle('hidden', devices.some((d) => d.label));
}

async function saveProfile(e) {
  e.preventDefault();
  const username = $('#set-username').value.trim();
  if (username.length < 2 || username.length > 32) return toast('O nome precisa ter entre 2 e 32 caracteres.', 'error');
  const patch = {
    username,
    custom_status: $('#set-custom').value.trim() || null,
    bio: $('#set-bio').value.trim() || null,
  };
  const { error } = await supabase.from('profiles').update(patch).eq('id', state.user.id);
  if (error) return toast('Erro: ' + error.message, 'error');
  Object.assign(state.profile, patch);
  state.profiles.set(state.user.id, { ...state.profiles.get(state.user.id), ...patch });
  renderMe();
  renderMembers();
  trackLobby();
  toast('Perfil atualizado!');
}

// Recorta a foto em quadrado e reduz para 256px (economiza espaço)
async function resizeAvatar(file, size = 256) {
  const bmp = await createImageBitmap(file);
  const s = Math.min(bmp.width, bmp.height);
  const c = document.createElement('canvas');
  c.width = c.height = size;
  c.getContext('2d').drawImage(bmp, (bmp.width - s) / 2, (bmp.height - s) / 2, s, s, 0, 0, size, size);
  const blob = await new Promise((r) => c.toBlob(r, 'image/webp', 0.9));
  const ext = blob.type.split('/')[1] || 'png';
  return new File([blob], `avatar.${ext}`, { type: blob.type });
}

async function setAvatar(file) {
  const old = state.profile.avatar_url;
  let avatar_url = null;
  try {
    if (file) {
      if (!file.type.startsWith('image/')) throw new Error('Escolha uma imagem.');
      avatar_url = (await uploadFile(await resizeAvatar(file))).url;
    }
    const { error } = await supabase.from('profiles').update({ avatar_url }).eq('id', state.user.id);
    if (error) throw error;
  } catch (err) {
    return toast('Erro na foto: ' + translateError(err), 'error');
  }
  state.profile.avatar_url = avatar_url;
  state.profiles.set(state.user.id, { ...state.profiles.get(state.user.id), avatar_url });
  if (safeUrl(old)) supabase.storage.from(BUCKET).remove([decodeURIComponent(old.slice(PUBLIC_PREFIX.length))]).catch(() => {});
  $('#set-avatar').innerHTML = avatar(state.user.id, state.profile.username, 'xl');
  $('#set-avatar-remove').classList.toggle('hidden', !avatar_url);
  renderMe();
  renderMembers();
  toast(avatar_url ? 'Foto atualizada!' : 'Foto removida.');
}

async function onNotifyToggle(e) {
  if (!e.target.checked) { prefs.notify = false; savePrefs(); return; }
  if (!('Notification' in window)) {
    e.target.checked = false;
    return toast('Este navegador não suporta notificações.', 'error');
  }
  const perm = await Notification.requestPermission();
  prefs.notify = perm === 'granted';
  e.target.checked = prefs.notify;
  savePrefs();
  if (!prefs.notify) toast('As notificações foram bloqueadas no navegador. Libere no cadeado da barra de endereço.', 'error');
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
    micDeviceId: prefs.micId,
    outputDeviceId: prefs.outId,
    noiseSuppression: prefs.noise,
    echoCancellation: prefs.echo,
    volumeFor: (uid) => (prefs.volumes[uid] ?? 100) / 100,
    ptt: prefs.ptt,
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
  state.focusKey = null;
  updateVoiceBar();
  trackLobby();
  beep(false);
  if (goBack && state.view === 'call') {
    const first = state.channels.find((c) => c.kind === 'text');
    first ? openChannel(first) : setView('empty');
  }
}

function openCallView(ch) {
  state.current = ch;
  setView('call');
  renderHeader();
  renderCall();
}

function updateVoiceBar() {
  const inCall = !!state.call;
  $('#voice-bar').classList.toggle('hidden', !inCall);
  $('#voice-channel-name').textContent = state.callChannel?.name || '';
  renderMe();
}

const micIsOn = () => (state.call ? state.call.micOn && !!state.call.micStream : state.micOn);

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
  const micOn = micIsOn();
  setBtn('#btn-mic', micOn ? 'mic' : 'mic-off', micOn ? '' : 'off', micOn ? 'Silenciar microfone (Ctrl+Shift+M)' : 'Ativar microfone (Ctrl+Shift+M)', 'icon-btn');
  setBtn('#btn-deafen', state.deafened ? 'headphones-off' : 'headphones', state.deafened ? 'off' : '',
    state.deafened ? 'Ativar áudio (Ctrl+Shift+D)' : 'Desativar áudio (Ctrl+Shift+D)', 'icon-btn');
}

function updateCallControls() {
  const c = state.call;
  if (!c) return;
  const mic = c.micOn && !!c.micStream;
  setBtn('#cc-mic', mic ? 'mic' : 'mic-off', mic ? '' : 'off', mic ? 'Silenciar' : 'Ativar microfone', 'ctrl');
  setBtn('#cc-cam', c.camStream ? 'video' : 'video-off', c.camStream ? 'on' : '', c.camStream ? 'Desligar câmera' : 'Ligar câmera', 'ctrl');
  setBtn('#cc-screen', 'screen', c.screenStream ? 'on' : '', c.screenStream ? 'Parar de transmitir' : 'Transmitir tela', 'ctrl');
  setBtn('#vb-cam', c.camStream ? 'video' : 'video-off', c.camStream ? 'on' : '', c.camStream ? 'Desligar câmera' : 'Ligar câmera', 'vb-btn');
  setBtn('#vb-screen', 'screen', c.screenStream ? 'on' : '', c.screenStream ? 'Parar de transmitir' : 'Transmitir tela', 'vb-btn');
  const st = $('#vb-status');
  const parts = c.participants();
  const bad = parts.some((p) => !p.isLocal && ['failed', 'disconnected'].includes(p.connState));
  const connecting = !c.ch || parts.some((p) => !p.isLocal && ['new', 'connecting'].includes(p.connState));
  st.textContent = bad ? 'Conexão instável' : connecting ? 'Conectando…' : 'Voz conectada';
  st.className = bad ? 'warn' : connecting ? 'muted' : 'ok';
}

async function toggleMic() {
  const turningOn = !micIsOn();
  if (state.call) {
    await state.call.toggleMic();
    state.micOn = state.call.micOn;
  } else {
    state.micOn = !state.micOn;
  }
  // como no Discord: ligar o microfone também tira o "ensurdecer"
  if (turningOn && state.deafened && micIsOn()) setDeafened(false);
  updateMeButtons();
  trackLobby();
}

function setDeafened(value) {
  state.deafened = value;
  state.call?.setDeafened(value);
  updateMeButtons();
  trackLobby();
  state.call?.emit();
}

// Ensurdecer também silencia o microfone; ao voltar, o microfone fica como estava
async function toggleDeafen() {
  if (!state.deafened) {
    state.micBeforeDeaf = micIsOn();
    setDeafened(true);
    if (micIsOn()) await toggleMic();
  } else {
    setDeafened(false);
    if (state.micBeforeDeaf && !micIsOn()) await toggleMic();
  }
  sfx(state.deafened ? 'leave' : 'join');
}

// Botão de transmitir: escolhe a qualidade antes (como no Discord)
function onScreenButton(anchor) {
  const c = state.call;
  if (!c) return;
  if (c.screenStream) { c.stopScreen(); return; }
  const hint = { '720p30': 'Economiza internet', '1080p30': 'Ideal para textos e programas',
    '1080p60': 'Ideal para jogos e vídeos', source: 'Máxima qualidade (precisa de internet boa)' };
  const el = document.createElement('div');
  el.className = 'menu';
  el.innerHTML = `<div class="menu-title">Qualidade da transmissão</div>` +
    Object.entries(SCREEN_QUALITY).map(([k, q]) => `
      <button data-q="${k}" class="${prefs.screenQuality === k ? 'active' : ''}">${icon('screen')}
        <span><strong>${q.label}</strong><small>${hint[k]}</small></span></button>`).join('') +
    `<small class="menu-hint">Para enviar o som, marque "Compartilhar áudio" na janela que o navegador abrir.</small>`;
  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-q]');
    if (!b) return;
    prefs.screenQuality = b.dataset.q;
    savePrefs();
    closePopover();
    c.toggleScreen(b.dataset.q);
  });
  openPopover(el, anchor);
}

// "Aperte para falar"
const isTypingTarget = (t) => t?.closest?.('input, textarea, select, [contenteditable="true"]');
function onPttKey(e, down) {
  if (!prefs.ptt || !state.call || e.code !== prefs.pttKey) return;
  if (down && e.repeat) { if (!isTypingTarget(e.target)) e.preventDefault(); return; }
  if (!isTypingTarget(e.target)) e.preventDefault();
  state.call.setPttHeld(down);
}

function renderPttSettings() {
  $('#set-mode-ptt').checked = prefs.ptt;
  $('#set-mode-vad').checked = !prefs.ptt;
  $('#set-ptt-row').classList.toggle('hidden', !prefs.ptt);
  $('#set-ptt-key').textContent = prefs.pttLabel || prefs.pttKey;
}

function recordPttKey() {
  const b = $('#set-ptt-key');
  b.textContent = 'Pressione uma tecla…';
  const onKey = (e) => {
    e.preventDefault();
    e.stopPropagation();
    document.removeEventListener('keydown', onKey, true);
    if (e.key !== 'Escape') {
      prefs.pttKey = e.code;
      prefs.pttLabel = e.key === ' ' ? 'Espaço' : e.key.length === 1 ? e.key.toUpperCase() : e.key;
      savePrefs();
    }
    renderPttSettings();
  };
  document.addEventListener('keydown', onKey, true);
}

function openVolume(userId, name, anchor) {
  const v = prefs.volumes[userId] ?? 100;
  const el = document.createElement('div');
  el.className = 'vol-pop';
  el.innerHTML = `<strong>Volume de ${esc(name)}</strong>
    <div class="vol-row"><input type="range" min="0" max="100" step="5" value="${v}"><span>${v}%</span></div>`;
  el.querySelector('input').addEventListener('input', (e) => {
    const val = Number(e.target.value);
    if (val === 100) delete prefs.volumes[userId]; else prefs.volumes[userId] = val;
    savePrefs();
    el.querySelector('span').textContent = `${val}%`;
    state.call?.applyVolumes();
  });
  openPopover(el, anchor);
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
  const lobbyKey = `${c.micOn}|${!!c.micStream}|${!!c.screenStream}|${!!c.camStream}|${c.deafened}`;
  if (lobbyKey !== lastLobbyKey) { lastLobbyKey = lobbyKey; trackLobby(); }
  renderVoiceMembers();
  if (state.view !== 'call') return;

  const grid = $('#call-grid');
  const parts = c.participants();
  const wanted = [];
  for (const p of parts) if (p.screen) wanted.push({ key: `${p.id}:screen`, p, kind: 'screen', stream: p.screen });
  for (const p of parts) wanted.push({ key: `${p.id}:user`, p, kind: 'user', stream: p.cam });

  const keys = new Set(wanted.map((w) => w.key));
  for (const [k, el] of tiles) if (!keys.has(k)) { el.remove(); tiles.delete(k); }

  // Destaque: o que a pessoa clicou; senão, a primeira transmissão de tela (de outra pessoa, se houver)
  let focus = null;
  if (state.focusKey !== 'grid') {
    focus = keys.has(state.focusKey) ? state.focusKey
      : (wanted.find((w) => w.kind === 'screen' && !w.p.isLocal) || wanted.find((w) => w.kind === 'screen'))?.key ?? null;
  }
  if (focus) wanted.sort((a, b) => (b.key === focus) - (a.key === focus));

  wanted.forEach((w, i) => {
    let el = tiles.get(w.key);
    if (!el) { el = createTile(w.kind, w.key); tiles.set(w.key, el); }
    updateTile(el, w);
    el.classList.toggle('focused', w.key === focus);
    if (grid.children[i] !== el) {
      grid.insertBefore(el, grid.children[i] || null);
      const v = el.querySelector('video');
      if (v.srcObject) v.play().catch(() => {});
    }
  });
  grid.classList.toggle('focus', !!focus);
  grid.dataset.count = wanted.length;
  const gridBtn = $('#cc-grid');
  setBtn('#cc-grid', focus ? 'grid' : 'eye', '', focus ? 'Ver todos em grade' : 'Destacar transmissão', 'ctrl');
  gridBtn.classList.toggle('hidden', wanted.length < 2);
}

// Clicar num quadro deixa ele em destaque; clicar de novo volta para a grade
function toggleFocus(key) {
  const el = tiles.get(key);
  state.focusKey = el?.classList.contains('focused') ? 'grid' : key;
  renderCall();
}

function toggleGridView() {
  const focused = [...tiles.values()].some((el) => el.classList.contains('focused'));
  state.focusKey = focused ? 'grid' : null;
  renderCall();
}

function createTile(kind, key) {
  const el = document.createElement('div');
  el.className = `tile ${kind}`;
  el.innerHTML = `
    <video autoplay playsinline muted></video>
    <div class="tile-avatar"></div>
    ${kind === 'screen' ? '<span class="live tile-live">AO VIVO</span>' : ''}
    <div class="tile-label"><span class="tile-mic"></span><span class="tile-name"></span><span class="tile-state"></span></div>
    <button class="tile-vol" title="Volume desta pessoa">${icon('volume')}</button>
    <button class="tile-full" title="Tela cheia">${icon('maximize')}</button>`;
  const full = () => (document.fullscreenElement ? document.exitFullscreen() : el.requestFullscreen?.());
  el.querySelector('.tile-full').addEventListener('click', full);
  el.querySelector('.tile-vol').addEventListener('click', (e) => openVolume(el.dataset.uid, el.dataset.name, e.currentTarget));
  el.addEventListener('click', (e) => { if (!e.target.closest('button') && !document.fullscreenElement) toggleFocus(key); });
  el.addEventListener('dblclick', (e) => { if (!e.target.closest('button')) full(); });
  return el;
}

function updateTile(el, { p, kind, stream }) {
  const video = el.querySelector('video');
  if (video.srcObject !== (stream || null)) {
    video.srcObject = stream || null;
    if (stream) video.play().catch(() => {});
  }
  el.dataset.uid = p.userId;
  el.dataset.name = p.name;
  el.classList.toggle('remote', !p.isLocal);
  el.classList.toggle('has-video', !!stream);
  el.classList.toggle('mirror', kind === 'user' && p.isLocal);
  el.classList.toggle('speaking', kind === 'user' && p.speaking);

  const av = el.querySelector('.tile-avatar');
  if (av.dataset.uid !== p.userId) { av.innerHTML = avatar(p.userId, p.name, 'xl'); av.dataset.uid = p.userId; }

  const you = p.isLocal ? ' (você)' : '';
  el.querySelector('.tile-name').textContent = kind === 'screen' ? `Tela de ${p.name}${you}` : `${p.name}${you}`;

  const mic = el.querySelector('.tile-mic');
  const micKey = kind !== 'user' ? '' : p.deaf ? 'deaf' : !p.mic ? 'mute' : '';
  if (mic.dataset.v !== micKey) {
    mic.innerHTML = micKey === 'deaf' ? icon('headphones-off') : micKey === 'mute' ? icon('mic-off') : '';
    mic.dataset.v = micKey;
  }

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
  $('#waiting-invite').addEventListener('submit', useInviteFromWaiting);

  // convites
  $('#btn-invite').addEventListener('click', openInviteDialog);
  $('#invite-copy').addEventListener('click', copyInvite);
  $('#invite-new').addEventListener('click', createInvite);
  $('#invite-hours').addEventListener('change', createInvite);
  $('#invite-uses').addEventListener('change', createInvite);
  $('#invite-list').addEventListener('click', onInviteListClick);

  // painel do usuário
  $('#btn-mic').addEventListener('click', toggleMic);
  $('#btn-deafen').addEventListener('click', toggleDeafen);
  $('#btn-settings').addEventListener('click', () => openSettings());
  $('#me-info').addEventListener('click', () => openSettings('account'));
  $('#me-avatar').addEventListener('click', (e) => openStatusMenu(e.currentTarget));
  $('#btn-admin').addEventListener('click', openAdmin);
  $('#btn-menu').addEventListener('click', () => document.body.classList.toggle('nav-open'));
  $('#btn-members').addEventListener('click', toggleMembers);
  $('#btn-new-dm').addEventListener('click', openDMDialog);

  // canais
  $$('.add-channel').forEach((b) => b.addEventListener('click', () => openChannelDialog(b.dataset.kind)));
  $('#channel-form').addEventListener('submit', saveChannel);
  $$('dialog [data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));
  $('#admin-list').addEventListener('click', onAdminClick);
  $$('.members ul').forEach((ul) => ul.addEventListener('click', (e) => {
    const li = e.target.closest('[data-uid]');
    if (li) openProfile(li.dataset.uid, li);
  }));
  $('#header-title').addEventListener('click', (e) => {
    const n = e.target.closest('[data-uid]');
    if (n) openProfile(n.dataset.uid, n);
  });

  // mensagens
  const list = $('#messages');
  list.addEventListener('click', onMessagesClick);
  list.addEventListener('scroll', () => {
    state.stick = isAtBottom();
    if (list.scrollTop < 200) loadOlder();
  }, { passive: true });
  list.addEventListener('load', () => { if (state.stick) scrollToBottom(); }, true); // imagens carregando
  list.addEventListener('input', (e) => {
    if (!e.target.matches('.edit-box')) return;
    state.editDraft = e.target.value;
    autoGrowEl(e.target, 300);
  });
  list.addEventListener('keydown', (e) => {
    if (!e.target.matches('.edit-box')) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); saveEdit(); }
    else if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); }
  });

  // escrever
  const input = $('#message-input');
  $('#message-form').addEventListener('submit', sendMessage);
  input.addEventListener('input', () => { autoGrowEl(input); updateMentionPopup(); sendTyping(); });
  input.addEventListener('keydown', onComposerKey);
  input.addEventListener('click', updateMentionPopup);
  input.addEventListener('blur', () => setTimeout(closeMention, 150));
  input.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) { e.preventDefault(); addFiles(files); }
  });
  $('#mention-popup').addEventListener('mousedown', (e) => {
    const b = e.target.closest('[data-i]');
    if (b) { e.preventDefault(); pickMention(Number(b.dataset.i)); }
  });
  $('#btn-attach').addEventListener('click', () => $('#file-input').click());
  $('#file-input').addEventListener('change', (e) => { addFiles([...e.target.files]); e.target.value = ''; });
  $('#pending-files').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const id = b.closest('.pending').dataset.id;
    const p = state.pending.find((x) => x.id === id);
    if (p?.preview) URL.revokeObjectURL(p.preview);
    state.pending = state.pending.filter((x) => x.id !== id);
    renderPending();
  });
  $('#btn-emoji').addEventListener('click', (e) => {
    openPopover(buildEmojiPicker((emoji) => insertAtCaret(input, emoji)), e.currentTarget);
  });
  $('#reply-cancel').addEventListener('click', cancelReply);

  // arrastar arquivos para o chat
  const chat = $('#chat-view');
  let dragDepth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  chat.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; dragDepth++; chat.classList.add('dragging'); });
  chat.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  chat.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; chat.classList.remove('dragging'); } });
  chat.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    chat.classList.remove('dragging');
    addFiles([...e.dataTransfer.files]);
  });

  // busca, fixadas, resultados, DMs
  $('#search-form').addEventListener('submit', runSearch);
  $('#btn-pins').addEventListener('click', showPins);
  $('#results-list').addEventListener('click', (e) => {
    if (e.target.closest('a, .spoiler')) return;
    const r = e.target.closest('.result');
    if (!r) return;
    $('#results-dialog').close();
    goToMessage(r.dataset.ch, r.dataset.id);
  });
  $('#dm-filter').addEventListener('input', renderDMPicker);
  $('#dm-list').addEventListener('click', (e) => {
    const b = e.target.closest('[data-uid]');
    if (!b) return;
    $('#dm-dialog').close();
    openDM(b.dataset.uid);
  });
  $('#lightbox').addEventListener('click', (e) => { if (e.target.id === 'lightbox') e.target.close(); });

  // configurações
  $('.settings-nav').addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab]');
    if (b) showSettingsTab(b.dataset.tab);
  });
  $('#set-logout').addEventListener('click', () => { if (confirm('Sair da sua conta?')) logout(); });
  $('#profile-form').addEventListener('submit', saveProfile);
  $('#set-avatar-btn').addEventListener('click', () => $('#set-avatar-file').click());
  $('#set-avatar-file').addEventListener('change', (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) setAvatar(f);
  });
  $('#set-avatar-remove').addEventListener('click', () => setAvatar(null));
  $('#set-mic').addEventListener('change', (e) => {
    prefs.micId = e.target.value; savePrefs();
    state.call?.updateMic({ deviceId: prefs.micId });
  });
  $('#set-out').addEventListener('change', (e) => {
    prefs.outId = e.target.value; savePrefs();
    state.call?.setOutput(prefs.outId);
  });
  $('#set-noise').addEventListener('change', (e) => {
    prefs.noise = e.target.checked; savePrefs();
    state.call?.updateMic({ noiseSuppression: prefs.noise });
  });
  $('#set-echo').addEventListener('change', (e) => {
    prefs.echo = e.target.checked; savePrefs();
    state.call?.updateMic({ echoCancellation: prefs.echo });
  });
  $$('input[name="set-mode"]').forEach((r) => r.addEventListener('change', (e) => {
    prefs.ptt = e.target.value === 'ptt';
    savePrefs();
    state.call?.setPtt(prefs.ptt);
    renderPttSettings();
  }));
  $('#set-ptt-key').addEventListener('click', recordPttKey);
  $('#set-sounds').addEventListener('change', (e) => { prefs.sounds = e.target.checked; savePrefs(); });
  $('#set-notify').addEventListener('change', onNotifyToggle);

  // chamada
  $('#cc-mic').addEventListener('click', toggleMic);
  $('#cc-cam').addEventListener('click', () => state.call?.toggleCam());
  $('#cc-screen').addEventListener('click', (e) => onScreenButton(e.currentTarget));
  $('#cc-grid').addEventListener('click', toggleGridView);
  $('#cc-leave').addEventListener('click', () => leaveVoice());
  $('#vb-leave').addEventListener('click', () => leaveVoice());
  $('#vb-cam').addEventListener('click', () => state.call?.toggleCam());
  $('#vb-screen').addEventListener('click', (e) => onScreenButton(e.currentTarget));
  $('#vb-info').addEventListener('click', () => { if (state.callChannel) openCallView(state.callChannel); });

  // aperte para falar
  document.addEventListener('keydown', (e) => onPttKey(e, true));
  document.addEventListener('keyup', (e) => onPttKey(e, false));
  window.addEventListener('blur', () => state.call?.setPttHeld(false));

  // atalhos de teclado
  document.addEventListener('keydown', (e) => {
    if (!state.profile || !(e.ctrlKey || e.metaKey) || !e.shiftKey) return;
    const k = e.key.toLowerCase();
    if (k === 'm') { e.preventDefault(); toggleMic(); }
    else if (k === 'd') { e.preventDefault(); toggleDeafen(); }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.view === 'chat' && state.current) markRead(state.current.id);
  });
  window.addEventListener('beforeunload', () => { state.call?.leave(); });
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
  captureInviteFromUrl();

  if (!isConfigured) {
    showScreen('auth-screen');
    authMsg('Falta configurar: preencha SUPABASE_URL e SUPABASE_ANON_KEY no arquivo js/config.js (veja o README).', 'error');
    $('#auth-submit').disabled = true;
    return;
  }

  try {
    const { data: { session } } = await supabase.auth.getSession();
    if (session) await afterLogin(session);
    else { showScreen('auth-screen'); showInviteBanner(); }
  } catch (e) {
    showScreen('auth-screen');
    authMsg('Erro ao conectar ao Supabase: ' + (e?.message || e), 'error');
  }
}

init();
