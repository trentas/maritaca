import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { IntegrationService } from '@maritaca/core/integrations'
import {
  TEAMS_INTEGRATION_PROVIDER,
  TEAMS_WEBHOOK_NAME_PATTERN,
  buildTeamsTestMessage,
  checkTeamsWebhookUrl,
  getTeamsAllowedHosts,
  postTeamsWebhook,
} from '@maritaca/core'

/** Dados de um webhook guardados em `metadata.webhooks` (sem a URL, que fica cifrada) */
interface WebhookInfo {
  host: string
  createdAt: string
  updatedAt: string
}

type WebhookInfoMap = Record<string, WebhookInfo>

export interface TeamsIntegrationRoutesOptions {
  /** Implementação de `fetch` para a rota de teste (para testes) */
  fetch?: typeof fetch
}

const MAX_URL_LENGTH = 4096

function webhookInfos(metadata: unknown): WebhookInfoMap {
  const webhooks = (metadata as { webhooks?: unknown } | null | undefined)?.webhooks
  return webhooks && typeof webhooks === 'object' ? { ...(webhooks as WebhookInfoMap) } : {}
}

/**
 * Microsoft Teams integration routes
 *
 * Cadastro dos webhooks do Workflows por projeto. A URL carrega a assinatura
 * que autoriza postar no canal: fica cifrada em `integrations.credentials`
 * (mapa `nome → url`) e nunca volta nas respostas nem vai para o log. O envelope
 * referencia o webhook pelo nome (`recipient.teams.webhook`).
 */
export const teamsIntegrationRoutes: FastifyPluginAsync<TeamsIntegrationRoutesOptions> = async (
  fastify,
  opts,
) => {
  const encryptionKey = process.env.INTEGRATION_ENCRYPTION_KEY
  const allowedHosts = getTeamsAllowedHosts()

  /**
   * Resolve o projeto e o serviço de integrações. Responde (e devolve null) se
   * faltar a chave de cifra (500) ou o projeto (401).
   */
  function serviceFor(
    request: FastifyRequest,
    reply: FastifyReply,
  ): { service: IntegrationService; projectId: string } | null {
    if (!encryptionKey) {
      reply.code(500).send({
        error: 'Configuration Error',
        message: 'INTEGRATION_ENCRYPTION_KEY not configured; the teams channel needs it to store webhook URLs',
      })
      return null
    }
    const projectId = request.projectId
    if (!projectId) {
      reply.code(401).send({ error: 'Unauthorized', message: 'Project ID not found in request' })
      return null
    }
    return { service: new IntegrationService(request.server.db, encryptionKey), projectId }
  }

  function validName(name: string, reply: FastifyReply): boolean {
    if (!TEAMS_WEBHOOK_NAME_PATTERN.test(name)) {
      reply.code(400).send({
        error: 'Invalid Webhook Name',
        message: 'Webhook name must use only a-z, 0-9, "_" and "-" (up to 64 characters)',
      })
      return false
    }
    return true
  }

  /**
   * PUT /v1/integrations/teams/webhooks/:name
   * Cria ou troca a URL do webhook com esse nome. Body: { url }
   */
  fastify.put<{
    Params: { name: string }
    Body: { url?: unknown }
  }>('/v1/integrations/teams/webhooks/:name', async (request, reply) => {
    const { name } = request.params
    if (!validName(name, reply)) return reply

    const url = request.body?.url
    if (typeof url !== 'string' || url.length === 0 || url.length > MAX_URL_LENGTH) {
      return reply.code(400).send({ error: 'Bad Request', message: 'url is required' })
    }

    const check = checkTeamsWebhookUrl(url, allowedHosts)
    if (!check.ok) {
      return reply.code(400).send({ error: 'Invalid Webhook URL', message: check.reason })
    }

    const ctx = serviceFor(request, reply)
    if (!ctx) return reply

    let info: WebhookInfo | undefined
    let created = false
    await ctx.service.updateCredentials(
      ctx.projectId,
      'teams',
      TEAMS_INTEGRATION_PROVIDER,
      ({ credentials, metadata }) => {
        const infos = webhookInfos(metadata)
        const now = new Date().toISOString()
        created = !(name in credentials)
        info = { host: check.host, createdAt: created ? now : (infos[name]?.createdAt ?? now), updatedAt: now }
        infos[name] = info
        return {
          credentials: { ...credentials, [name]: url },
          metadata: { ...metadata, webhooks: infos },
        }
      },
    )

    request.log.info(
      { projectId: ctx.projectId, webhook: name, host: check.host, action: created ? 'created' : 'updated' },
      'Teams webhook saved',
    )
    return reply.code(created ? 201 : 200).send({ name, ...info, created })
  })

  /**
   * GET /v1/integrations/teams/webhooks
   * Lista os webhooks do projeto: nome, host e datas. Nunca devolve a URL.
   */
  fastify.get('/v1/integrations/teams/webhooks', async (request, reply) => {
    const ctx = serviceFor(request, reply)
    if (!ctx) return reply

    const integration = await ctx.service.getActive(ctx.projectId, 'teams')
    const infos = integration ? webhookInfos(integration.metadata) : {}
    const webhooks = Object.entries(infos)
      .map(([name, info]) => ({ name, host: info.host, createdAt: info.createdAt, updatedAt: info.updatedAt }))
      .sort((a, b) => a.name.localeCompare(b.name))

    return reply.send({ webhooks })
  })

  /**
   * DELETE /v1/integrations/teams/webhooks/:name
   * Remove só esse webhook. Sem nenhum webhook, a integração é revogada.
   */
  fastify.delete<{
    Params: { name: string }
  }>('/v1/integrations/teams/webhooks/:name', async (request, reply) => {
    const { name } = request.params
    if (!validName(name, reply)) return reply

    const ctx = serviceFor(request, reply)
    if (!ctx) return reply

    let found = false
    await ctx.service.updateCredentials(
      ctx.projectId,
      'teams',
      TEAMS_INTEGRATION_PROVIDER,
      ({ credentials, metadata }) => {
        found = name in credentials
        if (!found) return { credentials, metadata }
        const { [name]: _removed, ...rest } = credentials
        const infos = webhookInfos(metadata)
        delete infos[name]
        return { credentials: rest, metadata: { ...metadata, webhooks: infos } }
      },
    )

    if (!found) {
      return reply.code(404).send({ error: 'Not Found', message: `Teams webhook not found: ${name}` })
    }

    request.log.info({ projectId: ctx.projectId, webhook: name, action: 'deleted' }, 'Teams webhook deleted')
    return reply.send({ name, status: 'deleted' })
  })

  /**
   * POST /v1/integrations/teams/webhooks/:name/test
   * Publica na hora um card de teste e devolve o resultado do Workflows. Como o
   * Workflows não confirma a entrega, é como quem integra confere o webhook.
   */
  fastify.post<{
    Params: { name: string }
  }>('/v1/integrations/teams/webhooks/:name/test', async (request, reply) => {
    const { name } = request.params
    if (!validName(name, reply)) return reply

    const ctx = serviceFor(request, reply)
    if (!ctx) return reply

    const credentials = await ctx.service.getCredentials(ctx.projectId, 'teams')
    const url = credentials?.[name]
    if (!url) {
      return reply.code(404).send({ error: 'Not Found', message: `Teams webhook not found: ${name}` })
    }

    // A lista de hosts pode ter mudado depois do cadastro
    const check = checkTeamsWebhookUrl(url, allowedHosts)
    if (!check.ok) {
      return reply.code(400).send({ error: 'Invalid Webhook URL', message: check.reason })
    }

    const result = await postTeamsWebhook(url, buildTeamsTestMessage(name), { fetch: opts.fetch })

    request.log.info(
      { projectId: ctx.projectId, webhook: name, host: check.host, ok: result.ok, status: result.status },
      'Teams webhook tested',
    )
    return reply.send({
      name,
      host: check.host,
      ok: result.ok,
      status: result.status,
      error: result.error,
    })
  })
}
