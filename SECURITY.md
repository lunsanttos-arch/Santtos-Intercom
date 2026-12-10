# Segurança

## Arquivos que nunca devem ser enviados

- `data/state.json`
- `data/logs/`
- `.env`
- Tokens, credenciais TURN ou chaves Cloudflare

## Implantação

A versão atual é um MVP operacional. Antes de exposição permanente à internet:

1. Troque a senha administrativa inicial.
2. Configure autenticação dos participantes.
3. Utilize um domínio e túnel permanente.
4. Configure um servidor TURN autenticado.
5. Restrinja firewall e acesso administrativo.

Problemas de segurança devem ser comunicados diretamente à Santtos e não publicados em issues abertas.
