const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawn } = require('child_process');
const { WebSocketServer, WebSocket } = require('ws');
const { MediaServer, MEDIA_PORT, MEDIA_PUBLIC_PORT } = require('./media');

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const STATE_PATH = path.join(DATA_DIR, 'state.json');
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const sessions = new Map();
const media = new MediaServer();
const clients = new Set();
const replyGrants = new Map();
const activeCalls = new Map();
const loginAttempts = new Map();
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_HOURS || 24) * 60 * 60 * 1000;
const MAX_BODY_BYTES = 64 * 1024;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILURES = 8;
let tunnelProcess = null;
let tunnelRestartTimer = null;
let tunnelStopping = false;
let tunnelState = { status: 'stopped', url: '', message: 'Túnel ainda não iniciado.', startedAt: null };

const securityHeaders = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Permissions-Policy': 'microphone=(self), camera=()' };
// O app Android/iPhone (Capacitor) carrega a interface localmente e chama a API deste servidor.
// A autenticação usa token Bearer (sem cookies), então liberar CORS para /api é seguro.
const corsHeaders = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS', 'Access-Control-Max-Age': '600' };

const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

function passwordRecord(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { passwordSalt: salt, passwordHash: crypto.scryptSync(password, salt, 64).toString('hex') };
}

function initialState() {
  return {
    stationName: 'Santtos Intercom',
    arAudio: { enabled: false, name: 'Áudio do AR' },
    channels: [
      { id: 'direcao', name: 'Direção' }, { id: 'cameras', name: 'Câmeras' },
      { id: 'reporteres', name: 'Repórteres' }, { id: 'producao', name: 'Produção' }
    ],
    roles: [
      { id: 'diretor', name: 'Diretor', listen: ['direcao', 'cameras', 'reporteres', 'producao'], talk: ['direcao', 'cameras', 'reporteres', 'producao'], talkAll: true },
      { id: 'camera', name: 'Câmera', listen: ['direcao', 'cameras'], talk: ['cameras'], talkAll: false },
      { id: 'reporter', name: 'Repórter', listen: ['direcao', 'reporteres'], talk: [], talkAll: false },
      { id: 'producao', name: 'Produção', listen: ['direcao', 'producao'], talk: ['producao'], talkAll: false }
    ],
    users: [
      { id: crypto.randomUUID(), username: 'admin', displayName: 'Administrador', roleId: 'diretor', admin: true, ...passwordRecord('2468') }
    ]
  };
}

function loadState() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(STATE_PATH)) fs.writeFileSync(STATE_PATH, `${JSON.stringify(initialState(), null, 2)}\n`);
  return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
}
let state = loadState();
if (!state.arAudio) { state.arAudio = { enabled: false, name: 'Áudio do AR' }; saveState(); }
if (!state.users?.some(user => user.admin)) {
  state.users = state.users || [];
  state.users.push({ id: crypto.randomUUID(), username: 'admin', displayName: 'Administrador', roleId: 'diretor', admin: true, ...passwordRecord('2468') });
  saveState();
}
function saveState() { fs.writeFileSync(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`); }

function safeFile(url) {
  const pathname = new URL(url, 'http://localhost').pathname;
  const requested = pathname === '/' ? '/index.html' : pathname;
  const file = path.resolve(PUBLIC_DIR, `.${requested}`);
  return file === PUBLIC_DIR || file.startsWith(PUBLIC_DIR + path.sep) ? file : null;
}

function json(res, status, value) {
  res.writeHead(status, { ...securityHeaders, ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

function body(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0, done = false;
    const fail = error => { if (!done) { done = true; reject(error); } };
    req.on('data', chunk => {
      size += chunk.length;
      if (done) return;
      // Descarta o restante sem destruir o socket, para o cliente receber o 413.
      if (size > MAX_BODY_BYTES) { chunks.length = 0; fail(new HttpError(413, 'Requisição muito grande.')); return; }
      chunks.push(chunk);
    });
    req.on('error', fail);
    req.on('aborted', () => fail(new HttpError(400, 'Requisição interrompida.')));
    req.on('end', () => {
      if (done) return; done = true;
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        resolve(value && typeof value === 'object' && !Array.isArray(value) ? value : {});
      } catch { reject(new HttpError(400, 'JSON inválido.')); }
    });
  });
}

function clientIp(req) { return String(req.socket.remoteAddress || 'unknown'); }
function loginBlocked(ip) {
  const entry = loginAttempts.get(ip);
  if (!entry) return false;
  if (Date.now() - entry.first > LOGIN_WINDOW_MS) { loginAttempts.delete(ip); return false; }
  return entry.count >= LOGIN_MAX_FAILURES;
}
function registerLoginFailure(ip) {
  const entry = loginAttempts.get(ip);
  if (!entry || Date.now() - entry.first > LOGIN_WINDOW_MS) loginAttempts.set(ip, { first: Date.now(), count: 1 });
  else entry.count++;
}

function createSession(user) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { token, user, createdAt: Date.now(), lastSeen: Date.now() });
  return token;
}

function activeTokens() { const tokens = new Set(); for (const client of clients) if (client.token) tokens.add(client.token); return tokens; }
function pruneSessions() {
  const now = Date.now(), inUse = activeTokens();
  for (const [token, session] of sessions) if (!inUse.has(token) && now - session.lastSeen > SESSION_TTL_MS) sessions.delete(token);
  for (const [ip, entry] of loginAttempts) if (now - entry.first > LOGIN_WINDOW_MS) loginAttempts.delete(ip);
}

function verifyPassword(user, password) {
  try {
    const supplied = crypto.scryptSync(String(password || ''), user.passwordSalt, 64);
    const expected = Buffer.from(user.passwordHash, 'hex');
    return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
  } catch { return false; }
}

function sessionFrom(req) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const session = sessions.get(token);
  if (session) session.lastSeen = Date.now();
  return session;
}

function publicState() {
  return {
    stationName: state.stationName,
    arAudio: state.arAudio,
    channels: state.channels,
    roles: state.roles
  };
}

function adminSession(req) {
  const session = sessionFrom(req);
  return session?.user?.admin ? session : null;
}

function idList(value) { return Array.isArray(value) ? value.map(String) : []; }

function channelName(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').slice(0, 40);
}

function channelId(name) {
  const base = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'canal';
  let id = base, suffix = 2;
  while (state.channels.some(channel => channel.id === id)) id = `${base}-${suffix++}`;
  return id;
}

function notifyConfigurationChanged() {
  broadcast({ type: 'configuration-updated' });
}

function cloudflaredPath() {
  return process.env.CLOUDFLARED_PATH || path.join(ROOT, 'cloudflared.exe');
}

function tunnelAvailable() {
  const executable = cloudflaredPath();
  return fs.existsSync(executable) && (process.platform === 'win32' || process.env.CLOUDFLARED_AUTOSTART === '1');
}

function stopQuickTunnel(intentional = true) {
  tunnelStopping = intentional;
  clearTimeout(tunnelRestartTimer); tunnelRestartTimer = null;
  const running = tunnelProcess; tunnelProcess = null;
  if (running && !running.killed) running.kill();
}

function startQuickTunnel() {
  stopQuickTunnel(false); tunnelStopping = false;
  if (!tunnelAvailable()) {
    tunnelState = { status: 'unavailable', url: '', message: 'cloudflared.exe não foi encontrado no pacote do servidor.', startedAt: null };
    return tunnelState;
  }
  tunnelState = { status: 'starting', url: '', message: 'Gerando endereço HTTPS…', startedAt: Date.now() };
  const child = spawn(cloudflaredPath(), ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', `http://127.0.0.1:${PORT}`], { cwd: ROOT, windowsHide: true });
  tunnelProcess = child;
  const consume = chunk => {
    const output = String(chunk || '');
    const match = output.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
    if (match && child === tunnelProcess) tunnelState = { status: 'online', url: match[0], message: 'Acesso externo disponível.', startedAt: tunnelState.startedAt };
    else if (child === tunnelProcess && /error|failed|unable/i.test(output)) tunnelState.message = output.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0].slice(0, 240);
  };
  child.stdout.on('data', consume); child.stderr.on('data', consume);
  child.on('error', error => { if (child === tunnelProcess) tunnelState = { status: 'error', url: '', message: error.message, startedAt: null }; });
  child.on('exit', () => {
    if (child !== tunnelProcess) return;
    tunnelProcess = null;
    if (tunnelStopping) return;
    tunnelState = { status: 'reconnecting', url: '', message: 'Túnel desconectado. Tentando novamente…', startedAt: null };
    tunnelRestartTimer = setTimeout(startQuickTunnel, 5000);
  });
  return tunnelState;
}

async function api(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'OPTIONS') { res.writeHead(204, corsHeaders); return res.end(); }
  if (req.method === 'GET' && url.pathname === '/api/bootstrap') {
    return json(res, 200, { stationName: state.stationName, roles: state.roles.map(({ id, name }) => ({ id, name })) });
  }
  if (req.method === 'POST' && url.pathname === '/api/login') {
    const input = await body(req);
    const displayName = String(input.displayName || '').trim().slice(0, 40);
    const role = state.roles.find(item => item.id === input.roleId);
    if (displayName.length < 2) return json(res, 400, { error: 'Informe seu nome.' });
    if (!role) return json(res, 400, { error: 'Escolha uma função válida.' });
    const user = { id: crypto.randomUUID(), username: '', displayName, roleId: role.id, admin: false };
    const token = createSession(user);
    return json(res, 200, { token, user, role, channels: state.channels, arAudio: state.arAudio, stationName: state.stationName, iceServers: config.iceServers });
  }
  if (req.method === 'POST' && url.pathname === '/api/logout') {
    const session = sessionFrom(req);
    if (session) sessions.delete(session.token);
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && url.pathname === '/api/admin/login') {
    const ip = clientIp(req);
    if (loginBlocked(ip)) return json(res, 429, { error: 'Muitas tentativas incorretas. Aguarde alguns minutos.' });
    const input = await body(req);
    const username = String(input.username || '').toLowerCase();
    const user = state.users.find(item => item.admin && item.username.toLowerCase() === username);
    if (!user || !verifyPassword(user, input.password)) { registerLoginFailure(ip); return json(res, 401, { error: 'Usuário ou senha de gerenciamento incorretos.' }); }
    loginAttempts.delete(ip);
    const safeUser = { id: user.id, username: user.username, displayName: user.displayName, roleId: user.roleId, admin: true };
    const token = createSession(safeUser);
    return json(res, 200, { token, user: safeUser, defaultPassword: verifyPassword(user, '2468') });
  }
  if (url.pathname === '/api/health') {
    return json(res, 200, { ok: true, participants: clients.size, uptime: Math.floor(process.uptime()), media: Boolean(media.router) });
  }
  if (url.pathname.startsWith('/api/admin/') && !adminSession(req)) return json(res, 401, { error: 'Entre no gerenciamento para continuar.' });
  if (req.method === 'GET' && url.pathname === '/api/admin/state') return json(res, 200, publicState());
  if (req.method === 'POST' && url.pathname === '/api/admin/password') {
    const input = await body(req); const session = adminSession(req);
    const user = state.users.find(item => item.id === session.user.id);
    if (!user || !verifyPassword(user, input.currentPassword)) return json(res, 400, { error: 'A senha atual está incorreta.' });
    const next = String(input.newPassword || '');
    if (next.length < 6) return json(res, 400, { error: 'A nova senha precisa ter pelo menos 6 caracteres.' });
    Object.assign(user, passwordRecord(next)); saveState();
    for (const [token, item] of sessions) if (item.user.id === user.id && token !== session.token) sessions.delete(token);
    return json(res, 200, { ok: true });
  }
  if (req.method === 'GET' && url.pathname === '/api/admin/tunnel/status') return json(res, 200, { ...tunnelState, lanUrls: localAddresses(), media: { ...media.addresses, port: MEDIA_PORT, publicPort: MEDIA_PUBLIC_PORT, online: Boolean(media.router) } });
  if (req.method === 'GET' && url.pathname === '/api/admin/media/routing') {
    // Diagnóstico: para cada fonte de áudio ativa, quem o servidor de mídia libera para ouvir.
    const routing = [...clients].filter(client => client.talkingOn || client.user.sourceType === 'ar')
      .map(client => ({ id: client.id, name: client.user.displayName, channelId: client.talkingOn || 'ar', listeners: [...desiredListeners(client.id)] }));
    return json(res, 200, { routing, flows: media.flows(), peers: await media.peerStats() });
  }
  if (req.method === 'POST' && url.pathname === '/api/admin/tunnel/restart') {
    startQuickTunnel(); return json(res, 202, tunnelState);
  }
  if (req.method === 'POST' && url.pathname === '/api/admin/ar-audio') {
    const input = await body(req);
    const name = String(input.name || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    if (name.length < 2) return json(res, 400, { error: 'Informe um nome para a fonte de áudio.' });
    state.arAudio = { enabled: Boolean(input.enabled), name };
    saveState(); broadcast({ type: 'ar-audio-configuration', arAudio: state.arAudio });
    return json(res, 200, publicState());
  }
  if (req.method === 'POST' && url.pathname === '/api/admin/ar-session') {
    if (!state.arAudio.enabled) return json(res, 400, { error: 'Ative o Áudio do AR antes de iniciar a fonte.' });
    const user = { id: crypto.randomUUID(), username: '', displayName: state.arAudio.name, roleId: 'ar-source', admin: false, sourceType: 'ar' };
    const token = createSession(user);
    return json(res, 200, { token, user, iceServers: config.iceServers });
  }
  if (req.method === 'POST' && url.pathname === '/api/admin/role') {
    const input = await body(req);
    const role = state.roles.find(item => item.id === input.id);
    if (!role) return json(res, 404, { error: 'Função não encontrada.' });
    const listen = idList(input.listen), talk = idList(input.talk);
    role.listen = state.channels.filter(channel => listen.includes(channel.id)).map(channel => channel.id);
    role.talk = state.channels.filter(channel => talk.includes(channel.id)).map(channel => channel.id);
    role.talkAll = Boolean(input.talkAll); saveState(); notifyConfigurationChanged();
    return json(res, 200, publicState());
  }
  if (req.method === 'POST' && url.pathname === '/api/admin/channel') {
    const input = await body(req); const name = channelName(input.name);
    if (name.length < 2) return json(res, 400, { error: 'Informe um nome de canal com pelo menos 2 caracteres.' });
    if (state.channels.some(channel => channel.name.toLowerCase() === name.toLowerCase())) return json(res, 409, { error: 'Já existe um canal com esse nome.' });
    state.channels.push({ id: channelId(name), name }); saveState(); notifyConfigurationChanged();
    return json(res, 201, publicState());
  }
  if (req.method === 'PUT' && url.pathname === '/api/admin/channel') {
    const input = await body(req); const name = channelName(input.name);
    const channel = state.channels.find(item => item.id === input.id);
    if (!channel) return json(res, 404, { error: 'Canal não encontrado.' });
    if (name.length < 2) return json(res, 400, { error: 'Informe um nome de canal com pelo menos 2 caracteres.' });
    if (state.channels.some(item => item.id !== channel.id && item.name.toLowerCase() === name.toLowerCase())) return json(res, 409, { error: 'Já existe um canal com esse nome.' });
    channel.name = name; saveState(); notifyConfigurationChanged();
    return json(res, 200, publicState());
  }
  if (req.method === 'DELETE' && url.pathname === '/api/admin/channel') {
    const input = await body(req); const channel = state.channels.find(item => item.id === input.id);
    if (!channel) return json(res, 404, { error: 'Canal não encontrado.' });
    if (state.channels.length === 1) return json(res, 400, { error: 'O intercom precisa manter pelo menos um canal.' });
    const rolesUsingChannel = state.roles.filter(role => role.listen.includes(channel.id) || role.talk.includes(channel.id)).map(role => role.name);
    if (rolesUsingChannel.length && input.force !== true) return json(res, 409, { error: `Este canal está ligado às funções: ${rolesUsingChannel.join(', ')}.`, requiresConfirmation: true });
    state.channels = state.channels.filter(item => item.id !== channel.id);
    state.roles.forEach(role => { role.listen = role.listen.filter(id => id !== channel.id); role.talk = role.talk.filter(id => id !== channel.id); });
    saveState(); notifyConfigurationChanged();
    return json(res, 200, publicState());
  }
  return json(res, 404, { error: 'Rota não encontrada.' });
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.url.startsWith('/api/')) return await api(req, res);
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405, securityHeaders).end();
    const file = safeFile(req.url);
    if (!file) return res.writeHead(403, securityHeaders).end('Acesso negado');
    fs.readFile(file, (error, data) => {
      if (error) return res.writeHead(404, securityHeaders).end('Arquivo não encontrado');
      res.writeHead(200, { ...securityHeaders, 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' }); res.end(req.method === 'HEAD' ? undefined : data);
    });
  } catch (error) {
    if (res.headersSent) return res.end();
    if (error instanceof HttpError) { if (error.status === 413) res.setHeader('Connection', 'close'); return json(res, error.status, { error: error.message }); }
    console.error(error); json(res, 500, { error: 'Erro interno.' });
  }
});

const wss = new WebSocketServer({ server, maxPayload: 256 * 1024 });
function send(ws, payload) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload)); }
function profile(ws) {
  const role = state.roles.find(item => item.id === ws.user.roleId);
  const roomIds = role ? [...new Set([...(role.listen || []), ...(role.talk || [])])] : [];
  return {
    id: ws.id, userId: ws.user.id, name: ws.user.displayName, roleId: ws.user.roleId,
    roleName: role?.name || (ws.user.sourceType === 'ar' ? 'Fonte de áudio' : 'Sem função'),
    rooms: roomIds.map(id => state.channels.find(channel => channel.id === id)?.name).filter(Boolean),
    sourceType: ws.user.sourceType || 'operator'
  };
}
function memberList() { return [...clients].filter(client => client.user).map(profile); }
function broadcast(payload, filter = () => true) { for (const client of clients) if (filter(client)) send(client, payload); }
function permissions(user) { return state.roles.find(role => role.id === user.roleId) || { listen: [], talk: [], talkAll: false }; }
// Isolamento de áudio: o servidor de mídia (media.js) só retoma o encaminhamento do microfone
// de quem fala para as conexões calculadas aqui. As demais não recebem nenhum pacote.
function hears(client, channelId) {
  if (!client.user || client.user.sourceType === 'ar') return false;
  const listener = permissions(client.user);
  return channelId === '__all__' ? listener.listen.length > 0 : listener.listen.includes(channelId);
}
function talkTargets(ws) {
  const channelId = ws.talkingOn;
  if (!channelId) return [];
  if (channelId === '__reply__') {
    const grant = replyGrants.get(ws.id);
    const director = grant && [...clients].find(client => client.id === grant.directorId);
    return director ? [director.id] : [];
  }
  return [...clients].filter(client => client !== ws && hears(client, channelId)).map(client => client.id);
}
function desiredListeners(speakerId) {
  const speaker = [...clients].find(client => client.id === speakerId);
  if (!speaker) return new Set();
  if (speaker.user.sourceType === 'ar') return new Set([...clients].filter(client => client.arListen && client.user.sourceType !== 'ar').map(client => client.id));
  return new Set(talkTargets(speaker));
}
media.desiredListeners = desiredListeners;
media.notify = (ws, payload) => send(ws, payload);
function sendTalkTargets(ws) { media.sync(ws.id); }
function refreshTalkTargets() { media.sync(); }

function leave(ws) {
  if (!clients.delete(ws)) return;
  for (const [targetId, grant] of replyGrants) {
    if (targetId === ws.id || grant.directorId === ws.id) {
      const target = [...clients].find(client => client.id === targetId);
      if (target) send(target, { type: 'reply-revoked' });
      replyGrants.delete(targetId);
    }
  }
  for (const [callId, call] of activeCalls) {
    if (call.callerId === ws.id || call.targetId === ws.id) {
      const otherId = call.callerId === ws.id ? call.targetId : call.callerId;
      const other = [...clients].find(client => client.id === otherId);
      if (other) send(other, { type: 'call-ended', callId, reason: 'disconnect' });
      clearTimeout(call.timer); activeCalls.delete(callId);
    }
  }
  ws.talkingOn = null;
  media.removePeer(ws);
  broadcast({ type: 'peer-left', id: ws.id }); broadcast({ type: 'members', members: memberList() });
  refreshTalkTargets();
}

wss.on('connection', ws => {
  ws.id = crypto.randomUUID();
  ws.on('message', raw => {
    let message; try { message = JSON.parse(raw); } catch { return; }
    if (!message || typeof message !== 'object') return;
    if (message.type === 'join') {
      if (ws.user) return;
      const session = sessions.get(String(message.token || ''));
      const user = session?.user;
      if (!user) return send(ws, { type: 'auth-error', message: 'Sessão inválida. Entre novamente.' });
      session.lastSeen = Date.now(); ws.token = session.token;
      if (user.sourceType === 'ar') {
        for (const client of clients) if (client.user?.sourceType === 'ar') client.close(4001, 'Nova fonte do AR conectada.');
      }
      ws.user = user;
      const existing = memberList(); clients.add(ws);
      send(ws, { type: 'joined', id: ws.id, userId: user.id, peers: existing, rtpCapabilities: media.rtpCapabilities });
      broadcast({ type: 'members', members: memberList() });
      refreshTalkTargets();
      return;
    }
    if (!ws.user) return;
    if (message.type === 'request') {
      const id = message.id;
      media.handle(ws, String(message.method || ''), message.data || {})
        .then(data => send(ws, { type: 'response', id, ok: true, data }))
        .catch(error => send(ws, { type: 'response', id, ok: false, error: error.message || 'Falha no servidor de mídia.' }));
      return;
    }
    if (message.type === 'ar-listen') {
      ws.arListen = message.enabled === true;
      for (const client of clients) if (client.user?.sourceType === 'ar') media.sync(client.id);
      return;
    }
    if (message.type === 'grant-reply') {
      const role = permissions(ws.user);
      if (!role.talkAll) return send(ws, { type: 'permission-error', message: 'Somente a direção pode liberar retornos.' });
      const target = [...clients].find(client => client.id === message.targetId);
      if (!target || target === ws) return send(ws, { type: 'permission-error', message: 'Usuário não está conectado.' });
      replyGrants.set(target.id, { directorId: ws.id, mode: 'once' });
      send(target, { type: 'reply-granted', directorId: ws.id, directorName: ws.user.displayName, mode: 'once' });
      send(ws, { type: 'reply-grant-status', targetId: target.id, active: true });
      return;
    }
    if (message.type === 'revoke-reply') {
      const grant = replyGrants.get(message.targetId);
      if (grant?.directorId === ws.id) {
        const target = [...clients].find(client => client.id === message.targetId);
        if (target) send(target, { type: 'reply-revoked' });
        replyGrants.delete(message.targetId);
        send(ws, { type: 'reply-grant-status', targetId: message.targetId, active: false });
        refreshTalkTargets();
      }
      return;
    }
    if (message.type === 'call-user') {
      const role = permissions(ws.user);
      if (!role.talkAll) return send(ws, { type: 'permission-error', message: 'Somente a direção pode chamar operadores.' });
      const target = [...clients].find(client => client.id === message.targetId);
      if (!target || target === ws) return send(ws, { type: 'call-status', status: 'unavailable', targetId: message.targetId });
      const previous = [...activeCalls.entries()].find(([, call]) => call.targetId === target.id);
      if (previous) {
        clearTimeout(previous[1].timer); activeCalls.delete(previous[0]);
        const previousCaller = [...clients].find(client => client.id === previous[1].callerId);
        if (previousCaller && previousCaller !== ws) send(previousCaller, { type: 'call-status', callId: previous[0], targetId: target.id, status: 'unavailable' });
      }
      const callId = crypto.randomUUID();
      const timer = setTimeout(() => {
        const call = activeCalls.get(callId); if (!call) return;
        activeCalls.delete(callId);
        send(ws, { type: 'call-status', callId, targetId: target.id, status: 'missed' });
        send(target, { type: 'call-ended', callId, reason: 'timeout' });
      }, 30000);
      activeCalls.set(callId, { callerId: ws.id, targetId: target.id, timer });
      send(target, { type: 'incoming-call', callId, callerId: ws.id, callerName: ws.user.displayName });
      send(ws, { type: 'call-status', callId, targetId: target.id, status: 'ringing' });
      return;
    }
    if (message.type === 'call-response') {
      const call = activeCalls.get(message.callId);
      if (!call || call.targetId !== ws.id) return;
      clearTimeout(call.timer); activeCalls.delete(message.callId);
      const caller = [...clients].find(client => client.id === call.callerId);
      const accepted = message.accepted === true;
      if (caller) send(caller, { type: 'call-status', callId: message.callId, targetId: ws.id, status: accepted ? 'accepted' : 'declined' });
      send(ws, { type: 'call-ended', callId: message.callId, reason: accepted ? 'accepted' : 'declined' });
      return;
    }
    if (message.type === 'talking') {
      const role = permissions(ws.user);
      const channelId = String(message.channelId || '');
      if (channelId === '__reply__') {
        const grant = replyGrants.get(ws.id);
        if (!grant) return send(ws, { type: 'permission-error', message: 'O retorno não está liberado.' });
        const director = [...clients].find(client => client.id === grant.directorId);
        ws.talkingOn = message.active ? channelId : null;
        sendTalkTargets(ws);
        if (director) send(director, { type: 'talking', id: ws.id, active: Boolean(message.active), channelId });
        send(ws, { type: 'talking', id: ws.id, active: Boolean(message.active), channelId });
        if (!message.active && grant.mode === 'once') {
          replyGrants.delete(ws.id);
          send(ws, { type: 'reply-revoked' });
          if (director) send(director, { type: 'reply-grant-status', targetId: ws.id, active: false });
        }
        return;
      }
      const allowed = channelId === '__all__' ? role.talkAll : role.talk.includes(channelId);
      if (!allowed) { ws.talkingOn = null; sendTalkTargets(ws); return send(ws, { type: 'permission-error', message: 'Você não pode falar nesse canal.' }); }
      ws.talkingOn = message.active ? channelId : null;
      sendTalkTargets(ws);
      broadcast({ type: 'talking', id: ws.id, active: Boolean(message.active), channelId }, client => client === ws || hears(client, channelId));
    }
  });
  ws.on('close', () => leave(ws)); ws.on('error', () => leave(ws));
});

const sessionSweep = setInterval(pruneSessions, 10 * 60 * 1000);
sessionSweep.unref();
const heartbeat = setInterval(() => {
  for (const client of wss.clients) {
    if (client.isAlive === false) { leave(client); client.terminate(); continue; }
    client.isAlive = false; client.ping();
  }
}, 20000);
wss.on('connection', client => { client.isAlive = true; client.on('pong', () => { client.isAlive = true; }); });
server.on('close', () => { clearInterval(heartbeat); clearInterval(sessionSweep); stopQuickTunnel(true); });

function localAddresses() {
  const addresses = [];
  try {
    for (const interfaces of Object.values(os.networkInterfaces())) {
      for (const item of interfaces || []) if (item.family === 'IPv4' && !item.internal) addresses.push(`http://${item.address}:${PORT}`);
    }
  } catch {}
  return addresses;
}

async function startServer() {
  try {
    const addresses = await media.start();
    console.log(`Servidor de mídia ativo: rede local ${addresses.lan.join(', ') || '(nenhum IP)'} porta ${MEDIA_PORT} UDP/TCP` + (addresses.public ? `; internet ${addresses.public}:${MEDIA_PUBLIC_PORT} (encaminhe UDP/TCP no roteador)` : ''));
  } catch (error) {
    console.error(`ERRO: não foi possível iniciar o servidor de mídia: ${error.message}`);
    console.error(`Verifique se as portas ${MEDIA_PORT}/${MEDIA_PUBLIC_PORT} estão livres e se "npm install" foi executado.`);
    process.exit(1);
  }
  server.listen(PORT, HOST, onListening);
}

function onListening() {
  console.log(`\nSanttos Intercom disponível neste PC:`);
  console.log(`  http://localhost:${PORT}`);
  const addresses = localAddresses();
  if (addresses.length) {
    console.log(`\nEndereço para os outros PCs da rede local:`);
    addresses.forEach(address => console.log(`  ${address}`));
  }
  console.log('\nMantenha esta janela aberta.\n');
  startQuickTunnel();
}
startServer();

function shutdown() {
  stopQuickTunnel(true);
  // server.close() espera todas as conexões terminarem; sem fechar os WebSockets o processo nunca encerrava.
  for (const client of wss.clients) client.terminate();
  wss.close();
  media.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, shutdown);
