// Teste ponta a ponta do servidor de mídia com navegadores reais (Playwright + Chromium).
// Uso: com o servidor rodando (npm start), execute: node scripts/e2e-media.js [http://localhost:8080]
// Mede bytes de áudio realmente recebidos (getStats) para provar o isolamento por canal.
const assert = require('node:assert');
const { chromium, devices } = require('playwright');
const BASE = process.argv[2] || 'http://localhost:8080';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
  const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  const errors = [];
  const instrument = async page => {
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => { const Original = window.RTCPeerConnection; window.__pcs = []; window.RTCPeerConnection = function (...args) { const pc = new Original(...args); window.__pcs.push(pc); return pc; }; window.RTCPeerConnection.prototype = Original.prototype; });
  };
  const operator = async (name, role) => {
    const context = await browser.newContext({ ...devices['Pixel 7'], permissions: ['microphone'] });
    const page = await context.newPage(); await instrument(page);
    await page.goto(BASE); await page.fill('#display-name', name); await page.selectOption('#role-select', role); await page.click('#login-button');
    await page.waitForSelector('#connection.online', { timeout: 15000 }); page.label = name; return page;
  };
  const received = page => page.evaluate(async () => { let total = 0; for (const pc of window.__pcs) { if (pc.connectionState === 'closed') continue; (await pc.getStats()).forEach(report => { if (report.type === 'inbound-rtp' && report.kind === 'audio') total += report.bytesReceived; }); } return total; });
  const openPcs = page => page.evaluate(() => window.__pcs.filter(pc => pc.connectionState !== 'closed').length);
  const hold = async (page, selector, ms) => { const box = await (await page.$(selector)).boundingBox(); await page.mouse.move(box.x + 15, box.y + 15); await page.mouse.down(); await wait(ms); await page.mouse.up(); };
  async function measure(pages, action) { const before = await Promise.all(pages.map(received)); await action(); await wait(400); const after = await Promise.all(pages.map(received)); return Object.fromEntries(pages.map((page, i) => [page.label, after[i] - before[i]])); }

  const director = await operator('Diretor', 'diretor');
  const cam1 = await operator('Câmera 1', 'camera');
  const cam2 = await operator('Câmera 2', 'camera');
  const reporter = await operator('Repórter', 'reporter');
  const prod = await operator('Produção', 'producao');
  const late = await operator('Câmera 3', 'camera');
  const everyone = [director, cam1, cam2, reporter, prod, late];
  await wait(2000);

  const pcs = await Promise.all(everyone.map(openPcs));
  console.log('Conexões WebRTC por aparelho (SFU = 2, malha seria 5):', pcs.join(', '));
  assert.ok(pcs.every(count => count === 2));

  let bytes = await measure(everyone, () => hold(cam1, '.talk[data-channel="cameras"]', 2500));
  console.log('Câmera 1 fala em Câmeras:', bytes);
  assert.ok(bytes['Diretor'] > 0 && bytes['Câmera 2'] > 0 && bytes['Câmera 3'] > 0);
  assert.strictEqual(bytes['Repórter'], 0); assert.strictEqual(bytes['Produção'], 0); assert.strictEqual(bytes['Câmera 1'], 0);

  bytes = await measure(everyone, () => hold(prod, '.talk[data-channel="producao"]', 2500));
  console.log('Produção fala em Produção:', bytes);
  assert.ok(bytes['Diretor'] > 0); for (const name of ['Câmera 1', 'Câmera 2', 'Câmera 3', 'Repórter']) assert.strictEqual(bytes[name], 0);

  bytes = await measure(everyone, () => hold(director, '.talk-all', 2500));
  console.log('Diretor fala com todos:', bytes);
  for (const name of ['Câmera 1', 'Câmera 2', 'Câmera 3', 'Repórter', 'Produção']) assert.ok(bytes[name] > 0, name);

  // Retorno liberado ao repórter: só o diretor ouve.
  await director.click(`.grant-reply`); await reporter.waitForSelector('.reply-talk');
  bytes = await measure(everyone, () => hold(reporter, '.reply-talk', 2500));
  console.log('Repórter responde (retorno):', bytes);
  assert.ok(bytes['Diretor'] > 0); for (const name of ['Câmera 1', 'Câmera 2', 'Câmera 3', 'Produção']) assert.strictEqual(bytes[name], 0);

  // Áudio do AR: fonte no gerenciamento, só quem marca OUVIR recebe.
  const admin = await (await browser.newContext({ permissions: ['microphone'] })).newPage(); await instrument(admin);
  admin.on('dialog', dialog => dialog.accept());
  await admin.goto(`${BASE}/admin.html`); await admin.fill('#admin-password', process.env.ADMIN_PASSWORD || '2468'); await admin.click('#admin-login-button');
  await admin.waitForSelector('#admin-panel:not(.hidden)'); await admin.check('#ar-enabled'); await admin.click('#load-ar-devices');
  await admin.waitForFunction(() => document.querySelector('#ar-device option')?.value && !/Solicitando/.test(document.querySelector('#ar-device').selectedOptions[0]?.textContent || '')); await admin.click('#start-ar-source');
  await admin.waitForSelector('#ar-status.online', { timeout: 15000 });
  await cam2.waitForSelector('#listen-ar'); await cam2.check('#listen-ar');
  bytes = await measure(everyone, () => wait(2500));
  console.log('AR transmitindo, só Câmera 2 marcou OUVIR:', bytes);
  assert.ok(bytes['Câmera 2'] > 0); for (const name of ['Diretor', 'Câmera 1', 'Repórter', 'Produção']) assert.strictEqual(bytes[name], 0);

  // Saída de quem fala não derruba os outros.
  await late.close();
  bytes = await measure([director, cam2], () => hold(cam1, '.talk[data-channel="cameras"]', 2000));
  assert.ok(bytes['Diretor'] > 0);

  assert.deepStrictEqual(errors, [], `Erros nas páginas: ${errors.join(' | ')}`);
  console.log('\nOK: servidor de mídia isola o áudio por canal.');
  await browser.close();
})().catch(error => { console.error('FALHOU:', error.stack.split('\n').slice(0, 4).join(' | ')); process.exit(1); });
