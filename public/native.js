/*
 * Camada de integração com o aparelho.
 * - No navegador: usa Wake Lock e vibração quando disponíveis.
 * - No app Android/iPhone (Capacitor): usa os plugins nativos de tela ligada, vibração
 *   e serviço em primeiro plano (Android), que mantém o áudio com a tela bloqueada.
 * O mesmo arquivo é usado pelo servidor web e pelo app, sem bundler.
 */
(function () {
  const cap = window.Capacitor;
  const native = Boolean(cap?.isNativePlatform?.());
  const platform = native ? cap.getPlatform() : 'web';
  const plugin = name => { try { return native ? cap.registerPlugin(name) : null; } catch { return null; } };
  const KeepAwake = plugin('KeepAwake');
  const Haptics = plugin('Haptics');
  const ForegroundService = platform === 'android' ? plugin('ForegroundService') : null;
  const App = plugin('App');
  const SERVER_KEY = 'santtos-server-url';
  let wakeLock = null;

  async function requestWebWakeLock() {
    if (native || !('wakeLock' in navigator) || document.hidden) return;
    try { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener?.('release', () => { wakeLock = null; }); } catch {}
  }

  function normalizeServerUrl(value) {
    let text = String(value || '').trim();
    if (!text) return '';
    if (!/^https?:\/\//i.test(text)) text = `${/^(\d{1,3}\.){3}\d{1,3}(:\d+)?$|^localhost/i.test(text) ? 'http' : 'https'}://${text}`;
    try { const url = new URL(text); return `${url.protocol}//${url.host}`; } catch { return ''; }
  }

  // QR code do gerenciamento: santtos-intercom://connect?server=https://xxxx.trycloudflare.com
  function handleOpenUrl(url) {
    try {
      const parsed = new URL(url);
      const server = normalizeServerUrl(parsed.searchParams.get('server'));
      if (!server) return;
      localStorage.setItem(SERVER_KEY, server);
      window.dispatchEvent(new CustomEvent('santtos-server-changed', { detail: server }));
    } catch {}
  }
  if (App) {
    App.addListener('appUrlOpen', event => handleOpenUrl(event.url)).catch?.(() => {});
    App.getLaunchUrl?.().then(result => result?.url && handleOpenUrl(result.url)).catch(() => {});
  }

  window.SanttosNative = {
    native, platform,
    serverUrl() { return native ? localStorage.getItem(SERVER_KEY) || '' : ''; },
    setServerUrl(value) { const url = normalizeServerUrl(value); if (url) localStorage.setItem(SERVER_KEY, url); return url; },
    normalizeServerUrl,
    async sessionStarted() {
      if (KeepAwake) KeepAwake.keepAwake().catch(() => {});
      else requestWebWakeLock();
      if (ForegroundService) {
        try {
          const status = await ForegroundService.checkPermissions?.();
          if (status && status.display !== 'granted') await ForegroundService.requestPermissions();
        } catch {}
        ForegroundService.startForegroundService({
          id: 4242, title: 'Santtos Intercom', body: 'Conectado ao intercom. Toque para abrir.',
          smallIcon: 'ic_stat_intercom', serviceType: 128, silent: true
        }).catch(error => console.warn('Serviço em primeiro plano indisponível.', error));
      }
    },
    async sessionEnded() {
      if (KeepAwake) KeepAwake.allowSleep().catch(() => {});
      else if (wakeLock) wakeLock.release().catch(() => {});
      if (ForegroundService) ForegroundService.stopForegroundService().catch(() => {});
    },
    talkFeedback(active) {
      if (Haptics) Haptics.impact({ style: active ? 'HEAVY' : 'LIGHT' }).catch(() => {});
      else if (navigator.vibrate) navigator.vibrate(active ? 35 : 15);
    },
    alertFeedback() {
      if (Haptics) Haptics.vibrate({ duration: 600 }).catch(() => {});
      else if (navigator.vibrate) navigator.vibrate([350, 180, 350, 180, 600]);
    },
    resumeWakeLock: requestWebWakeLock
  };
})();
