/*
 * Cliente do servidor de mídia central (SFU). Usado pelo console do operador, pela fonte do
 * Áudio do AR (gerenciamento) e pelo app mobile. Depende de vendor/mediasoup-client.min.js.
 *
 * Fluxo: o microfone é enviado uma única vez ao servidor; o servidor manda "consume" para cada
 * outro participante e só libera (resume) o áudio para quem tem permissão de ouvir.
 */
(function () {
  function isIOS() {
    const cap = window.Capacitor;
    if (cap?.isNativePlatform?.() && cap.getPlatform() === 'ios') return true;
    return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  async function createDevice() {
    const { Device } = window.mediasoupClient;
    const make = async handlerName => (typeof Device.factory === 'function' ? Device.factory(handlerName ? { handlerName } : undefined) : new Device(handlerName ? { handlerName } : undefined));
    // WKWebView (app iPhone) não se identifica como Safari no User-Agent: força o handler correto.
    if (isIOS()) return make('Safari12');
    try { return await make(); } catch (error) {
      if (error.name === 'UnsupportedError' && window.RTCRtpTransceiver) return make('Chrome111');
      throw error;
    }
  }

  class SanttosMedia {
    constructor({ send, onTrack = () => {}, onTrackEnded = () => {}, onState = () => {} }) {
      this.send = send; this.onTrack = onTrack; this.onTrackEnded = onTrackEnded; this.onState = onState;
      this.pending = new Map(); this.nextId = 1; this.consumers = new Map(); this.consumeQueue = Promise.resolve();
      this.device = null; this.sendTransport = null; this.recvTransport = null; this.producer = null; this.closed = false;
    }

    request(method, data = {}) {
      const id = this.nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Servidor de mídia não respondeu (${method}).`)); }, 15000);
        this.pending.set(id, { resolve, reject, timer });
        try { this.send({ type: 'request', id, method, data }); } catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
      });
    }

    // Retorna true se a mensagem do WebSocket era do servidor de mídia.
    handleMessage(message) {
      if (message.type === 'response') {
        const entry = this.pending.get(message.id); if (!entry) return true;
        clearTimeout(entry.timer); this.pending.delete(message.id);
        message.ok ? entry.resolve(message.data) : entry.reject(new Error(message.error || 'Falha no servidor de mídia.'));
        return true;
      }
      if (message.type === 'consume') { this.consumeQueue = this.consumeQueue.then(() => this.consume(message)).catch(error => console.warn('Falha ao receber áudio', error)); return true; }
      if (message.type === 'consumer-closed') { this.dropConsumer(message.consumerId); return true; }
      return false;
    }

    bindTransport(transport) {
      transport.on('connect', ({ dtlsParameters }, callback, errback) => { this.request('connect-transport', { transportId: transport.id, dtlsParameters }).then(() => callback(), errback); });
      transport.on('connectionstatechange', state => this.onState(transport.direction, state));
    }

    /** Conecta ao servidor. track: trilha a enviar (ou null para só ouvir). receive: receber áudio dos outros. */
    async start(routerRtpCapabilities, { track = null, receive = true, paused = true } = {}) {
      if (!routerRtpCapabilities) throw new Error('O servidor não informou as capacidades de mídia.');
      this.device = await createDevice();
      await this.device.load({ routerRtpCapabilities });
      if (!this.device.canProduce('audio') && track) throw new Error('Este aparelho não consegue enviar áudio para o servidor.');
      const params = await this.request('media-setup', { rtpCapabilities: this.device.rtpCapabilities });
      if (this.closed) return;
      this.sendTransport = this.device.createSendTransport(params.send); this.bindTransport(this.sendTransport);
      this.sendTransport.on('produce', ({ kind, rtpParameters }, callback, errback) => {
        this.request('produce', { transportId: this.sendTransport.id, kind, rtpParameters }).then(({ id }) => callback({ id }), errback);
      });
      this.recvTransport = this.device.createRecvTransport(params.recv); this.bindTransport(this.recvTransport);
      if (track) {
        this.producer = await this.sendTransport.produce({ track, stopTracks: false, zeroRtpOnPause: true, disableTrackOnPause: true, codecOptions: { opusStereo: false, opusDtx: true, opusFec: true } });
        if (paused) this.producer.pause();
      }
      if (receive) await this.request('recv-ready');
    }

    async consume({ consumerId, producerId, kind, rtpParameters, peerId, sourceType }) {
      if (!this.recvTransport || this.closed) return;
      const consumer = await this.recvTransport.consume({ id: consumerId, producerId, kind, rtpParameters });
      consumer.appData.peerId = peerId;
      this.consumers.set(consumerId, consumer);
      this.onTrack(peerId, consumer.track, sourceType);
      await this.request('consumer-ready', { consumerId });
    }

    dropConsumer(consumerId) {
      const consumer = this.consumers.get(consumerId); if (!consumer) return;
      this.consumers.delete(consumerId); consumer.close(); this.onTrackEnded(consumer.appData.peerId);
    }

    setTalking(active) {
      if (!this.producer || this.producer.closed) return;
      active ? this.producer.resume() : this.producer.pause();
    }

    close() {
      this.closed = true;
      for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('Conexão encerrada.')); }
      this.pending.clear();
      for (const consumer of this.consumers.values()) consumer.close();
      this.consumers.clear();
      try { this.producer?.close(); } catch {}
      try { this.sendTransport?.close(); } catch {}
      try { this.recvTransport?.close(); } catch {}
    }
  }

  window.SanttosMedia = SanttosMedia;
})();
