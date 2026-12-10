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
| Áudio no alto-falante e Bluetooth | ✅ | ✅ (`AVAudioSession` com `defaultToSpeaker`) |
| Ícone e tela inicial próprios | ✅ | ✅ |

Na primeira abertura o app pede o **endereço do servidor** (o link HTTPS do gerenciamento
ou o IP da rede local, ex.: `192.168.0.10:8080`). Ele fica salvo no aparelho.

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
- **Link do Quick Tunnel muda** a cada reinício do servidor; atualize o endereço no app
  (ou use um túnel nomeado da Cloudflare / domínio fixo).
