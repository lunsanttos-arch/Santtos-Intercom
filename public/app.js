const $ = selector => document.querySelector(selector);
const peers = new Map();
const activeTalks = new Map();
const replyGrants = new Set();
const memberProfiles = new Map();
const arAudioNodes = new Map();
let socket, stream, session, reconnectTimer, replyGranted = false, incomingCall = null;
let listenAr = localStorage.getItem('santtos-listen-ar') === 'true';
const savedArVolumeValue = localStorage.getItem('santtos-ar-volume');
const savedArVolume = savedArVolumeValue === null ? 100 : Number(savedArVolumeValue);
let arVolume = Number.isFinite(savedArVolume) ? Math.max(0, Math.min(100, savedArVolume)) : 100;
let playbackContext;
const normalTitle = document.title;

function escapeHtml(value) { const div = document.createElement('div'); div.textContent = value; return div.innerHTML; }

async function login() {
  const displayName = $('#display-name').value.trim(), roleId = $('#role-select').value;
  try {
    await ensurePlaybackContext();
    const response = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ displayName, roleId }) });
    const data = await response.json(); if (!response.ok) throw new Error(data.error);
    localStorage.setItem('santtos-name', displayName); localStorage.setItem('santtos-role', roleId);
    session = data; await openMicrophone(); await enableNotifications(); showConsole(); connect();
  } catch (error) { $('#login-error').textContent = error.message || 'Não foi possível entrar.'; }
}

async function ensurePlaybackContext() {
  if (!playbackContext) playbackContext = new (window.AudioContext || window.webkitAudioContext)();
  if (playbackContext.state === 'suspended') await playbackContext.resume();
  return playbackContext;
}

async function connectArAudio(id, mediaStream) {
  try {
    const context = await ensurePlaybackContext();
    const previousNode = arAudioNodes.get(id);
    previousNode?.source.disconnect();
    previousNode?.gain.disconnect();
    const source = context.createMediaStreamSource(mediaStream);
    const gain = context.createGain();
    gain.gain.value = listenAr ? arVolume / 100 : 0;
    source.connect(gain).connect(context.destination);
    arAudioNodes.set(id, { source, gain });
  } catch (error) { console.warn('Não foi possível iniciar o controle de volume do AR.', error); }
}

async function initializeLogin() {
  try {
    const response = await fetch('/api/bootstrap'); const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    $('#role-select').innerHTML = data.roles.map(role => `<option value="${role.id}">${escapeHtml(role.name)}</option>`).join('');
    $('#display-name').value = localStorage.getItem('santtos-name') || '';
    const savedRole = localStorage.getItem('santtos-role');
    if (data.roles.some(role => role.id === savedRole)) $('#role-select').value = savedRole;
  } catch (error) { $('#login-error').textContent = 'Não foi possível carregar as funções do servidor.'; }
}

async function enableNotifications() {
  if (!('Notification' in window) || Notification.permission !== 'default') return;
  try { await Notification.requestPermission(); } catch {}
}

async function openMicrophone() {
  stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
  stream.getAudioTracks().forEach(track => track.enabled = false);
}

function showConsole() {
  $('#login').classList.add('hidden'); $('#console').classList.remove('hidden');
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
    if (member.sourceType === 'ar') {
      const audio = document.getElementById(`audio-${id}`);
      const node = arAudioNodes.get(id);
      if (node) node.gain.gain.setValueAtTime(listenAr ? arVolume / 100 : 0, playbackContext.currentTime);
      if (audio) { audio.muted = Boolean(node) || !listenAr; audio.volume = arVolume / 100; if (listenAr && !node) audio.play().catch(() => {}); }
    }
  }
  if (listenAr) ensurePlaybackContext().catch(() => {});
}

function renderChannels() {
  const { listen, talk, talkAll } = session.role;
  $('#channel-grid').innerHTML = session.channels.filter(channel => listen.includes(channel.id) || talk.includes(channel.id)).map(channel => `
    <div class="channel"><div class="channel-head"><strong>${escapeHtml(channel.name)}</strong>${listen.includes(channel.id) ? '<span class="listen">● OUVINDO</span>' : ''}</div>
    ${talk.includes(channel.id) ? `<button class="talk" data-channel="${channel.id}">SEGURE PARA FALAR</button>` : '<div class="listen-only">SOMENTE ESCUTA</div>'}</div>`).join('');
  $('#all-wrap').innerHTML = talkAll ? '<button class="talk talk-all" data-channel="__all__">FALAR COM TODOS</button>' : '';
  document.querySelectorAll('.talk').forEach(bindTalk); renderReplyButton();
}

function renderReplyButton(directorName = '') {
  if (!replyGranted) { $('#reply-wrap').innerHTML = ''; return; }
  $('#reply-wrap').innerHTML = `<div class="reply-card"><p>🎧 Retorno liberado por ${escapeHtml(directorName || 'Direção')}</p><button class="talk reply-talk" data-channel="__reply__">SEGURE PARA RESPONDER</button><small>A permissão termina ao soltar o botão.</small></div>`;
  bindTalk($('#reply-wrap .talk'));
}

function bindTalk(button) {
  const start = event => { event.preventDefault(); setTalking(button.dataset.channel, true, button); };
  const stop = () => setTalking(button.dataset.channel, false, button);
  const blockSelection = event => event.preventDefault();
  button.setAttribute('draggable', 'false');
  button.addEventListener('contextmenu', blockSelection);
  button.addEventListener('selectstart', blockSelection);
  button.addEventListener('pointerdown', start); ['pointerup', 'pointercancel', 'pointerleave'].forEach(name => button.addEventListener(name, stop));
}

function setTalking(channelId, active, button) {
  if (!stream || socket?.readyState !== WebSocket.OPEN) return;
  stream.getAudioTracks().forEach(track => track.enabled = active); button?.classList.toggle('active', active);
  if (button) button.textContent = active ? 'TRANSMITINDO…' : channelId === '__all__' ? 'FALAR COM TODOS' : channelId === '__reply__' ? 'SEGURE PARA RESPONDER' : 'SEGURE PARA FALAR';
  socket.send(JSON.stringify({ type: 'talking', channelId, active }));
}

function connect() {
  clearTimeout(reconnectTimer); socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`);
  $('#connection').textContent = 'Conectando…'; $('#connection').classList.remove('online');
  socket.onopen = () => socket.send(JSON.stringify({ type: 'join', token: session.token }));
  socket.onmessage = async event => {
    const message = JSON.parse(event.data);
    if (message.type === 'auth-error') return logout();
    if (message.type === 'joined') { message.peers.forEach(peer => { memberProfiles.set(peer.id, peer); createPeer(peer.id, true); }); $('#connection').textContent = 'Conectado'; $('#connection').classList.add('online'); }
    if (message.type === 'signal') await handleSignal(message);
    if (message.type === 'members') { memberProfiles.clear(); message.members.forEach(member => memberProfiles.set(member.id, member)); renderMembers(message.members); renderArControl(); }
    if (message.type === 'peer-left') removePeer(message.id);
    if (message.type === 'talking') handleTalking(message);
    if (message.type === 'reply-granted') { replyGranted = true; renderReplyButton(message.directorName); playAlert(); }
    if (message.type === 'reply-revoked') { replyGranted = false; renderReplyButton(); }
    if (message.type === 'reply-grant-status') { message.active ? replyGrants.add(message.targetId) : replyGrants.delete(message.targetId); renderLastMembers(); }
    if (message.type === 'incoming-call') showIncomingCall(message);
    if (message.type === 'call-ended') hideIncomingCall(message.callId);
    if (message.type === 'call-status') handleCallStatus(message);
    if (message.type === 'configuration-updated') { alert('A configuração do intercom foi atualizada. Entre novamente.'); logout(); }
    if (message.type === 'ar-audio-configuration') { session.arAudio = message.arAudio; renderArControl(); }
  };
  socket.onclose = () => { peers.forEach((_, id) => removePeer(id)); $('#connection').textContent = 'Reconectando…'; $('#connection').classList.remove('online'); if (session) reconnectTimer = setTimeout(connect, 2000); };
}

function showIncomingCall(message) {
  incomingCall = message; $('#call-name').textContent = `${message.callerName} está chamando`;
  document.title = `CHAMADA SANTTOS — ${message.callerName}`;
  $('#incoming-call').classList.remove('hidden'); playCallAlert();
  if (navigator.vibrate) navigator.vibrate([350, 180, 350, 180, 600]);
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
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
  const button = document.querySelector(`.call-user[data-target="${message.targetId}"]`); if (!button) return;
  const labels = { ringing: 'CHAMANDO…', accepted: 'ATENDEU', declined: 'RECUSOU', missed: 'NÃO ATENDEU', unavailable: 'INDISPONÍVEL' };
  button.textContent = labels[message.status] || 'CHAMAR'; button.classList.toggle('calling', message.status === 'ringing');
  if (message.status !== 'ringing') setTimeout(() => { button.textContent = 'CHAMAR'; button.classList.remove('calling'); }, 2500);
}

function playCallAlert() {
  playAlert(); setTimeout(() => incomingCall && playAlert(), 450); setTimeout(() => incomingCall && playAlert(), 900);
}

function playAlert() {
  const context = new (window.AudioContext || window.webkitAudioContext)(); const oscillator = context.createOscillator(), gain = context.createGain();
  oscillator.frequency.value = 880; gain.gain.value = 0.08; oscillator.connect(gain); gain.connect(context.destination); oscillator.start(); oscillator.stop(context.currentTime + 0.16);
}

function signal(target, data) { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'signal', target, data })); }

function createPeer(id, initiator) {
  const pc = new RTCPeerConnection({ iceServers: session.iceServers }); peers.set(id, pc); stream.getTracks().forEach(track => pc.addTrack(track, stream));
  pc.onicecandidate = event => event.candidate && signal(id, { candidate: event.candidate });
  pc.ontrack = event => { let audio = document.getElementById(`audio-${id}`); const isAr = memberProfiles.get(id)?.sourceType === 'ar'; if (!audio) { audio = document.createElement('audio'); audio.id = `audio-${id}`; audio.autoplay = true; audio.muted = isAr ? true : !activeTalks.has(id); document.body.append(audio); } audio.srcObject = event.streams[0]; if (isAr) connectArAudio(id, event.streams[0]).then(applyArPreference); else audio.play().catch(() => {}); };
  if (initiator) pc.createOffer().then(offer => pc.setLocalDescription(offer)).then(() => signal(id, { description: pc.localDescription })); return pc;
}

async function handleSignal(message) {
  const pc = peers.get(message.from) || createPeer(message.from, false), data = message.data;
  if (data.description) { await pc.setRemoteDescription(data.description); if (data.description.type === 'offer') { await pc.setLocalDescription(await pc.createAnswer()); signal(message.from, { description: pc.localDescription }); } }
  else if (data.candidate) await pc.addIceCandidate(data.candidate).catch(() => {});
}

function handleTalking(message) {
  if (message.active) activeTalks.set(message.id, message.channelId); else activeTalks.delete(message.id);
  const audio = document.getElementById(`audio-${message.id}`); if (audio) audio.muted = !message.active;
  document.querySelector(`[data-id="${message.id}"]`)?.classList.toggle('talking', message.active);
}

function removePeer(id) { peers.get(id)?.close(); peers.delete(id); activeTalks.delete(id); replyGrants.delete(id); memberProfiles.delete(id); const arNode = arAudioNodes.get(id); arNode?.source.disconnect(); arNode?.gain.disconnect(); arAudioNodes.delete(id); document.getElementById(`audio-${id}`)?.remove(); renderArControl(); }
let lastMembers = [];
function renderLastMembers() { renderMembers(lastMembers); }
function renderMembers(members) {
  lastMembers = members;
  $('#members').innerHTML = members.filter(member => member.sourceType !== 'ar').map(member => {
    const canGrant = session.role.talkAll && member.id !== session.user.id && member.roleId === 'reporter';
    const canCall = session.role.talkAll && member.id !== session.user.id;
    const rooms = member.rooms?.length ? member.rooms.join(', ') : 'Nenhuma';
    return `<div class="member ${activeTalks.has(member.id) ? 'talking' : ''}" data-id="${member.id}"><span class="member-dot"></span><span class="member-identification"><strong>${escapeHtml(member.name)}</strong><small>Função: ${escapeHtml(member.roleName || member.roleId)} · Salas: ${escapeHtml(rooms)}</small></span><span class="member-buttons">${canCall ? `<button class="call-user" data-target="${member.id}">CHAMAR</button>` : ''}${canGrant ? `<button class="grant-reply ${replyGrants.has(member.id) ? 'granted' : ''}" data-target="${member.id}">${replyGrants.has(member.id) ? 'CANCELAR RETORNO' : 'LIBERAR RESPOSTA'}</button>` : ''}</span></div>`;
  }).join('');
  document.querySelectorAll('.grant-reply').forEach(button => button.onclick = () => socket.send(JSON.stringify({ type: replyGrants.has(button.dataset.target) ? 'revoke-reply' : 'grant-reply', targetId: button.dataset.target })));
  document.querySelectorAll('.call-user').forEach(button => button.onclick = () => socket.send(JSON.stringify({ type: 'call-user', targetId: button.dataset.target })));
}

function logout() { session = null; clearTimeout(reconnectTimer); socket?.close(); stream?.getTracks().forEach(track => track.stop()); location.reload(); }
$('#login-button').addEventListener('click', login); $('#display-name').addEventListener('keydown', event => event.key === 'Enter' && login()); $('#leave').addEventListener('click', logout);
$('#accept-call').addEventListener('click', () => answerCall(true)); $('#decline-call').addEventListener('click', () => answerCall(false));
window.addEventListener('blur', () => document.querySelectorAll('.talk.active').forEach(button => setTalking(button.dataset.channel, false, button)));
document.addEventListener('pointerdown', () => { if (listenAr && playbackContext?.state === 'suspended') playbackContext.resume().catch(() => {}); }, { passive: true });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js');
initializeLogin();
