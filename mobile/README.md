# Santtos Intercom — app Android e iPhone

App nativo feito com [Capacitor](https://capacitorjs.com). Ele usa a **mesma interface** de `public/`
(copiada para `www/` no build), então qualquer melhoria no cliente web chega ao app.

## O que o app faz a mais que o navegador

| Recurso | Android | iPhone |
| --- | --- | --- |
| Microfone em rede local `http://` (sem HTTPS) | ✅ | ✅ |
| Continua conectado com a tela bloqueada | ✅ serviço em primeiro plano (notificação fixa) | ⚠️ modo de áudio em segundo plano (ver limitações) |
| Tela sempre ligada no console | ✅ | ✅ |
| Vibração ao apertar/soltar o PTT e em chamadas | ✅ | ✅ (Taptic Engine) |
| Áudio no alto-falante, troca automática para fone/Bluetooth | ✅ (`MainActivity`) | ✅ (`AVAudioSession` com `defaultToSpeaker`) |
| Ícone e tela inicial próprios | ✅ | ✅ |
| Configuração pelo QR code do gerenciamento | ✅ | ✅ |
| Botões de volume controlam o intercom | ✅ | ✅ |

Na primeira abertura o app pede o **endereço do servidor**. O jeito mais fácil: no gerenciamento,
cartão *Acesso externo*, aponte a câmera do celular para o QR code **App Santtos** — o app abre já
configurado (link `santtos-intercom://connect?server=...`). Também dá para digitar o link HTTPS ou o
IP da rede local (ex.: `192.168.0.10:8080`). O endereço fica salvo no aparelho.

O áudio passa pelo **servidor de mídia central** do Santtos Intercom (portas 40000/40001), então
cada celular mantém só 2 conexões de áudio, não importa quantas pessoas estejam no intercom.

## Gerar os apps

Requisitos: Node.js 22+, JDK 21 e Android SDK (Android); macOS com Xcode 16+ (iPhone).

```bash
cd mobile
npm ci
npm run sync          # copia public/ para www/ e atualiza os projetos nativos
```

### Android

```bash
npm run android:debug  # APK de teste em android/app/build/outputs/apk/debug/app-debug.apk
npm run open:android   # abre no Android Studio (para assinar e publicar)
```

O workflow **App mobile** do GitHub Actions gera o APK de teste a cada push (aba Actions → artefato
`santtos-intercom-android-debug`). Para a Play Store, crie uma keystore e gere o `.aab` com
`npm run android:release` (configure a assinatura no Android Studio em *Build → Generate Signed Bundle*).

### iPhone

```bash
npm run open:ios       # abre no Xcode (somente macOS)
```

No Xcode: selecione seu time em *Signing & Capabilities* e rode no aparelho. Para distribuir,
use *Product → Archive* e envie ao TestFlight. O CI só compila para o simulador (sem assinatura).

### Ícones

Os arquivos-fonte ficam em `resources/`. Depois de trocar, rode `npm run assets`.

## Limitações conhecidas

- **iPhone em segundo plano:** o iOS suspende o WebView de forma agressiva. O modo `audio` ajuda,
  mas a conexão pode cair após alguns minutos com a tela bloqueada; ao voltar ao app ela é refeita
  na hora. Garantia total exigiria CallKit/PushKit e um motor WebRTC nativo.
- **Link do Quick Tunnel muda** a cada reinício do servidor; escaneie o QR code de novo
  (ou use um túnel nomeado da Cloudflare / domínio fixo).
- **Fora da rede local** o áudio precisa alcançar o servidor de mídia: encaminhe a porta
  40001 UDP/TCP no roteador ou use uma VPN como o Tailscale (o IP da VPN é detectado sozinho).
