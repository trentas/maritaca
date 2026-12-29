# Deploy em produção

A maritaca roda num host de produção, e a stack dela é declarada num repositório de infraestrutura separado, de onde o `docker-compose.yaml` é rsyncado para `/opt/maritaca` no host.

A divisão é essa, e vale entendê-la antes de mexer:

| | quem é dono | onde |
|---|---|---|
| Imagens (api, worker, migrate) | este repo | GHCR, via `.github/workflows/deploy.yml` |
| `docker-compose.yaml` da stack | repositório de infraestrutura | `/opt/maritaca` no host |
| `.env` de produção | repositório de infraestrutura (gerenciador de segredos) | `/opt/maritaca/.env` no host |
| Trocar a versão em execução | este repo | workflow, alterando só a linha `TAG=` |

> **O `.env` de produção não é gerado por este repo.** Ele carrega `POSTGRES_PASSWORD`, `AUDIT_ENCRYPTION_KEY` e `INTEGRATION_ENCRYPTION_KEY`, e essas duas últimas cifram colunas do banco: sem as **mesmas** chaves, o dado existente fica ilegível. O workflow altera exatamente uma linha daquele arquivo, a do `TAG`.

## Como o deploy funciona

Disparo por push de tag `v*` ou manual (**Actions → Deploy to production → Run workflow**).

1. **build-and-push** — constrói as três imagens e publica no GHCR com as tags `latest` e `sha-<commit>`.
2. **deploy** — entra na tailnet, conecta por SSH no host de produção e, em `/opt/maritaca`:
   - troca a linha `TAG=` do `.env` para `sha-<commit>`;
   - `docker compose pull`;
   - `docker compose up -d postgres` e `docker compose run --rm migrate` — **migrations antes de subir a app**, para nenhum processo novo encostar em schema velho;
   - `docker compose up -d --remove-orphans`;
   - `docker image prune -af --filter until=24h` (as tags são imutáveis, então versão velha nunca vira dangling; sem o `-a` o disco enche);
   - health check chamando `/health` de dentro do container, já que a stack não publica porta no host.

## GitHub Environment `production`

| Tipo | Nome | Obrigatório | Descrição |
|---|---|---|---|
| Variable | `DEPLOY_HOST` | Sim | Nome do host de produção na tailnet (MagicDNS) |
| Variable | `DEPLOY_PATH` | Sim | Diretório da stack no host — `/opt/maritaca` |
| Variable | `DEPLOY_USER` | Não | Usuário SSH. Default: `deploy` |
| Secret | `TS_CI_AUTHKEY` | Sim | Auth key da Tailscale para o runner entrar na tailnet |
| Secret | `DEPLOY_SSH_KEY` | Sim | Chave privada SSH do usuário de deploy no host de produção |

Não há mais variáveis de aplicação aqui: `DATABASE_URL`, `REDIS_URL`, chaves de provedor e afins vivem no `.env` do host, gerenciado pelo repositório de infraestrutura. O login no GHCR no host é transitório, feito com o `GITHUB_TOKEN` do próprio run e desfeito no fim — não é preciso PAT no servidor nem deixar o pacote público.

## Rollback

As imagens são taggeadas com o SHA do commit, então voltar é trocar o `TAG`:

```bash
ssh <host>
cd /opt/maritaca
sed -i 's|^TAG=.*|TAG=sha-<commit-anterior>|' .env
docker compose pull -q && docker compose up -d
```

O `prune` do deploy preserva imagens das últimas 24h, então o release anterior normalmente ainda está em disco; se não estiver, o pull traz do GHCR.

Rollback que envolva **reverter migration** não é coberto por isso — o `migrate` só avança.

## Verificar depois do deploy

```bash
ssh <host>
cd /opt/maritaca
docker compose ps
grep '^TAG=' .env
docker compose exec -T api node -e "fetch('http://127.0.0.1:7377/health').then(r=>r.text()).then(console.log)"
docker compose logs --tail 50 worker
```

Para conferir a versão em execução, `/version` responde com `APP_VERSION` e `COMMIT_SHA`, injetados no build a partir da tag.

## Variáveis que somem sem dar erro

A maioria das variáveis, quando falta, derruba alguma coisa e alguém percebe. Estas não: o worker sobe, o health check passa e o comportamento muda calado. Ao recriar o `.env` ou o host, confira uma a uma.

| Variável | O que acontece sem ela |
|---|---|
| `AWS_SMS_POOL_ID` | O SMS volta a sair pelo SNS. Se a conta AWS tiver um agente RCS, o SMS de um produto pode chegar com a marca de outro ([entenda](./aws-rcs.md#keep-rcs-apart-from-your-sms)) |
| `AWS_SMS_CONFIGURATION_SET` | O SMS sai, mas não fica registro de entrega ([detalhes](./aws-sns-sms.md#24-delivery-log-and-alarm)) |
| `SENSITIVE_RETENTION_DAYS` | As mensagens sensíveis deixam de ser apagadas |

```bash
docker compose exec -T worker printenv AWS_SMS_POOL_ID AWS_SMS_CONFIGURATION_SET SENSITIVE_RETENTION_DAYS
```

Devem aparecer as três linhas, se a instância usa as três. Duas regras evitam a surpresa:

- **Mudou no `.env` do host, mude no gerenciador de segredos no mesmo dia.** Senão a variável some na próxima vez que o arquivo for gerado.
- **Para aplicar, use `docker compose up -d worker`.** O `docker compose restart` mantém as variáveis antigas.

## Histórico: o deploy que ia para a máquina errada

Até 2026-08-09 este workflow gerava o `.env` inteiro a partir do GitHub Environment e fazia SCP de um `docker-compose.prod.yml` deste repo para `vars.SSH_HOST` — que continuou apontando para a **máquina antiga** depois que a maritaca migrou para o host atual, em julho de 2026. Todo deploy a partir daí atualizou a máquina antiga, sem ninguém notar: o workflow terminava verde.

Duas lições ficaram no formato atual. A primeira é que este repo não escreve mais o `.env` do destino — o formato antigo fazia `rm -rf $DEPLOY_PATH/.env` antes do SCP, o que no host atual destruiria as chaves de cifragem. A segunda é que o `docker-compose.prod.yml` deste repo foi removido: ele descrevia uma produção que não existia mais, e era justamente essa a fonte da confusão. O compose real está no repositório de infraestrutura.

## Arquivos relacionados

- [.github/workflows/deploy.yml](../.github/workflows/deploy.yml) — build, push e deploy
- [docker-compose.yml](../docker-compose.yml) — stack local de desenvolvimento
- [.env.example](../.env.example) — referência das variáveis do app
- Repositório de infraestrutura — compose e `.env.example` do que roda em produção
