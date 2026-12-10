const $ = selector => document.querySelector(selector);
let state, adminToken = sessionStorage.getItem('santtos-admin-token') || '';
let arSocket, arStream, arSession, arMedia;
let tunnelPollTimer;

function escapeHtml(value) { const div = document.createElement('div'); div.textContent = value; return div.innerHTML; }
function escapeAttr(value) { return escapeHtml(value).replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }

async function request(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { 'Content-Type': 'application/json', ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}), ...options.headers } });
  const text = await response.text(); let data;
  try { data = JSON.parse(text); } catch { throw new Error('Reinicie o servidor usando esta versão.'); }
  if (!response.ok) {
    if (response.status === 401) showLogin();
    const error = new Error(data.error || 'Erro no servidor.'); Object.assign(error, data); throw error;
  }
  return data;
}

async function login() {
  $('#login-error').textContent = '';
  try {
    const data = await request('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: $('#admin-username').value.trim(), password: $('#admin-password').value }) });
    adminToken = data.token; sessionStorage.setItem('santtos-admin-token', adminToken); $('#admin-password').value = '';
    $('#default-password-warning').classList.toggle('hidden', !data.defaultPassword);
    await initialize();
  } catch (error) { $('#login-error').textContent = error.message; }
}

async function initialize() {
  try {
    state = await request('/api/admin/state');
    $('#admin-login').classList.add('hidden'); $('#admin-panel').classList.remove('hidden'); renderChannels(); renderRoles(); renderArSettings(); startTunnelPolling();
  } catch (error) { if (adminToken) $('#login-error').textContent = error.message; }
}

function showLogin() {
  stopArSource();
  clearInterval(tunnelPollTimer);
  adminToken = ''; sessionStorage.removeItem('santtos-admin-token');
  $('#admin-panel').classList.add('hidden'); $('#admin-login').classList.remove('hidden');
}

function renderTunnel(tunnel) {
  const labels = { online: 'Túnel online', starting: 'Iniciando túnel', reconnecting: 'Reconectando', error: 'Erro no túnel', unavailable: 'Cloudflared indisponível', stopped: 'Túnel parado' };
  $('#tunnel-status').textContent = labels[tunnel.status] || 'Consultando túnel';
  $('#tunnel-url').value = tunnel.url || '';
  $('#tunnel-message').textContent = tunnel.message || '';
  $('#tunnel-indicator').className = `tunnel-indicator ${tunnel.status === 'online' ? 'online' : tunnel.status === 'error' || tunnel.status === 'unavailable' ? 'error' : 'waiting'}`;
  $('#copy-tunnel-url').disabled = !tunnel.url;
  renderQrCodes(tunnel.url || (tunnel.lanUrls || [])[0] || location.origin);
  const media = tunnel.media;
  if (media) {
    $('#media-info').innerHTML = media.online
      ? `<strong>Servidor de mídia ativo.</strong> Rede local: ${escapeHtml((media.lan || []).join(', ') || '—')} porta ${media.port} (UDP/TCP).` +
        (media.public ? `<br>Internet: IP público <b>${escapeHtml(media.public)}</b>. Para ouvir/falar fora da rede pelo link HTTPS, encaminhe a porta <b>${media.publicPort} UDP e TCP</b> do roteador para este PC.` : '<br>IP público não detectado: fora da rede local, use uma VPN (ex.: Tailscale) ou defina MEDIA_PUBLIC_IP.')
      : '<strong>Servidor de mídia parado.</strong> Reinicie o servidor.';
  }
}

let lastQrAddress = '';
function qrSvg(text) {
  const qr = window.qrcode(0, 'M'); qr.addData(text); qr.make();
  return qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true });
}
function renderQrCodes(address) {
  if (!window.qrcode || !address || address === lastQrAddress) return;
  lastQrAddress = address;
  $('#qr-app').innerHTML = qrSvg(`santtos-intercom://connect?server=${encodeURIComponent(address)}`);
  $('#qr-web').innerHTML = qrSvg(address);
  $('#qr-address').textContent = `Endereço do servidor: ${address}`;
}

async function refreshTunnel() {
  try { renderTunnel(await request('/api/admin/tunnel/status')); }
  catch (error) { $('#tunnel-message').textContent = error.message; }
}

function startTunnelPolling() {
  clearInterval(tunnelPollTimer); refreshTunnel(); tunnelPollTimer = setInterval(refreshTunnel, 2000);
}

async function restartTunnel() {
  try { renderTunnel(await request('/api/admin/tunnel/restart', { method: 'POST', body: '{}' })); }
  catch (error) { status(error.message, true); }
}

async function copyTunnelUrl() {
  const value = $('#tunnel-url').value; if (!value) return;
  try { await navigator.clipboard.writeText(value); status('Link HTTPS copiado.'); }
  catch { $('#tunnel-url').select(); document.execCommand('copy'); status('Link HTTPS copiado.'); }
}

function renderArSettings() {
  $('#ar-enabled').checked = Boolean(state.arAudio?.enabled);
  $('#ar-name').value = state.arAudio?.name || 'Áudio do AR';
}

async function saveArSettings(showMessage = true) {
  state = await request('/api/admin/ar-audio', { method: 'POST', body: JSON.stringify({ enabled: $('#ar-enabled').checked, name: $('#ar-name').value.trim() }) });
  renderArSettings(); if (showMessage) status('Configuração do Áudio do AR salva.'); return state.arAudio;
}

async function loadArDevices() {
  const select = $('#ar-device');
  try {
    select.innerHTML = '<option value="">Solicitando acesso…</option>';
    const permissionStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    permissionStream.getTracks().forEach(track => track.stop());
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter(device => device.kind === 'audioinput');
    const saved = localStorage.getItem('santtos-ar-device') || '';
    select.innerHTML = devices.map((device, index) => `<option value="${escapeAttr(device.deviceId)}">${escapeHtml(device.label || `Entrada ${index + 1}`)}</option>`).join('');
    if (devices.some(device => device.deviceId === saved)) select.value = saved;
    $('#ar-status').textContent = devices.length ? `${devices.length} entrada(s) encontrada(s).` : 'Nenhuma entrada de áudio encontrada.';
  } catch (error) { select.innerHTML = '<option value="">Acesso ao áudio bloqueado</option>'; $('#ar-status').textContent = 'Autorize o microfone para listar as entradas.'; }
}

async function startArSource() {
  try {
    if (!$('#ar-enabled').checked) { $('#ar-enabled').checked = true; }
    await saveArSettings(false); stopArSource();
    const deviceId = $('#ar-device').value;
    if (!deviceId) throw new Error('Carregue e escolha uma entrada de áudio.');
    localStorage.setItem('santtos-ar-device', deviceId);
    arStream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false }, video: false });
    arStream.getAudioTracks().forEach(track => { if ('contentHint' in track) track.contentHint = 'music'; });
    arSession = await request('/api/admin/ar-session', { method: 'POST', body: '{}' });
    arSocket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`);
    const sourceSocket = arSocket;
    arSocket.onopen = () => arSocket.send(JSON.stringify({ type: 'join', token: arSession.token }));
    arSocket.onmessage = async event => {
      const message = JSON.parse(event.data);
      if (arSocket !== sourceSocket) return;
      if (arMedia?.handleMessage(message)) return;
      if (message.type === 'joined') {
        // A fonte só transmite: envia a entrada escolhida ao servidor de mídia, que encaminha
        // apenas para os operadores que marcaram OUVIR.
        arMedia?.close();
        arMedia = new window.SanttosMedia({ send: payload => sourceSocket.send(JSON.stringify(payload)), onState: (direction, state) => { if (state === 'failed') $('#ar-status').textContent = 'Falha de conexão de áudio com o servidor.'; } });
        try {
          await arMedia.start(message.rtpCapabilities, { track: arStream.getAudioTracks()[0], receive: false, paused: false });
          $('#ar-status').textContent = '● Áudio do AR transmitindo'; $('#ar-status').classList.add('online'); $('#start-ar-source').disabled = true; $('#stop-ar-source').disabled = false;
        } catch (error) { $('#ar-status').textContent = `Falha ao transmitir: ${error.message}`; }
      }
    };
    arSocket.onclose = () => { if (arSocket === sourceSocket && arStream) $('#ar-status').textContent = 'Fonte desconectada. Clique em iniciar novamente.'; };
  } catch (error) {
    stopArSource();
    const message = error.name === 'OverconstrainedError' || error.name === 'NotFoundError'
      ? 'A entrada escolhida não está disponível. Clique em CARREGAR ENTRADAS e escolha de novo.'
      : error.name === 'NotAllowedError' ? 'Autorize o acesso ao áudio para iniciar a fonte.' : error.message || 'Não foi possível iniciar o Áudio do AR.';
    $('#ar-status').textContent = message; status(message, true);
  }
}

function stopArSource() {
  const socket = arSocket; arSocket = null; if (socket) socket.close();
  arMedia?.close(); arMedia = null;
  arStream?.getTracks().forEach(track => track.stop()); arStream = null; arSession = null;
  if ($('#ar-status')) { $('#ar-status').textContent = 'Fonte parada'; $('#ar-status').classList.remove('online'); }
  if ($('#start-ar-source')) $('#start-ar-source').disabled = false;
  if ($('#stop-ar-source')) $('#stop-ar-source').disabled = true;
}

function renderRoles() {
  $('#roles').innerHTML = state.roles.map(role => `<div class="role-matrix"><h3>${escapeHtml(role.name)}</h3><table><thead><tr><th>Canal</th><th>Ouvir</th><th>Falar</th></tr></thead><tbody>${state.channels.map(channel => `<tr><td>${escapeHtml(channel.name)}</td><td><input class="permission listen" data-role="${role.id}" value="${channel.id}" type="checkbox" ${role.listen.includes(channel.id) ? 'checked' : ''}></td><td><input class="permission talk" data-role="${role.id}" value="${channel.id}" type="checkbox" ${role.talk.includes(channel.id) ? 'checked' : ''}></td></tr>`).join('')}<tr><td>Botão Falar com Todos</td><td>—</td><td><input class="permission talk-all" data-role="${role.id}" type="checkbox" ${role.talkAll ? 'checked' : ''}></td></tr></tbody></table><button class="save-role" data-role="${role.id}">SALVAR ${escapeHtml(role.name.toUpperCase())}</button></div>`).join('');
  document.querySelectorAll('.save-role').forEach(button => button.onclick = () => saveRole(button.dataset.role));
}

function renderChannels() {
  $('#channels').innerHTML = state.channels.map(channel => `<div class="channel-admin-row"><input class="channel-name" data-id="${channel.id}" maxlength="40" value="${escapeAttr(channel.name)}"><div><button class="rename-channel secondary" data-id="${channel.id}">SALVAR</button><button class="delete-channel danger" data-id="${channel.id}">EXCLUIR</button></div></div>`).join('');
  document.querySelectorAll('.rename-channel').forEach(button => button.onclick = () => renameChannel(button.dataset.id));
  document.querySelectorAll('.delete-channel').forEach(button => button.onclick = () => deleteChannel(button.dataset.id));
}

async function addChannel(event) {
  event.preventDefault(); const input = $('#new-channel-name'); const name = input.value.trim();
  try { state = await request('/api/admin/channel', { method: 'POST', body: JSON.stringify({ name }) }); input.value = ''; renderChannels(); renderRoles(); status('Canal adicionado.'); }
  catch (error) { status(error.message, true); }
}

async function renameChannel(id) {
  const name = document.querySelector(`.channel-name[data-id="${id}"]`).value.trim();
  try { state = await request('/api/admin/channel', { method: 'PUT', body: JSON.stringify({ id, name }) }); renderChannels(); renderRoles(); status('Canal atualizado.'); }
  catch (error) { status(error.message, true); }
}

async function deleteChannel(id, force = false) {
  const channel = state.channels.find(item => item.id === id); if (!channel) return;
  if (!force && !confirm(`Excluir o canal “${channel.name}”?`)) return;
  try { state = await request('/api/admin/channel', { method: 'DELETE', body: JSON.stringify({ id, force }) }); renderChannels(); renderRoles(); status('Canal excluído.'); }
  catch (error) {
    if (!force && error.requiresConfirmation && confirm(`${error.message}\n\nAs permissões relacionadas também serão removidas. Continuar?`)) return deleteChannel(id, true);
    status(error.message, true);
  }
}

async function saveRole(id) {
  const listen = [...document.querySelectorAll(`.listen[data-role="${id}"]:checked`)].map(input => input.value);
  const talk = [...document.querySelectorAll(`.talk[data-role="${id}"]:checked`)].map(input => input.value);
  const talkAll = document.querySelector(`.talk-all[data-role="${id}"]`).checked;
  try { state = await request('/api/admin/role', { method: 'POST', body: JSON.stringify({ id, listen, talk, talkAll }) }); status('Permissões salvas.'); renderRoles(); }
  catch (error) { status(error.message, true); }
}

function status(message, error = false) {
  $('#save-status').textContent = message; $('#save-status').style.color = error ? '#ff7088' : '#27e18d';
  setTimeout(() => { $('#save-status').textContent = ''; }, 2500);
}

$('#admin-login-button').addEventListener('click', login);
$('#add-channel').addEventListener('submit', addChannel);
$('#admin-password').addEventListener('keydown', event => event.key === 'Enter' && login());
$('#admin-logout').addEventListener('click', showLogin);
$('#load-ar-devices').addEventListener('click', loadArDevices);
$('#save-ar-settings').addEventListener('click', () => saveArSettings().catch(error => status(error.message, true)));
$('#start-ar-source').addEventListener('click', startArSource);
$('#stop-ar-source').addEventListener('click', stopArSource);
$('#restart-tunnel').addEventListener('click', restartTunnel);
$('#copy-tunnel-url').addEventListener('click', copyTunnelUrl);
window.addEventListener('beforeunload', stopArSource);
if (adminToken) initialize();

$('#password-form').addEventListener('submit', async event => {
  event.preventDefault(); $('#password-status').textContent = '';
  try {
    await request('/api/admin/password', { method: 'POST', body: JSON.stringify({ currentPassword: $('#current-password').value, newPassword: $('#new-password').value }) });
    $('#current-password').value = ''; $('#new-password').value = '';
    $('#default-password-warning').classList.add('hidden');
    $('#password-status').textContent = 'Senha alterada com sucesso.';
  } catch (error) { $('#password-status').textContent = error.message; }
});
