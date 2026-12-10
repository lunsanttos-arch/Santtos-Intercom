const $ = selector => document.querySelector(selector);
const Native = window.SanttosNative || { native: false, serverUrl: () => '', setServerUrl: value => value, sessionStarted() {}, sessionEnded() {}, talkFeedback() {}, alertFeedback() {}, resumeWakeLock() {} };
const peers = new Map();
const activeTalks = new Map();
const replyGrants = new Set();
const memberProfiles = new Map();
const arAudioNodes = new Map();
// Conexões que o servidor autorizou a ouvir minha fala atual. O microfone só é enviado a elas.
let talkTargets = new Set();
let socket, stream, session, reconnectTimer, replyGranted = false, incomingCall = null, selfId = null, loggingIn = false;
let reconnectDelay = 1000;
let listenAr = localStorage.getItem('santtos-listen-ar') === 'true';
const savedArVolumeValue = localStorage.getItem('santtos-ar-volume');
const savedArVolume = savedArVolumeValue === null ? 100 : Number(savedArVolumeValue);
let arVolume = Number.isFinite(savedArVolume) ? Math.max(0, Math.min(100, savedArVolume)) : 100;
let playbackContext;
const normalTitle = document.title;
const TALK_LABELS = { __all__: 'FALAR COM TODOS', __reply__: 'SEGURE PARA RESPONDER' };

function escapeHtml(value) { const div = document.createElement('div'); div.textContent = value ?? ''; return div.innerHTML; }
function escapeAttr(value) { return escapeHtml(value).replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }

// Endereço do servidor: vazio no navegador (mesma origem); configurado pelo usuário no app.
function serverBase() { return Native.serverUrl().replace(/\/$/, ''); }
function apiUrl(path) { return `${serverBase()}${path}`; }
function wsUrl() {
  const base = serverBase();
  if (!base) return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`;
  const url = new URL(base); return `${url.protocol === 'https:' ? 'wss' : 'ws'}://${url.host}`;
}

async function requestJson(path, options = {}) {
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(apiUrl(path), { ...options, signal: controller.signal, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Erro ${response.status} no servidor.`);
    return data;
  } catch (error) {
    if (error.name === 'AbortError' || error instanceof TypeError) throw new Error('Não foi possível falar com o servidor. Confira o endereço e a rede.');
    throw error;
  } finally { clearTimeout(timer); }
}

async function login() {
  if (loggingIn) return;
  const displayName = $('#display-name').value.trim(), roleId = $('#role-select').value;
  $('#login-error').textContent = '';
  if (Native.native && !serverBase()) { $('#login-error').textContent = 'Informe o endereço do servidor.'; return; }
  loggingIn = true; $('#login-button').disabled = true; $('#login-button').textContent = 'ENTRANDO…';
  try {
    await ensurePlaybackContext();
    if (!stream) await openMicrophone();
    const data = await requestJson('/api/login', { method: 'POST', body: JSON.stringify({ displayName, roleId }) });
    localStorage.setItem('santtos-name', displayName); localStorage.setItem('santtos-role', roleId);
    session = data; await enableNotifications(); showConsole(); connect(); Native.sessionStarted();
  } catch (error) {
    $('#login-error').textContent = error.message || 'Não foi possível entrar.';
  } finally { loggingIn = false; $('#login-button').disabled = false; $('#login-button').textContent = 'ENTRAR'; }
}

// Após mudança de configuração no gerenciamento, entra de novo sem perguntar nada (antes usava alert()).
async function relogin() {
  const displayName = session?.user?.displayName, roleId = session?.user?.roleId;
  closeSocket();
  try {
    const data = await requestJson('/api/login', { method: 'POST', body: JSON.stringify({ displayName, roleId }) });
    session = data; replyGranted = false; showConsole(); connect();
  } catch (error) { showToast(error.message || 'A configuração mudou. Entre novamente.'); logout(); }
}

async function ensurePlaybackContext() {
  if (!playbackContext) playbackContext = new (window.AudioContext || window.webkitAudioContext)();
  if (playbackContext.state === 'suspended') await playbackContext.resume().catch(() => {});
  return playbackContext;
}

async function connectArAudio(id, mediaStream) {
  try {
    const context = await ensurePlaybackContext();
    const previousNode = arAudioNodes.get(id);
    previousNode?.source.disconnect(); previousNode?.gain.disconnect();
    const source = context.createMediaStreamSource(mediaStream);
    const gain = context.createGain();
    gain.gain.value = listenAr ? arVolume / 100 : 0;
    source.connect(gain).connect(context.destination);
    arAudioNodes.set(id, { source, gain });
  } catch (error) { console.warn('Não foi possível iniciar o controle de volume do AR.', error); }
}

async function initializeLogin() {
  $('#display-name').value = localStorage.getItem('santtos-name') || '';
  if (Native.native) {
    document.body.classList.add('native-app', `platform-${Native.platform}`);
    $('#server-field').classList.remove('hidden');
    $('#server-url').value = Native.serverUrl();
    $('#management-link').classList.add('hidden');
    if (!Native.serverUrl()) { $('#role-select').innerHTML = '<option value="">Informe o servidor acima</option>'; return; }
  }
  await loadRoles();
}

async function loadRoles() {
  try {
    const data = await requestJson('/api/bootstrap');
    $('#role-select').innerHTML = data.roles.map(role => `<option value="${escapeAttr(role.id)}">${escapeHtml(role.name)}</option>`).join('');
    const savedRole = localStorage.getItem('santtos-role');
    if (data.roles.some(role => role.id === savedRole)) $('#role-select').value = savedRole;
    $('#login-error').textContent = '';
  } catch (error) {
    $('#role-select').innerHTML = '<option value="">Servidor indisponível</option>';
    $('#login-error').textContent = Native.native ? error.message : 'Não foi possível carregar as funções do servidor.';
  }
}

async function enableNotifications() {
  if (Native.native || !('Notification' in window) || Notification.permission !== 'default') return;
  try { await Notification.requestPermission(); } catch {}
}

async function openMicrophone() {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error(location.protocol === 'http:' && !Native.native && location.hostname !== 'localhost' ? 'O microfone só funciona em HTTPS. Use o link HTTPS do gerenciamento ou o app.' : 'Este aparelho não permite usar o microfone.');
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
  } catch (error) {
    if (error.name === 'NotAllowedError') throw new Error('Permita o acesso ao microfone para usar o intercom.');
    if (error.name === 'NotFoundError') throw new Error('Nenhum microfone encontrado neste aparelho.');
    throw error;
  }
  stream.getAudioTracks().forEach(track => { track.enabled = false; });
}

function showConsole() {
  $('#login').classList.add('hidden'); $('#console').classList.remove('hidden'); document.body.classList.add('in-console');
  $('#operator-name').textContent = session.user.displayName; $('#role-name').textContent = session.role.name; renderChannels(); renderArControl();
}

function renderArControl() {
  const wrap = $('#ar-audio-wrap');
  if (!session?.arAudio?.enabled) { wrap.innerHTML = ''; applyArPreference(); return; }
  const sourceOnline = [...memberProfiles.values()].some(member => member.sourceType === 'ar');
  wrap.innerHTML = `<div class="ar-listen-card"><span class="ar-source-info"><strong>${escapeHtml(session.arAudio.name)}</strong><small>${sourceOnline ? 'Fonte conectada' : 'Aguardando fonte no gerenciamento'}</small></span><div class="ar-controls"><label class="ar-check"><input id="listen-ar" type="checkbox" ${listenAr ? 'checked' : ''}><b>OUVIR</b></label><label class="ar-volume"><span>VOLUME <output id="ar-volume-value">${Math.round(arVolume)}%</output></span><input id="ar-volume" type="range" min="0" max="100" step="5" value="${arVolume}" aria-label="Volume individual do Áudio do AR"></label></div></div>`;
  $('#listen-ar').addEventListener('change', event => { listenAr = event.target.checked; localStorage.setItem('santtos-listen-ar', String(listenAr)); applyArPreference(); });
  $('#ar-volume').addEventListener('input', event => {
    arVolume = Number(event.target.value);
    $('#ar-volume-value').textContent = `${Math.round(arVolume)}%`;
    localStorage.setItem('santtos-ar-volume', String(arVolume));
    applyArPreference();
  });
  applyArPreference();
}

function applyArPreference() {
  for (const [id, member] of memberProfiles) {
    if (member.sourceType !== 'ar') continue;
    const audio = document.getElementById(`audio-${id}`);
    const node = arAudioNodes.get(id);
    if (node && playbackContext) node.gain.gain.setValueAtTime(listenAr ? arVolume / 100 : 0, playbackContext.currentTime);
    if (audio) { audio.muted = Boolean(node) || !listenAr; audio.volume = arVolume / 100; if (listenAr && !node) audio.play().catch(() => {}); }
  }
  if (listenAr) ensurePlaybackContext().catch(() => {});
}

function renderChannels() {
  const { listen, talk, talkAll } = session.role;
  $('#channel-grid').innerHTML = session.channels.filter(channel => listen.includes(channel.id) || talk.includes(channel.id)).map(channel => {
    const listening = listen.includes(channel.id);
    const state = `<span class="channel-state">${listening ? '● OUVINDO' : 'SÓ FALA'}</span>`;
    return talk.includes(channel.id)
      ? `<button class="talk channel-talk" data-channel="${escapeAttr(channel.id)}" aria-label="Segure para falar em ${escapeAttr(channel.name)}"><strong>${escapeHtml(channel.name)}</strong>${state}<span class="talk-label">SEGURE PARA FALAR</span></button>`
      : `<div class="channel listen-tile"><strong>${escapeHtml(channel.name)}</strong>${state}<span class="talk-label">SOMENTE ESCUTA</span></div>`;
  }).join('') || '<p class="tip">Sua função não tem canais configurados.</p>';
  $('#all-wrap').innerHTML = talkAll ? '<button class="talk talk-all" data-channel="__all__"><span class="talk-label">FALAR COM TODOS</span></button>' : '';
  document.body.classList.toggle('has-talk-all', Boolean(talkAll));
  document.querySelectorAll('.talk').forEach(bindTalk); renderReplyButton();
}

function renderReplyButton(directorName = '') {
  if (!replyGranted) { $('#reply-wrap').innerHTML = ''; return; }
  $('#reply-wrap').innerHTML = `<div class="reply-card"><p>🎧 Retorno liberado por ${escapeHtml(directorName || 'Direção')}</p><button class="talk reply-talk" data-channel="__reply__"><span class="talk-label">SEGURE PARA RESPONDER</span></button><small>A permissão termina ao soltar o botão.</small></div>`;
  bindTalk($('#reply-wrap .talk'));
}

function bindTalk(button) {
  let pointerId = null;
  const start = event => {
    if (event.button > 0 || pointerId !== null) return;
    event.preventDefault(); pointerId = event.pointerId;
    try { button.setPointerCapture(event.pointerId); } catch {}
    setTalking(button.dataset.channel, true, button);
  };
  const stop = event => {
    if (pointerId === null || (event && event.pointerId !== undefined && event.pointerId !== pointerId)) return;
    pointerId = null; setTalking(button.dataset.channel, false, button);
  };
  const block = event => event.preventDefault();
  button.setAttribute('draggable', 'false');
  button.addEventListener('contextmenu', block);
  button.addEventListener('selectstart', block);
  button.addEventListener('touchstart', block, { passive: false });
  button.addEventListener('pointerdown', start);
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(name => button.addEventListener(name, stop));
  button.stopTalking = () => stop();
}

function setTalking(channelId, active, button) {
  if (button) {
    button.classList.toggle('active', active);
    const label = button.querySelector('.talk-label');
    if (label) label.textContent = active ? 'TRANSMITINDO…' : TALK_LABELS[channelId] || 'SEGURE PARA FALAR';
  }
  if (!stream || socket?.readyState !== WebSocket.OPEN) {
    if (active) { showToast('Sem conexão com o servidor.'); button?.classList.remove('active'); }
    return;
  }
  stream.getAudioTracks().forEach(track => { track.enabled = active; });
  // Ao soltar, para de enviar na hora; ao apertar, espera a lista de destinatários do servidor.
  if (!active) { talkTargets = new Set(); applyTalkTargets(); }
  Native.talkFeedback(active);
  socket.send(JSON.stringify({ type: 'talking', channelId, active }));
}

function applyTalkTargets() {
  const micTrack = stream?.getAudioTracks()[0] || null;
  for (const [id, pc] of peers) {
    const sender = pc.santtosSender; if (!sender) continue;
    const wanted = talkTargets.has(id) ? micTrack : null;
    if (sender.track !== wanted) sender.replaceTrack(wanted).catch(error => console.warn('Falha ao direcionar o áudio', error));
  }
}

function stopAllTalking() { document.querySelectorAll('.talk.active').forEach(button => button.stopTalking ? button.stopTalking() : setTalking(button.dataset.channel, false, button)); }

function setConnection(text, online) { $('#connection').textContent = text; $('#connection').classList.toggle('online', online); }

function closeSocket() {
  clearTimeout(reconnectTimer);
  if (socket) { socket.onclose = null; socket.onmessage = null; try { socket.close(); } catch {} }
  socket = null; peers.forEach((_, id) => removePeer(id, false)); selfId = null; talkTargets = new Set();
}

function connect() {
  closeSocket(); if (!session) return;
  const ws = new WebSocket(wsUrl()); socket = ws;
  setConnection('Conectando…', false);
  ws.onopen = () => ws.send(JSON.stringify({ type: 'join', token: session.token }));
  ws.onmessage = async event => {
    let message; try { message = JSON.parse(event.data); } catch { return; }
    if (message.type === 'auth-error') return relogin();
    if (message.type === 'joined') {
      selfId = message.id; reconnectDelay = 1000;
      message.peers.forEach(peer => { memberProfiles.set(peer.id, peer); createPeer(peer.id, true); });
      setConnection('Conectado', true);
    }
    if (message.type === 'signal') await handleSignal(message).catch(error => console.warn('Falha de sinalização', error));
    if (message.type === 'members') { memberProfiles.clear(); message.members.forEach(member => memberProfiles.set(member.id, member)); renderMembers(message.members); renderArControl(); renderTalkingNow(); }
    if (message.type === 'peer-left') removePeer(message.id);
    if (message.type === 'talking') handleTalking(message);
    if (message.type === 'talk-targets') { talkTargets = new Set(message.targets || []); applyTalkTargets(); }
    if (message.type === 'reply-granted') { replyGranted = true; renderReplyButton(message.directorName); playAlert(); Native.alertFeedback(); }
    if (message.type === 'reply-revoked') { replyGranted = false; renderReplyButton(); }
    if (message.type === 'reply-grant-status') { message.active ? replyGrants.add(message.targetId) : replyGrants.delete(message.targetId); renderLastMembers(); }
    if (message.type === 'incoming-call') showIncomingCall(message);
    if (message.type === 'call-ended') hideIncomingCall(message.callId);
    if (message.type === 'call-status') handleCallStatus(message);
    if (message.type === 'permission-error') showToast(message.message);
    if (message.type === 'configuration-updated') { showToast('Configuração atualizada pelo gerenciamento.'); relogin(); }
    if (message.type === 'ar-audio-configuration') { session.arAudio = message.arAudio; renderArControl(); }
  };
  ws.onclose = () => {
    if (ws !== socket) return;
    stopAllTalking(); peers.forEach((_, id) => removePeer(id, false)); selfId = null; talkTargets = new Set();
    setConnection('Reconectando…', false);
    if (session) { reconnectTimer = setTimeout(connect, reconnectDelay); reconnectDelay = Math.min(reconnectDelay * 2, 10000); }
  };
}

function showIncomingCall(message) {
  incomingCall = message; $('#call-name').textContent = `${message.callerName} está chamando`;
  document.title = `CHAMADA SANTTOS — ${message.callerName}`;
  $('#incoming-call').classList.remove('hidden'); playCallAlert(); Native.alertFeedback();
  if (document.hidden && !Native.native && 'Notification' in window && Notification.permission === 'granted') {
    navigator.serviceWorker?.ready.then(registration => registration.showNotification('Chamada do Santtos Intercom', { body: `${message.callerName} está chamando`, tag: 'intercom-call', requireInteraction: true, data: { url: '/' } })).catch(() => {});
  }
}

function hideIncomingCall(callId) {
  if (callId && incomingCall?.callId !== callId) return;
  incomingCall = null; document.title = normalTitle; $('#incoming-call').classList.add('hidden');
  navigator.serviceWorker?.ready.then(registration => registration.getNotifications({ tag: 'intercom-call' }).then(items => items.forEach(item => item.close()))).catch(() => {});
}

function answerCall(accepted) {
  if (!incomingCall || socket?.readyState !== WebSocket.OPEN) return;
  const callId = incomingCall.callId;
  socket.send(JSON.stringify({ type: 'call-response', callId, accepted })); hideIncomingCall(callId);
}

function handleCallStatus(message) {
  const button = document.querySelector(`.call-user[data-target="${CSS.escape(message.targetId || '')}"]`); if (!button) return;
  const labels = { ringing: 'CHAMANDO…', accepted: 'ATENDEU', declined: 'RECUSOU', missed: 'NÃO ATENDEU', unavailable: 'INDISPONÍVEL' };
  button.textContent = labels[message.status] || 'CHAMAR'; button.classList.toggle('calling', message.status === 'ringing');
  if (message.status !== 'ringing') setTimeout(() => { button.textContent = 'CHAMAR'; button.classList.remove('calling'); }, 2500);
}

function playCallAlert() { playAlert(); setTimeout(() => incomingCall && playAlert(), 450); setTimeout(() => incomingCall && playAlert(), 900); }

// Reaproveita um único AudioContext: o iOS limita a quantidade e criar um por alerta parava de tocar.
function playAlert() {
  ensurePlaybackContext().then(context => {
    const oscillator = context.createOscillator(), gain = context.createGain();
    oscillator.frequency.value = 880; gain.gain.value = 0.08; oscillator.connect(gain); gain.connect(context.destination);
    oscillator.start(); oscillator.stop(context.currentTime + 0.16);
  }).catch(() => {});
}

let toastTimer;
function showToast(text) {
  let toast = $('#toast');
  if (!toast) { toast = document.createElement('div'); toast.id = 'toast'; toast.className = 'toast'; toast.setAttribute('role', 'status'); document.body.append(toast); }
  toast.textContent = text; toast.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => toast.classList.remove('show'), 3200);
}

function signal(target, data) { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'signal', target, data })); }

function createPeer(id, initiator) {
  peers.get(id)?.close();
  const pc = new RTCPeerConnection({ iceServers: session.iceServers }); peers.set(id, pc);
  // addTrack mantém a associação ao stream na negociação; logo em seguida o envio é desligado
  // (replaceTrack(null)) e só é religado para os pares autorizados pelo servidor.
  const micTrack = stream.getAudioTracks()[0];
  pc.santtosSender = pc.addTrack(micTrack, stream);
  pc.santtosSender.replaceTrack(talkTargets.has(id) ? micTrack : null).catch(() => {});
  pc.onicecandidate = event => event.candidate && signal(id, { candidate: event.candidate });
  pc.ontrack = event => {
    let audio = document.getElementById(`audio-${id}`); const isAr = memberProfiles.get(id)?.sourceType === 'ar';
    if (!audio) { audio = document.createElement('audio'); audio.id = `audio-${id}`; audio.autoplay = true; audio.setAttribute('playsinline', ''); audio.muted = isAr ? true : !activeTalks.has(id); document.body.append(audio); }
    const remoteStream = event.streams[0] || new MediaStream([event.track]);
    audio.srcObject = remoteStream;
    if (isAr) connectArAudio(id, remoteStream).then(applyArPreference); else audio.play().catch(() => {});
  };
  pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed' && initiator && peers.get(id) === pc) pc.restartIce?.(); };
  if (initiator) pc.createOffer().then(offer => pc.setLocalDescription(offer)).then(() => signal(id, { description: pc.localDescription })).catch(error => console.warn('Falha ao criar oferta', error));
  return pc;
}

async function handleSignal(message) {
  const data = message.data || {};
  let pc = peers.get(message.from);
  if (!pc || (data.description?.type === 'offer' && pc.signalingState !== 'stable')) pc = createPeer(message.from, false);
  if (data.description) {
    await pc.setRemoteDescription(data.description);
    if (data.description.type === 'offer') { await pc.setLocalDescription(await pc.createAnswer()); signal(message.from, { description: pc.localDescription }); }
  } else if (data.candidate) await pc.addIceCandidate(data.candidate).catch(() => {});
}

function handleTalking(message) {
  if (message.active) activeTalks.set(message.id, message.channelId); else activeTalks.delete(message.id);
  const audio = document.getElementById(`audio-${message.id}`);
  if (audio && memberProfiles.get(message.id)?.sourceType !== 'ar') { audio.muted = !message.active; if (message.active) audio.play().catch(() => {}); }
  document.querySelector(`[data-id="${CSS.escape(message.id)}"]`)?.classList.toggle('talking', message.active);
  renderTalkingNow();
}

function channelLabel(channelId) {
  if (channelId === '__all__') return 'todos';
  if (channelId === '__reply__') return 'retorno';
  return session?.channels.find(channel => channel.id === channelId)?.name || channelId;
}

function renderTalkingNow() {
  const items = [...activeTalks].filter(([id]) => id !== selfId).map(([id, channelId]) => `<span class="talker-chip"><b>${escapeHtml(memberProfiles.get(id)?.name || 'Operador')}</b> · ${escapeHtml(channelLabel(channelId))}</span>`);
  $('#talking-now').innerHTML = items.length ? `<span class="talking-icon">🔊</span>${items.join('')}` : '';
  $('#talking-now').classList.toggle('active', items.length > 0);
}

function removePeer(id, removeProfile = true) {
  peers.get(id)?.close(); peers.delete(id); activeTalks.delete(id); replyGrants.delete(id);
  if (removeProfile) memberProfiles.delete(id);
  const arNode = arAudioNodes.get(id); arNode?.source.disconnect(); arNode?.gain.disconnect(); arAudioNodes.delete(id);
  document.getElementById(`audio-${id}`)?.remove();
  if (removeProfile) { renderArControl(); renderTalkingNow(); }
}

let lastMembers = [];
function renderLastMembers() { renderMembers(lastMembers); }
function renderMembers(members) {
  lastMembers = members;
  const visible = members.filter(member => member.sourceType !== 'ar');
  $('#member-count').textContent = String(visible.length);
  $('#members').innerHTML = visible.map(member => {
    const isSelf = member.id === selfId;
    const canGrant = session.role.talkAll && !isSelf && member.roleId === 'reporter';
    const canCall = session.role.talkAll && !isSelf;
    const rooms = member.rooms?.length ? member.rooms.join(', ') : 'Nenhuma';
    const target = escapeAttr(member.id);
    return `<div class="member ${activeTalks.has(member.id) ? 'talking' : ''}" data-id="${target}"><span class="member-dot"></span><span class="member-identification"><strong>${escapeHtml(member.name)}${isSelf ? ' <em class="you">(você)</em>' : ''}</strong><small>${escapeHtml(member.roleName || member.roleId)} · ${escapeHtml(rooms)}</small></span><span class="member-buttons">${canCall ? `<button class="call-user" data-target="${target}">CHAMAR</button>` : ''}${canGrant ? `<button class="grant-reply ${replyGrants.has(member.id) ? 'granted' : ''}" data-target="${target}">${replyGrants.has(member.id) ? 'CANCELAR RETORNO' : 'LIBERAR RESPOSTA'}</button>` : ''}</span></div>`;
  }).join('');
  const sendIfOpen = payload => socket?.readyState === WebSocket.OPEN ? socket.send(JSON.stringify(payload)) : showToast('Sem conexão com o servidor.');
  document.querySelectorAll('.grant-reply').forEach(button => { button.onclick = () => sendIfOpen({ type: replyGrants.has(button.dataset.target) ? 'revoke-reply' : 'grant-reply', targetId: button.dataset.target }); });
  document.querySelectorAll('.call-user').forEach(button => { button.onclick = () => sendIfOpen({ type: 'call-user', targetId: button.dataset.target }); });
}

function logout() {
  const token = session?.token; session = null;
  if (token) fetch(apiUrl('/api/logout'), { method: 'POST', headers: { Authorization: `Bearer ${token}` }, keepalive: true }).catch(() => {});
  closeSocket(); stream?.getTracks().forEach(track => track.stop()); Native.sessionEnded();
  location.reload();
}

$('#login-button').addEventListener('click', login);
$('#display-name').addEventListener('keydown', event => event.key === 'Enter' && login());
$('#leave').addEventListener('click', () => { if (confirm('Sair do intercom?')) logout(); });
$('#accept-call').addEventListener('click', () => answerCall(true)); $('#decline-call').addEventListener('click', () => answerCall(false));
$('#server-url').addEventListener('change', event => {
  const url = Native.setServerUrl(event.target.value);
  if (!url) { $('#login-error').textContent = 'Endereço inválido. Exemplo: https://xxxx.trycloudflare.com'; return; }
  event.target.value = url; $('#role-select').innerHTML = '<option value="">Carregando funções…</option>'; loadRoles();
});
window.addEventListener('blur', stopAllTalking);
// Celulares suspendem a página em segundo plano: ao voltar, reconecta na hora e retoma o áudio.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { stopAllTalking(); return; }
  if (!session) return;
  Native.resumeWakeLock();
  ensurePlaybackContext().catch(() => {});
  if (!socket || socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) { reconnectDelay = 1000; connect(); }
});
window.addEventListener('online', () => { if (session && socket?.readyState !== WebSocket.OPEN) { reconnectDelay = 1000; connect(); } });
document.addEventListener('pointerdown', () => { if (playbackContext?.state === 'suspended') playbackContext.resume().catch(() => {}); }, { passive: true });
if ('serviceWorker' in navigator && !Native.native) navigator.serviceWorker.register('sw.js').catch(() => {});
initializeLogin();
