// Testes de integração do servidor: sobe uma instância isolada e exercita HTTP e WebSocket.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'santtos-test-'));
let server;

before(async () => {
  server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: dataDir, CLOUDFLARED_PATH: '/nonexistent' }, stdio: 'pipe' });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${BASE}/api/health`)).ok) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Servidor não iniciou');
});
after(() => { server?.kill('SIGTERM'); fs.rmSync(dataDir, { recursive: true, force: true }); });

const post = (url, body, headers = {}) => fetch(`${BASE}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

function client() {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`); const queue = []; const waiters = [];
  ws.on('message', raw => { const msg = JSON.parse(raw); const i = waiters.findIndex(w => w.match(msg)); if (i >= 0) waiters.splice(i, 1)[0].resolve(msg); else queue.push(msg); });
  ws.next = (type, extra = () => true) => new Promise((resolve, reject) => {
    const match = msg => msg.type === type && extra(msg);
    const i = queue.findIndex(match); if (i >= 0) return resolve(queue.splice(i, 1)[0]);
    const timer = setTimeout(() => reject(new Error(`timeout esperando ${type}`)), 3000);
    waiters.push({ match, resolve: msg => { clearTimeout(timer); resolve(msg); } });
  });
  ws.opened = new Promise(resolve => ws.on('open', resolve));
  ws.queue = queue;
  return ws;
}
async function join(name, roleId) {
  const data = await (await post('/api/login', { displayName: name, roleId })).json();
  const ws = client(); await ws.opened; ws.send(JSON.stringify({ type: 'join', token: data.token }));
  const joined = await ws.next('joined'); ws.id = joined.id; ws.token = data.token; return ws;
}

test('JSON inválido devolve 400 em vez de 500', async () => {
  const res = await post('/api/login', '{oops');
  assert.strictEqual(res.status, 400);
});

test('corpo "null" não derruba a rota', async () => {
  const res = await post('/api/login', 'null');
  assert.strictEqual(res.status, 400);
});

test('requisição grande demais devolve 413', async () => {
  const res = await post('/api/login', JSON.stringify({ displayName: 'x'.repeat(200 * 1024) }));
  assert.strictEqual(res.status, 413);
});

test('CORS liberado para o app mobile', async () => {
  const res = await fetch(`${BASE}/api/login`, { method: 'OPTIONS' });
  assert.strictEqual(res.status, 204);
  assert.strictEqual(res.headers.get('access-control-allow-origin'), '*');
  assert.match(res.headers.get('access-control-allow-headers'), /Authorization/);
});

test('path traversal é bloqueado', async () => {
  const res = await fetch(`${BASE}/%2e%2e/server.js`);
  assert.notStrictEqual(res.status, 200);
});

test('troca de senha do admin e bloqueio por tentativas', async () => {
  let res = await post('/api/admin/login', { username: 'admin', password: '2468' });
  const admin = await res.json();
  assert.strictEqual(res.status, 200); assert.strictEqual(admin.defaultPassword, true);
  const auth = { Authorization: `Bearer ${admin.token}` };
  res = await post('/api/admin/password', { currentPassword: '2468', newPassword: '123' }, auth);
  assert.strictEqual(res.status, 400);
  res = await post('/api/admin/password', { currentPassword: '2468', newPassword: 'nova-senha-forte' }, auth);
  assert.strictEqual(res.status, 200);
  res = await post('/api/admin/login', { username: 'admin', password: 'nova-senha-forte' });
  assert.strictEqual((await res.json()).defaultPassword, false);
  let last;
  for (let i = 0; i < 9; i++) last = await post('/api/admin/login', { username: 'admin', password: 'errada' });
  assert.strictEqual(last.status, 429);
});

test('rotas de gerenciamento exigem token válido', async () => {
  const res = await fetch(`${BASE}/api/admin/state`, { headers: { Authorization: 'Bearer invalido' } });
  assert.strictEqual(res.status, 401);
});

test('PTT só chega a quem ouve o canal, e o próprio id vem no joined', async () => {
  const director = await join('Diretor', 'diretor');
  const camera = await join('Câmera', 'camera');
  const reporter = await join('Repórter', 'reporter');
  camera.send(JSON.stringify({ type: 'talking', channelId: 'cameras', active: true }));
  const heard = await director.next('talking');
  assert.strictEqual(heard.id, camera.id);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.ok(!reporter.queue.some(msg => msg.type === 'talking'), 'repórter não deveria ouvir Câmeras');
  reporter.send(JSON.stringify({ type: 'talking', channelId: 'reporteres', active: true }));
  assert.strictEqual((await reporter.next('permission-error')).type, 'permission-error');
  // Retorno temporário
  director.send(JSON.stringify({ type: 'grant-reply', targetId: reporter.id }));
  await reporter.next('reply-granted');
  reporter.send(JSON.stringify({ type: 'talking', channelId: '__reply__', active: true }));
  await director.next('talking', msg => msg.channelId === '__reply__');
  reporter.send(JSON.stringify({ type: 'talking', channelId: '__reply__', active: false }));
  await reporter.next('reply-revoked');
  // Chamada: diretor não pode chamar a si mesmo
  director.send(JSON.stringify({ type: 'call-user', targetId: director.id }));
  assert.strictEqual((await director.next('call-status')).status, 'unavailable');
  director.send(JSON.stringify({ type: 'call-user', targetId: camera.id }));
  const incoming = await camera.next('incoming-call');
  camera.send(JSON.stringify({ type: 'call-response', callId: incoming.callId, accepted: true }));
  assert.strictEqual((await director.next('call-status', msg => msg.status !== 'ringing')).status, 'accepted');
  for (const ws of [director, camera, reporter]) ws.close();
});

test('token inválido no WebSocket recebe auth-error e join duplo é ignorado', async () => {
  const ws = client(); await ws.opened;
  ws.send(JSON.stringify({ type: 'join', token: 'nao-existe' }));
  assert.strictEqual((await ws.next('auth-error')).type, 'auth-error');
  ws.close();
  const ok = await join('Teste', 'camera');
  ok.send(JSON.stringify({ type: 'join', token: ok.token }));
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.ok(!ok.queue.some(msg => msg.type === 'joined'));
  ok.close();
});

test('logout invalida a sessão', async () => {
  const data = await (await post('/api/login', { displayName: 'Sai', roleId: 'camera' })).json();
  await post('/api/logout', {}, { Authorization: `Bearer ${data.token}` });
  const ws = client(); await ws.opened; ws.send(JSON.stringify({ type: 'join', token: data.token }));
  assert.strictEqual((await ws.next('auth-error')).type, 'auth-error'); ws.close();
});

test('SIGTERM encerra o processo mesmo com WebSocket aberto', async () => {
  const port = PORT + 1; const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santtos-test-'));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir, CLOUDFLARED_PATH: '/nonexistent' }, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); }
  const ws = new WebSocket(`ws://127.0.0.1:${port}`); ws.on('error', () => {}); await new Promise(r => ws.on('open', r));
  const started = Date.now(); child.kill('SIGTERM');
  await new Promise(resolve => child.on('exit', resolve));
  assert.ok(Date.now() - started < 2500, 'deveria encerrar rapidamente');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('isolamento: quem fala recebe só a lista de conexões autorizadas a ouvir', async () => {
  const director = await join('Diretor', 'diretor');
  const camera = await join('Câmera', 'camera');
  const reporter = await join('Repórter', 'reporter');
  const producer = await join('Produção', 'producao');
  const targetsOf = msg => [...msg.targets].sort();

  camera.send(JSON.stringify({ type: 'talking', channelId: 'cameras', active: true }));
  let msg = await camera.next('talk-targets', m => m.channelId === 'cameras');
  assert.deepStrictEqual(targetsOf(msg), [director.id].sort(), 'Câmeras: só o diretor ouve');

  // Alguém que ouve Câmeras entra durante a fala: a lista é atualizada na hora.
  const camera2 = await join('Câmera 2', 'camera');
  msg = await camera.next('talk-targets', m => m.targets.includes(camera2.id));
  assert.deepStrictEqual(targetsOf(msg), [director.id, camera2.id].sort());
  camera2.close();
  msg = await camera.next('talk-targets', m => !m.targets.includes(camera2.id));
  assert.deepStrictEqual(targetsOf(msg), [director.id]);

  camera.send(JSON.stringify({ type: 'talking', channelId: 'cameras', active: false }));
  msg = await camera.next('talk-targets', m => m.channelId === null);
  assert.deepStrictEqual(msg.targets, []);

  // Canal sem permissão de fala: nenhum destinatário.
  reporter.send(JSON.stringify({ type: 'talking', channelId: 'cameras', active: true }));
  msg = await reporter.next('talk-targets');
  assert.deepStrictEqual(msg.targets, []);

  director.send(JSON.stringify({ type: 'talking', channelId: '__all__', active: true }));
  msg = await director.next('talk-targets', m => m.channelId === '__all__');
  assert.deepStrictEqual(targetsOf(msg), [camera.id, reporter.id, producer.id].sort());
  director.send(JSON.stringify({ type: 'talking', channelId: '__all__', active: false }));

  // Retorno: só o diretor que liberou ouve, e a revogação corta o envio.
  director.send(JSON.stringify({ type: 'grant-reply', targetId: reporter.id }));
  await reporter.next('reply-granted');
  reporter.send(JSON.stringify({ type: 'talking', channelId: '__reply__', active: true }));
  msg = await reporter.next('talk-targets', m => m.channelId === '__reply__');
  assert.deepStrictEqual(msg.targets, [director.id]);
  director.send(JSON.stringify({ type: 'revoke-reply', targetId: reporter.id }));
  msg = await reporter.next('talk-targets', m => m.channelId === '__reply__' && m.targets.length === 0);
  assert.deepStrictEqual(msg.targets, []);
  for (const ws of [director, camera, reporter, producer]) ws.close();
});
