// Servidor de mídia central (SFU) do Santtos Intercom, baseado em mediasoup.
//
// Cada participante envia o próprio microfone UMA vez para o servidor (um "producer").
// O servidor cria, para cada ouvinte, um "consumer" pausado de cada producer e só o
// retoma quando o ouvinte tem permissão de ouvir aquela fala. Consumer pausado não
// envia nenhum pacote: o isolamento por canal é decidido aqui, não no aparelho.
//
// Portas (UDP e TCP):
//   MEDIA_PORT (40000)        rede local (um ICE candidate por IPv4 da máquina)
//   MEDIA_PUBLIC_PORT (40001) internet, anunciada com o IP público (encaminhe no roteador)
const os = require('os');
const dgram = require('dgram');
const crypto = require('crypto');

const MEDIA_PORT = Number(process.env.MEDIA_PORT || 40000);
const MEDIA_PUBLIC_PORT = Number(process.env.MEDIA_PUBLIC_PORT || MEDIA_PORT + 1);
const MEDIA_CODECS = [{ kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2, parameters: { useinbandfec: 1, usedtx: 1 } }];

let mediasoup = null;
try { mediasoup = require('mediasoup'); } catch (error) { mediasoup = null; }

function lanAddresses() {
  const list = [];
  for (const interfaces of Object.values(os.networkInterfaces())) {
    for (const item of interfaces || []) if (item.family === 'IPv4' && !item.internal) list.push(item.address);
  }
  return list;
}

// Descobre o IP público com uma consulta STUN (RFC 5389), sem dependências.
function stunPublicIp(host = 'stun.l.google.com', port = 19302, timeoutMs = 2500) {
  return new Promise(resolve => {
    const socket = dgram.createSocket('udp4'); const id = crypto.randomBytes(12);
    const done = value => { clearTimeout(timer); try { socket.close(); } catch {} resolve(value); };
    const timer = setTimeout(() => done(''), timeoutMs);
    socket.on('error', () => done(''));
    socket.on('message', msg => {
      if (msg.length < 20 || !msg.subarray(8, 20).equals(id)) return;
      let offset = 20;
      while (offset + 4 <= msg.length) {
        const type = msg.readUInt16BE(offset), length = msg.readUInt16BE(offset + 2), value = offset + 4;
        if ((type === 0x0020 || type === 0x0001) && msg[value + 1] === 0x01) {
          const raw = msg.subarray(value + 4, value + 8);
          const bytes = type === 0x0020 ? [...raw].map((byte, i) => byte ^ [0x21, 0x12, 0xa4, 0x42][i]) : [...raw];
          return done(bytes.join('.'));
        }
        offset = value + length + ((4 - (length % 4)) % 4);
      }
      done('');
    });
    const request = Buffer.alloc(20); request.writeUInt16BE(0x0001, 0); request.writeUInt16BE(0, 2); request.writeUInt32BE(0x2112a442, 4); id.copy(request, 8);
    socket.send(request, port, host, error => { if (error) done(''); });
  });
}

class MediaServer {
  constructor() {
    this.available = Boolean(mediasoup);
    this.worker = null; this.router = null; this.webRtcServer = null;
    this.peers = new Map(); // ws.id -> estado de mídia do participante
    this.addresses = { lan: [], public: '' };
    this.desiredListeners = () => new Set(); // definido pelo server.js
    this.notify = () => {}; // definido pelo server.js
    this.pending = new Set();
  }

  async start() {
    if (!mediasoup) throw new Error('mediasoup não está instalado. Rode "npm install".');
    const lan = (process.env.MEDIA_LAN_IPS ? process.env.MEDIA_LAN_IPS.split(',') : lanAddresses()).map(ip => ip.trim()).filter(Boolean);
    const publicIp = process.env.MEDIA_PUBLIC_IP ?? (process.env.MEDIA_DISABLE_PUBLIC === '1' ? '' : await stunPublicIp());
    const listenInfos = [];
    for (const ip of ['127.0.0.1', ...lan]) for (const protocol of ['udp', 'tcp']) listenInfos.push({ protocol, ip, port: MEDIA_PORT });
    if (publicIp && !lan.includes(publicIp) && lan.length) {
      for (const protocol of ['udp', 'tcp']) listenInfos.push({ protocol, ip: lan[0], port: MEDIA_PUBLIC_PORT, announcedAddress: publicIp });
    }
    this.addresses = { lan, public: publicIp || '' };
    this.worker = await mediasoup.createWorker({ logLevel: 'warn' });
    this.worker.on('died', error => { console.error('Servidor de mídia (mediasoup) parou:', error); setTimeout(() => process.exit(1), 1000); });
    this.webRtcServer = await this.worker.createWebRtcServer({ listenInfos });
    this.router = await this.worker.createRouter({ mediaCodecs: MEDIA_CODECS });
    return this.addresses;
  }

  async close() { try { await this.worker?.close(); } catch {} }

  get rtpCapabilities() { return this.router?.rtpCapabilities || null; }

  peer(ws) {
    let state = this.peers.get(ws.id);
    if (!state) { state = { ws, transports: new Map(), producer: null, consumers: new Map(), rtpCapabilities: null }; this.peers.set(ws.id, state); }
    return state;
  }

  removePeer(ws) {
    const state = this.peers.get(ws.id); if (!state) return;
    this.peers.delete(ws.id);
    for (const transport of state.transports.values()) transport.close(); // fecha producer e consumers
    for (const other of this.peers.values()) {
      const consumer = other.consumers.get(ws.id);
      if (consumer) { consumer.close(); other.consumers.delete(ws.id); }
    }
  }

  // Requisições do cliente (mediasoup-client) recebidas pelo WebSocket.
  async handle(ws, method, data = {}) {
    if (!this.router) throw new Error('Servidor de mídia indisponível.');
    const state = this.peer(ws);
    if (method === 'media-setup') {
      if (!data.rtpCapabilities || typeof data.rtpCapabilities !== 'object') throw new Error('Capacidades de mídia ausentes.');
      state.rtpCapabilities = data.rtpCapabilities;
      for (const transport of state.transports.values()) transport.close();
      state.transports.clear(); state.consumers.clear(); state.producer = null;
      const result = {};
      for (const direction of ['send', 'recv']) {
        const transport = await this.router.createWebRtcTransport({ webRtcServer: this.webRtcServer, enableUdp: true, enableTcp: true, preferUdp: true, appData: { direction } });
        state.transports.set(transport.id, transport);
        if (direction === 'recv') state.recvTransport = transport;
        result[direction] = { id: transport.id, iceParameters: transport.iceParameters, iceCandidates: transport.iceCandidates, dtlsParameters: transport.dtlsParameters };
      }
      return result;
    }
    if (method === 'connect-transport') {
      const transport = state.transports.get(String(data.transportId));
      if (!transport) throw new Error('Transporte não encontrado.');
      await transport.connect({ dtlsParameters: data.dtlsParameters });
      return {};
    }
    if (method === 'produce') {
      const transport = state.transports.get(String(data.transportId));
      if (!transport || transport.appData.direction !== 'send') throw new Error('Transporte de envio inválido.');
      if (data.kind !== 'audio') throw new Error('Somente áudio é permitido.');
      state.producer?.close();
      state.producer = await transport.produce({ kind: 'audio', rtpParameters: data.rtpParameters });
      state.producer.on('transportclose', () => { if (state.producer?.closed) state.producer = null; });
      for (const listener of this.peers.values()) if (listener !== state) await this.ensureConsumer(listener, state);
      return { id: state.producer.id };
    }
    if (method === 'recv-ready') {
      for (const speaker of this.peers.values()) if (speaker !== state) await this.ensureConsumer(state, speaker);
      return {};
    }
    if (method === 'consumer-ready') {
      const consumer = [...state.consumers.values()].find(item => item.id === data.consumerId);
      if (consumer) { consumer.appData.ready = true; this.applyConsumer(state, consumer); }
      return {};
    }
    throw new Error('Método de mídia desconhecido.');
  }

  // Cria (pausado) o consumer do ouvinte para o microfone do falante.
  async ensureConsumer(listener, speaker) {
    const producer = speaker.producer;
    if (listener.ws.user?.sourceType === 'ar') return; // a fonte do AR só transmite
    if (!producer || producer.closed || !listener.recvTransport || listener.recvTransport.closed || !listener.rtpCapabilities) return;
    const key = `${listener.ws.id}>${speaker.ws.id}`;
    if (listener.consumers.has(speaker.ws.id) || this.pending.has(key)) return;
    if (!this.router.canConsume({ producerId: producer.id, rtpCapabilities: listener.rtpCapabilities })) return;
    this.pending.add(key);
    let consumer;
    try { consumer = await listener.recvTransport.consume({ producerId: producer.id, rtpCapabilities: listener.rtpCapabilities, paused: true, appData: { speakerId: speaker.ws.id, ready: false } }); }
    finally { this.pending.delete(key); }
    if (!this.peers.has(listener.ws.id) || !this.peers.has(speaker.ws.id)) { consumer.close(); return; }
    listener.consumers.set(speaker.ws.id, consumer);
    const forget = () => { if (listener.consumers.get(speaker.ws.id) === consumer) listener.consumers.delete(speaker.ws.id); };
    consumer.on('producerclose', () => { forget(); this.notify(listener.ws, { type: 'consumer-closed', consumerId: consumer.id }); });
    consumer.on('transportclose', forget);
    this.notify(listener.ws, { type: 'consume', consumerId: consumer.id, producerId: producer.id, kind: consumer.kind, rtpParameters: consumer.rtpParameters, peerId: speaker.ws.id, sourceType: speaker.ws.user?.sourceType || 'operator' });
  }

  applyConsumer(listener, consumer) {
    if (!consumer.appData.ready || consumer.closed) return;
    const allowed = this.desiredListeners(consumer.appData.speakerId).has(listener.ws.id);
    if (allowed && consumer.paused) consumer.resume().catch(() => {});
    else if (!allowed && !consumer.paused) consumer.pause().catch(() => {});
  }

  // Reaplica as permissões de escuta de um falante (ou de todos).
  sync(speakerId) {
    for (const listener of this.peers.values()) {
      for (const consumer of listener.consumers.values()) if (!speakerId || consumer.appData.speakerId === speakerId) this.applyConsumer(listener, consumer);
    }
  }

  // Diagnóstico por participante: estado das conexões de áudio e bytes enviados ao servidor.
  async peerStats() {
    const list = [];
    for (const [id, state] of this.peers) {
      const transports = [...state.transports.values()];
      const send = transports.find(item => item.appData.direction === 'send');
      const recv = transports.find(item => item.appData.direction === 'recv');
      let producerBytes = 0;
      try { for (const stat of (state.producer && !state.producer.closed) ? await state.producer.getStats() : []) producerBytes += stat.byteCount || 0; } catch {}
      list.push({ id, name: state.ws.user?.displayName, sendIce: send?.iceState || 'none', recvIce: recv?.iceState || 'none', sendDtls: send?.dtlsState || 'none', producing: Boolean(state.producer && !state.producer.closed), producerBytes, consumers: state.consumers.size });
    }
    return list;
  }

  // Para testes e diagnóstico: quem está recebendo áudio de quem agora.
  flows() {
    const list = [];
    for (const listener of this.peers.values()) for (const consumer of listener.consumers.values()) if (!consumer.paused) list.push({ from: consumer.appData.speakerId, to: listener.ws.id });
    return list;
  }
}

module.exports = { MediaServer, MEDIA_PORT, MEDIA_PUBLIC_PORT, stunPublicIp };
