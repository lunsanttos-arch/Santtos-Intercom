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

1. Instale o Node.js 22 LTS ou mais novo.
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
- `MEDIA_PORT`: porta UDP/TCP do servidor de mídia na rede local (padrão `40000`).
- `MEDIA_PUBLIC_PORT`: porta UDP/TCP anunciada com o IP público, para acesso pela internet (padrão `40001`).
- `MEDIA_PUBLIC_IP`: IP público a anunciar (padrão: detectado por STUN). `MEDIA_DISABLE_PUBLIC=1` desliga.
- `MEDIA_LAN_IPS`: lista de IPs locais a usar (padrão: todos os IPv4 da máquina).

## Servidor de mídia (áudio)

O áudio passa por um servidor de mídia central (SFU, com [mediasoup](https://mediasoup.org)) que roda
dentro do próprio servidor. Cada participante envia o microfone uma vez e recebe por uma única
conexão, então o consumo no celular não cresce com o número de pessoas. O servidor só encaminha
cada fala para quem tem permissão de ouvir aquele canal.

- **Rede local:** funciona sozinho (o instalador libera as portas 40000-40001 no firewall do Windows).
- **Internet (link HTTPS do túnel):** o túnel leva só a interface; o áudio precisa chegar ao PC.
  Encaminhe a porta **40001 UDP e TCP** do roteador para o PC do servidor, ou use uma VPN como o
  Tailscale. O gerenciamento mostra o IP público detectado.

Teste ponta a ponta com navegadores reais (precisa do Playwright): `npm run test:e2e -- http://localhost:8080`.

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
- Áudio isolado por canal no servidor de mídia: cada fala só é encaminhada para quem pode ouvir. Quem não tem permissão não recebe nenhum pacote, e nenhum cliente consegue liberar o áudio para si.
- O Áudio do AR só é encaminhado para quem marcou OUVIR.

## Licença

Código proprietário da Santtos. Todos os direitos reservados.
