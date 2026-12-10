const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawn } = require('child_process');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const STATE_PATH = path.join(DATA_DIR, 'state.json');
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const sessions = new Map();
const clients = new Set();
const replyGrants = new Map();
const activeCalls = new Map();
let tunnelProcess = null;
let tunnelRestartTimer = null;
let tunnelStopping = false;
let tunnelState = { status: 'stopped', url: '', message: 'Túnel ainda não iniciado.', startedAt: null };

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
  return file.startsWith(PUBLIC_DIR) ? file : null;
}

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

function body(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; if (raw.length > 1_000_000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(raw || '{}')); } catch (error) { reject(error); } });
  });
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
  return sessions.get(token);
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
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, { token, user, createdAt: Date.now() });
    return json(res, 200, { token, user, role, channels: state.channels, arAudio: state.arAudio, stationName: state.stationName, iceServers: config.iceServers });
  }
  if (req.method === 'POST' && url.pathname === '/api/admin/login') {
    const input = await body(req);
    const username = String(input.username || '').toLowerCase();
    const user = state.users.find(item => item.admin && item.username.toLowerCase() === username);
    if (!user || !verifyPassword(user, input.password)) return json(res, 401, { error: 'Usuário ou senha de gerenciamento incorretos.' });
    const token = crypto.randomBytes(32).toString('hex');
    const safeUser = { id: user.id, username: user.username, displayName: user.displayName, roleId: user.roleId, admin: true };
    sessions.set(token, { token, user: safeUser, createdAt: Date.now() });
    return json(res, 200, { token, user: safeUser });
  }
  if (url.pathname === '/api/health') {
    return json(res, 200, { ok: true, participants: clients.size, uptime: Math.floor(process.uptime()) });
  }
  if (url.pathname.startsWith('/api/admin/') && !adminSession(req)) return json(res, 401, { error: 'Entre no gerenciamento para continuar.' });
  if (req.method === 'GET' && url.pathname === '/api/admin/state') return json(res, 200, publicState());
  if (req.method === 'GET' && url.pathname === '/api/admin/tunnel/status') return json(res, 200, tunnelState);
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
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, { token, user, createdAt: Date.now() });
    return json(res, 200, { token, user, iceServers: config.iceServers });
  }
  if (req.method === 'POST' && url.pathname === '/api/admin/role') {
    const input = await body(req);
    const role = state.roles.find(item => item.id === input.id);
    if (!role) return json(res, 404, { error: 'Função não encontrada.' });
    role.listen = state.channels.filter(channel => input.listen?.includes(channel.id)).map(channel => channel.id);
    role.talk = state.channels.filter(channel => input.talk?.includes(channel.id)).map(channel => channel.id);
    role.talkAll = Boolean(input.talkAll); saveState();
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
    const file = safeFile(req.url);
    if (!file) return res.writeHead(403).end('Acesso negado');
    fs.readFile(file, (error, data) => {
      if (error) return res.writeHead(404).end('Arquivo não encontrado');
      res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' }); res.end(data);
    });
  } catch (error) { json(res, 500, { error: 'Erro interno.' }); }
});

const wss = new WebSocketServer({ server });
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
  broadcast({ type: 'peer-left', id: ws.id }); broadcast({ type: 'members', members: memberList() });
}

wss.on('connection', ws => {
  ws.id = crypto.randomUUID();
  ws.on('message', raw => {
    let message; try { message = JSON.parse(raw); } catch { return; }
    if (message.type === 'join') {
      const session = sessions.get(message.token);
      const user = session?.user;
      if (!user) return send(ws, { type: 'auth-error', message: 'Sessão inválida. Entre novamente.' });
      if (user.sourceType === 'ar') {
        for (const client of clients) if (client.user?.sourceType === 'ar') client.close(4001, 'Nova fonte do AR conectada.');
      }
      ws.user = user;
      const existing = memberList(); clients.add(ws);
      send(ws, { type: 'joined', id: ws.id, peers: existing });
      broadcast({ type: 'members', members: memberList() });
      return;
    }
    if (!ws.user) return;
    if (message.type === 'signal') {
      const target = [...clients].find(client => client.id === message.target);
      if (target) send(target, { type: 'signal', from: ws.id, name: ws.user.displayName, data: message.data });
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
      }
      return;
    }
    if (message.type === 'call-user') {
      const role = permissions(ws.user);
      if (!role.talkAll) return send(ws, { type: 'permission-error', message: 'Somente a direção pode chamar operadores.' });
      const target = [...clients].find(client => client.id === message.targetId);
      if (!target || target === ws) return send(ws, { type: 'call-status', status: 'unavailable', targetId: message.targetId });
      const previous = [...activeCalls.entries()].find(([, call]) => call.targetId === target.id);
      if (previous) { clearTimeout(previous[1].timer); activeCalls.delete(previous[0]); }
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
      if (!allowed) return send(ws, { type: 'permission-error', message: 'Você não pode falar nesse canal.' });
      broadcast({ type: 'talking', id: ws.id, active: Boolean(message.active), channelId }, client => {
        if (client === ws) return true;
        const listener = permissions(client.user);
        return channelId === '__all__' ? listener.listen.length > 0 : listener.listen.includes(channelId);
      });
    }
  });
  ws.on('close', () => leave(ws)); ws.on('error', () => leave(ws));
});

const heartbeat = setInterval(() => {
  for (const client of wss.clients) {
    if (client.isAlive === false) { leave(client); client.terminate(); continue; }
    client.isAlive = false; client.ping();
  }
}, 20000);
wss.on('connection', client => { client.isAlive = true; client.on('pong', () => { client.isAlive = true; }); });
server.on('close', () => { clearInterval(heartbeat); stopQuickTunnel(true); });

function localAddresses() {
  const addresses = [];
  try {
    for (const interfaces of Object.values(os.networkInterfaces())) {
      for (const item of interfaces || []) if (item.family === 'IPv4' && !item.internal) addresses.push(`http://${item.address}:${PORT}`);
    }
  } catch {}
  return addresses;
}

server.listen(PORT, HOST, () => {
  console.log(`\nSanttos Intercom disponível neste PC:`);
  console.log(`  http://localhost:${PORT}`);
  const addresses = localAddresses();
  if (addresses.length) {
    console.log(`\nEndereço para os outros PCs da rede local:`);
    addresses.forEach(address => console.log(`  ${address}`));
  }
  console.log('\nMantenha esta janela aberta.\n');
  startQuickTunnel();
});

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stopQuickTunnel(true); server.close(() => process.exit(0)); });
