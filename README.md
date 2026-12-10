# Santtos Intercom

Intercom de produção para TV, eventos e transmissões ao vivo. O sistema oferece canais configuráveis, push-to-talk, chamadas individuais, permissões por função, áudio do AR e acesso por rede local ou HTTPS.

## Recursos atuais

- Entrada rápida com nome e função.
- Canais e permissões configuráveis pelo gerenciamento.
- Push-to-talk com proteção para toque prolongado no iPhone.
- Chamadas individuais da Direção.
- Liberação temporária de resposta para repórteres.
- Fonte de Áudio do AR com escuta e volume individual.
- Lista de conectados com função e salas.
- Servidor Windows em segundo plano.
- Cloudflare Quick Tunnel automático para acesso HTTPS.
- Interface responsiva para Windows, Android e iPhone.

## Instalação no Windows

1. Instale o Node.js LTS.
2. Execute `INSTALAR-SERVIDOR.bat` como administrador.
3. O instalador baixa as dependências e tenta baixar o `cloudflared.exe` oficial.
4. Abra o gerenciamento e copie o link HTTPS para os participantes.

Gerenciamento inicial: usuário `admin`, senha `2468`. Troque a senha no próprio gerenciamento (cartão **Senha do gerenciamento**) antes de qualquer implantação definitiva; o painel avisa enquanto a senha padrão estiver em uso.

## App Android e iPhone

O app nativo fica em [`mobile/`](mobile/README.md) e reaproveita a interface de `public/`. O GitHub Actions gera o APK de teste a cada push.

## Desenvolvimento

```powershell
npm install
npm test
npm start
```

O servidor usa a porta `8080` por padrão. Variáveis disponíveis:

- `PORT`: porta HTTP.
- `HOST`: interface de escuta.
- `DATA_DIR`: pasta externa para dados persistentes.
- `CLOUDFLARED_PATH`: caminho alternativo do executável Cloudflare Tunnel.
- `SESSION_TTL_HOURS`: horas até uma sessão sem uso expirar (padrão `24`).

## Dados persistentes

A pasta `data` contém usuários, funções, canais, senhas derivadas e logs. Ela nunca deve ser enviada ao GitHub. Faça backup dessa pasta antes de atualizar ou mover o servidor.

## Edições planejadas

### Santtos Intercom

Edição comum baseada em WebRTC, com acesso pelo navegador e aplicativo Windows.

### Santtos Intercom Pro

Edição profissional planejada com motor de áudio nativo, integração via Dante Virtual Soundcard/ASIO, matriz de canais, mix-minus, medidores e futura integração direta com o vMix.

## Segurança

- O repositório não inclui a pasta `data`, tokens, logs ou credenciais operacionais.
- O link `trycloudflare.com` é temporário e não substitui autenticação forte.
- O login do gerenciamento bloqueia o IP por 10 minutos após 8 senhas erradas.
- Áudio isolado por canal: ao apertar o PTT, o servidor informa a quem fala quais conexões podem ouvir, e o aparelho só envia o microfone a elas (`RTCRtpSender.replaceTrack`). Quem não tem permissão não recebe nenhum pacote de áudio.
- A fonte de Áudio do AR continua sendo enviada a todos os operadores (o botão OUVIR só controla a reprodução).
- Para produção pela internet, o projeto ainda precisa de TURN. Com muitos participantes, a malha WebRTC (cada um conectado a todos) pesa; um SFU resolveria isso.

## Licença

Código proprietário da Santtos. Todos os direitos reservados.
