import type {
  Provider,
  Envelope,
  PreparedMessage,
  ProviderResponse,
  MaritacaEvent,
  Logger,
  SendOptions,
  TeamsMessageBody,
  TeamsPostResult,
} from '@maritaca/core'
import {
  createSyncLogger,
  recordMessageSent,
  recordProcessingDuration,
  recordProviderError,
  recordRateLimit,
  buildTeamsMessage,
  checkTeamsWebhookUrl,
  getTeamsAllowedHosts,
  isFatalProviderError,
  postTeamsWebhook,
  teamsMessageSize,
  TEAMS_MAX_PAYLOAD_BYTES,
} from '@maritaca/core'
import { createId } from '@paralleldrive/cuid2'
import { trace, SpanStatusCode } from '@opentelemetry/api'

/**
 * Teams provider options
 */
export interface TeamsProviderOptions {
  logger?: Logger
  /** Hosts permitidos para as URLs (padrão: `TEAMS_WEBHOOK_ALLOWED_HOSTS` ou o padrão do core) */
  allowedHosts?: string[]
  /** Implementação de `fetch` (para testes) */
  fetch?: typeof fetch
  /** Maior `Retry-After` que o provedor espera antes de tentar de novo, em ms (padrão: 10 s) */
  maxRetryAfterMs?: number
  /** Espera (para testes) */
  sleep?: (ms: number) => Promise<void>
}

const PROVIDER_NAME = 'teams-workflows'
const DEFAULT_MAX_RETRY_AFTER_MS = 10_000

const tracer = trace.getTracer('maritaca-teams-provider')

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Resultado do envio para um webhook */
interface WebhookOutcome {
  webhook: string
  host?: string
  ok: boolean
  status?: number
  code?: string
  error?: string
}

/**
 * Microsoft Teams provider (webhooks do Workflows)
 *
 * Publica um Adaptive Card em canais e chats do Teams pelos webhooks do app
 * Workflows (Power Automate). As URLs ficam cadastradas por projeto, cifradas,
 * em `integrations` (`channel: 'teams'`, `provider: 'workflows'`), e o worker as
 * entrega em `send(prepared, { credentials })` como um mapa `nome → url`. O
 * envelope só traz o nome (`recipient.teams.webhook`).
 *
 * Limitações do Workflows:
 * - a chamada é assíncrona e não devolve id da mensagem: sucesso quer dizer
 *   "aceito pelo Workflows", não "entregue";
 * - corpo de até 28 KB;
 * - cerca de 4 chamadas por segundo por URL.
 *
 * Erros: não há laço de repetição próprio. O erro volta com
 * `details.statusCode`, e o worker decide com `isFatalProviderError` (4xx são
 * definitivos, 5xx e falhas de rede o BullMQ repete). A exceção é um 429 com
 * `Retry-After` curto: o provedor espera e tenta uma vez de novo, porque o
 * BullMQ não respeita esse cabeçalho.
 *
 * A URL nunca vai para log nem trace: só o nome do webhook e o host.
 */
export class TeamsProvider implements Provider {
  channel = 'teams' as const
  name = PROVIDER_NAME
  private logger: Logger
  private allowedHosts: string[]
  private fetchImpl?: typeof fetch
  private maxRetryAfterMs: number
  private sleep: (ms: number) => Promise<void>

  constructor(options?: TeamsProviderOptions) {
    this.logger = options?.logger ?? createSyncLogger({ serviceName: 'maritaca-teams-provider' })
    this.allowedHosts = options?.allowedHosts ?? getTeamsAllowedHosts()
    this.fetchImpl = options?.fetch
    this.maxRetryAfterMs = options?.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS
    this.sleep = options?.sleep ?? defaultSleep
  }

  private webhookNames(envelope: Envelope): string[] {
    const recipients = Array.isArray(envelope.recipient) ? envelope.recipient : [envelope.recipient]
    const names = recipients
      .map((r) => r.teams?.webhook)
      .filter((name): name is string => typeof name === 'string' && name.length > 0)
    return [...new Set(names)]
  }

  /**
   * Validate that the envelope can be sent via Teams
   */
  validate(envelope: Envelope): void {
    if (this.webhookNames(envelope).length === 0) {
      throw new Error('At least one recipient must have a Teams webhook name')
    }
  }

  /**
   * Prepare envelope for the Workflows webhook
   */
  prepare(envelope: Envelope): PreparedMessage {
    const webhooks = this.webhookNames(envelope)
    if (webhooks.length === 0) {
      throw new Error('No Teams recipients found')
    }

    const body = buildTeamsMessage(envelope.payload, envelope.overrides?.teams)

    return {
      channel: 'teams',
      data: { webhooks, body },
    }
  }

  /**
   * Send the card to every webhook named in the envelope
   */
  async send(prepared: PreparedMessage, options?: SendOptions): Promise<ProviderResponse> {
    const startTime = Date.now()
    const { webhooks, body } = prepared.data as { webhooks: string[]; body: TeamsMessageBody }
    const messageId = options?.messageId
    const credentials = options?.credentials ?? null

    return tracer.startActiveSpan('teams.send', async (span) => {
      span.setAttribute('messaging.system', 'teams')
      span.setAttribute('messaging.operation', 'send')
      span.setAttribute('messaging.destination.kind', 'channel')
      span.setAttribute('recipient_count', webhooks.length)
      span.setAttribute('channel', 'teams')
      if (messageId) span.setAttribute('message.id', messageId)

      try {
        const size = teamsMessageSize(body)
        const outcomes: WebhookOutcome[] =
          size > TEAMS_MAX_PAYLOAD_BYTES
            ? webhooks.map((webhook) => ({
                webhook,
                ok: false,
                code: 'TEAMS_PAYLOAD_TOO_LARGE',
                error: `Teams message is ${size} bytes; the Workflows limit is ${TEAMS_MAX_PAYLOAD_BYTES} bytes`,
              }))
            : await Promise.all(
                webhooks.map((webhook) => this.sendToWebhook(webhook, body, credentials, messageId)),
              )

        const successful = outcomes.filter((o) => o.ok)
        const failed = outcomes.filter((o) => !o.ok)
        span.setAttribute('successful', successful.length)
        span.setAttribute('failed', failed.length)

        const webhookResults = outcomes.map(({ webhook, host, ok, status, code }) => ({
          webhook,
          host,
          ok,
          status,
          code,
        }))

        if (successful.length === 0) {
          const error = this.pickError(failed)
          span.setStatus({ code: SpanStatusCode.ERROR, message: error.code })
          span.setAttribute('error.code', error.code)

          recordMessageSent('teams', 'error')
          recordProviderError(PROVIDER_NAME, error.code)
          recordProcessingDuration('teams', PROVIDER_NAME, Date.now() - startTime)

          return {
            success: false,
            error: {
              code: error.code,
              message: error.message,
              details: {
                statusCode: error.statusCode,
                webhook: error.webhook,
                webhooks: webhookResults,
              },
            },
          }
        }

        span.setStatus({ code: SpanStatusCode.OK })
        recordMessageSent('teams', 'success')
        recordProcessingDuration('teams', PROVIDER_NAME, Date.now() - startTime)

        return {
          success: true,
          data: {
            sent: successful.length,
            failed: failed.length,
            webhooks: webhookResults,
          },
        }
      } catch (error: any) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: 'TEAMS_EXCEPTION' })
        span.recordException(error)

        recordMessageSent('teams', 'error')
        recordProviderError(PROVIDER_NAME, 'TEAMS_EXCEPTION')
        recordProcessingDuration('teams', PROVIDER_NAME, Date.now() - startTime)

        return {
          success: false,
          error: { code: 'TEAMS_EXCEPTION', message: error?.message ?? 'Failed to send Teams message' },
        }
      } finally {
        span.end()
      }
    })
  }

  /**
   * Envia para um webhook, com uma nova tentativa num 429 com `Retry-After` curto
   */
  private async sendToWebhook(
    webhook: string,
    body: TeamsMessageBody,
    credentials: Record<string, string> | null,
    messageId: string | undefined,
  ): Promise<WebhookOutcome> {
    const url = credentials?.[webhook]
    if (!url) {
      this.logger.warn({ provider: PROVIDER_NAME, messageId, webhook }, '📨 [TEAMS] Webhook not registered')
      return {
        webhook,
        ok: false,
        code: 'TEAMS_WEBHOOK_NOT_FOUND',
        error: `Teams webhook "${webhook}" is not registered for this project`,
      }
    }

    // Confere de novo: a lista de hosts pode ter mudado depois do cadastro
    const check = checkTeamsWebhookUrl(url, this.allowedHosts)
    if (!check.ok) {
      this.logger.warn(
        { provider: PROVIDER_NAME, messageId, webhook, host: check.host, reason: check.reason },
        '📨 [TEAMS] Webhook URL not allowed',
      )
      return { webhook, host: check.host, ok: false, code: 'TEAMS_WEBHOOK_NOT_ALLOWED', error: check.reason }
    }
    const host = check.host

    this.logger.info({ provider: PROVIDER_NAME, messageId, webhook, host }, '📨 [TEAMS] Sending message')
    let result = await this.post(url, body)

    if (result.status === 429) {
      recordRateLimit(PROVIDER_NAME)
      const wait = result.retryAfterMs
      if (wait !== undefined && wait <= this.maxRetryAfterMs) {
        this.logger.warn(
          { provider: PROVIDER_NAME, messageId, webhook, host, retryAfterMs: wait },
          '📨 [TEAMS] Rate limited, retrying once',
        )
        await this.sleep(wait)
        result = await this.post(url, body)
      }
    }

    if (result.ok) {
      this.logger.info(
        { provider: PROVIDER_NAME, messageId, webhook, host, status: result.status },
        '📨 [TEAMS] Message accepted by Workflows',
      )
      return { webhook, host, ok: true, status: result.status }
    }

    const code = this.errorCode(result)
    this.logger.warn(
      { provider: PROVIDER_NAME, messageId, webhook, host, status: result.status, code, error: result.error },
      '📨 [TEAMS] Webhook call failed',
    )
    return { webhook, host, ok: false, status: result.status, code, error: result.error }
  }

  private post(url: string, body: TeamsMessageBody): Promise<TeamsPostResult> {
    return postTeamsWebhook(url, body, { fetch: this.fetchImpl })
  }

  private errorCode(result: TeamsPostResult): string {
    if (result.status === undefined) return 'TEAMS_NETWORK_ERROR'
    if (result.status === 429) return 'TEAMS_RATE_LIMITED'
    return 'TEAMS_WEBHOOK_ERROR'
  }

  /**
   * Quando nenhum webhook aceitou, devolve um erro transitório se houver algum,
   * para o BullMQ tentar de novo; senão, o primeiro erro definitivo.
   */
  private pickError(failed: WebhookOutcome[]): {
    code: string
    message: string
    statusCode?: number
    webhook: string
  } {
    const asError = (o: WebhookOutcome) => ({
      code: o.code ?? 'TEAMS_WEBHOOK_ERROR',
      message: o.error ?? 'Failed to send Teams message',
      statusCode: o.status,
      webhook: o.webhook,
    })
    const errors = failed.map(asError)
    const transient = errors.find(
      (e) => !isFatalProviderError({ code: e.code, message: e.message, details: { statusCode: e.statusCode } }),
    )
    return transient ?? errors[0]
  }

  /**
   * Map provider response to Maritaca events
   */
  mapEvents(response: ProviderResponse, messageId: string): MaritacaEvent[] {
    return [
      {
        id: createId(),
        type: response.success ? 'attempt.succeeded' : 'attempt.failed',
        messageId,
        channel: 'teams',
        provider: PROVIDER_NAME,
        timestamp: new Date(),
        payload: response.success ? response.data : { error: response.error },
      },
    ]
  }
}
