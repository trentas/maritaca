/**
 * Microsoft Teams via webhooks do Workflows (Power Automate).
 *
 * Código compartilhado entre a API (cadastro e teste dos webhooks) e o worker
 * (provedor do canal `teams`): validação da URL, montagem do card e a chamada
 * HTTP. A URL do webhook carrega a assinatura que autoriza postar no canal, então
 * nada aqui a registra em log: quem chama usa só o host (`checkTeamsWebhookUrl`).
 *
 * @see https://learn.microsoft.com/en-us/microsoftteams/platform/webhooks-and-connectors/how-to/add-incoming-webhook
 */
import type { ChannelOverrides, Payload } from '../types/envelope.js'

/** `provider` da linha em `integrations` que guarda os webhooks do projeto */
export const TEAMS_INTEGRATION_PROVIDER = 'workflows'

/** Limite de tamanho do corpo aceito pelos webhooks do Workflows (28 KB) */
export const TEAMS_MAX_PAYLOAD_BYTES = 28 * 1024

/** Nome de webhook: letras minúsculas, dígitos, `_` e `-`, até 64 caracteres */
export const TEAMS_WEBHOOK_NAME_PATTERN = /^[a-z0-9_-]{1,64}$/

/** Versão do Adaptive Card gerado a partir do payload */
export const DEFAULT_ADAPTIVE_CARD_VERSION = '1.4'

/** Tempo máximo de uma chamada ao webhook */
export const TEAMS_REQUEST_TIMEOUT_MS = 10_000

/**
 * Hosts aceitos por padrão. Os gatilhos de webhook do Workflows/Power Automate
 * ficam em `<ambiente>.environment.api.powerplatform.com`; as URLs antigas em
 * `*.logic.azure.com` pararam de funcionar em 2025-11-30.
 * Configurável por `TEAMS_WEBHOOK_ALLOWED_HOSTS` (lista separada por vírgula).
 */
export const DEFAULT_TEAMS_WEBHOOK_ALLOWED_HOSTS: readonly string[] = [
  'environment.api.powerplatform.com',
]

const ADAPTIVE_CARD_CONTENT_TYPE = 'application/vnd.microsoft.card.adaptive'
const ADAPTIVE_CARD_SCHEMA = 'http://adaptivecards.io/schemas/adaptive-card.json'
const MAX_ERROR_TEXT_LENGTH = 300

/**
 * Lê a lista de hosts permitidos. Cada item vale para o próprio host e para os
 * subdomínios dele. Vazio ou ausente usa o padrão.
 */
export function parseTeamsAllowedHosts(value: string | undefined): string[] {
  const hosts = (value ?? '')
    .split(',')
    .map((host) => host.trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, ''))
    .filter(Boolean)
  return hosts.length > 0 ? hosts : [...DEFAULT_TEAMS_WEBHOOK_ALLOWED_HOSTS]
}

/** Hosts permitidos segundo o ambiente (`TEAMS_WEBHOOK_ALLOWED_HOSTS`) */
export function getTeamsAllowedHosts(env: Record<string, string | undefined> = process.env): string[] {
  return parseTeamsAllowedHosts(env.TEAMS_WEBHOOK_ALLOWED_HOSTS)
}

export type TeamsWebhookUrlCheck =
  | { ok: true; host: string }
  | { ok: false; reason: string; host?: string }

/**
 * Confere se a URL pode ser usada como webhook: `https`, porta padrão, sem
 * usuário e senha, e host na lista de permitidos. Barra o uso do maritaca como
 * proxy para endereços arbitrários (SSRF).
 */
export function checkTeamsWebhookUrl(
  rawUrl: string,
  allowedHosts: readonly string[],
): TeamsWebhookUrlCheck {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return { ok: false, reason: 'Webhook URL is not a valid URL' }
  }

  const host = url.hostname.toLowerCase()

  if (url.protocol !== 'https:') {
    return { ok: false, reason: 'Webhook URL must use https', host }
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'Webhook URL must not contain credentials', host }
  }
  if (url.port && url.port !== '443') {
    return { ok: false, reason: 'Webhook URL must use the default https port', host }
  }

  const allowed = allowedHosts.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))
  if (!allowed) {
    return { ok: false, reason: `Webhook host is not allowed: ${host}`, host }
  }

  return { ok: true, host }
}

/** Corpo aceito pelo webhook do Workflows: uma mensagem com um Adaptive Card */
export interface TeamsMessageBody {
  type: 'message'
  attachments: Array<{
    contentType: typeof ADAPTIVE_CARD_CONTENT_TYPE
    contentUrl: null
    content: Record<string, unknown>
  }>
}

/**
 * Monta um Adaptive Card simples: o título em destaque, se houver, e o texto.
 * O Teams aceita Markdown básico no texto; HTML aparece como texto puro.
 */
export function buildAdaptiveCard(
  payload: Pick<Payload, 'title' | 'text'>,
  version: string = DEFAULT_ADAPTIVE_CARD_VERSION,
): Record<string, unknown> {
  const body: Array<Record<string, unknown>> = []
  if (payload.title) {
    body.push({ type: 'TextBlock', text: payload.title, weight: 'Bolder', size: 'Medium', wrap: true })
  }
  body.push({ type: 'TextBlock', text: payload.text, wrap: true })

  return {
    $schema: ADAPTIVE_CARD_SCHEMA,
    type: 'AdaptiveCard',
    version,
    body,
  }
}

/**
 * Monta o corpo do webhook. Com `overrides.card`, o card vai como está;
 * senão, é gerado a partir do payload.
 */
export function buildTeamsMessage(
  payload: Pick<Payload, 'title' | 'text'>,
  overrides?: ChannelOverrides['teams'],
): TeamsMessageBody {
  const content = overrides?.card ?? buildAdaptiveCard(payload, overrides?.cardVersion)
  return {
    type: 'message',
    attachments: [{ contentType: ADAPTIVE_CARD_CONTENT_TYPE, contentUrl: null, content }],
  }
}

/** Tamanho do corpo serializado, em bytes */
export function teamsMessageSize(body: TeamsMessageBody): number {
  return Buffer.byteLength(JSON.stringify(body), 'utf8')
}

/** Card de teste, usado por `POST /v1/integrations/teams/webhooks/:name/test` */
export function buildTeamsTestMessage(webhookName: string): TeamsMessageBody {
  return buildTeamsMessage({
    title: 'Maritaca: teste de webhook',
    text: `Se você está vendo esta mensagem, o webhook "${webhookName}" está funcionando.`,
  })
}

export interface TeamsPostResult {
  /** `true` quando o Workflows aceitou a chamada (2xx) */
  ok: boolean
  /** Código HTTP; ausente em falha de rede ou tempo esgotado */
  status?: number
  /** Espera pedida pelo `Retry-After`, em milissegundos */
  retryAfterMs?: number
  /** Resumo do erro (nunca inclui a URL) */
  error?: string
}

export interface PostTeamsWebhookOptions {
  /** Implementação de `fetch` (para testes) */
  fetch?: typeof fetch
  /** Tempo máximo da chamada, em milissegundos */
  timeoutMs?: number
}

/**
 * Lê o `Retry-After` (segundos ou data HTTP) e devolve a espera em
 * milissegundos, ou `undefined` se ausente ou inválido.
 */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000
  }
  const date = Date.parse(trimmed)
  if (Number.isNaN(date)) return undefined
  return Math.max(0, date - now)
}

/** Extrai uma mensagem curta da resposta de erro do Workflows */
function summarizeErrorBody(text: string): string | undefined {
  if (!text) return undefined
  let summary = text
  try {
    const parsed = JSON.parse(text)
    const error = parsed?.error ?? parsed
    const parts = [error?.code, error?.message].filter((part) => typeof part === 'string' && part)
    if (parts.length > 0) summary = parts.join(': ')
  } catch {
    // corpo não é JSON: usa o texto
  }
  summary = summary.replace(/\s+/g, ' ').trim()
  return summary.length > MAX_ERROR_TEXT_LENGTH ? `${summary.slice(0, MAX_ERROR_TEXT_LENGTH)}…` : summary
}

/**
 * Publica a mensagem no webhook. Não segue redirecionamentos (o destino tem de
 * ser o host conferido) e não lança exceção: falhas voltam em `TeamsPostResult`.
 * O Workflows processa a chamada de forma assíncrona e não devolve id da
 * mensagem; `ok` quer dizer "aceito", não "entregue".
 */
export async function postTeamsWebhook(
  url: string,
  body: TeamsMessageBody,
  options: PostTeamsWebhookOptions = {},
): Promise<TeamsPostResult> {
  const doFetch = options.fetch ?? fetch
  let response: Response
  try {
    response = await doFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs ?? TEAMS_REQUEST_TIMEOUT_MS),
    })
  } catch (error: any) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError'
    return {
      ok: false,
      error: timedOut ? 'Request to Teams webhook timed out' : 'Network error calling Teams webhook',
    }
  }

  const text = await response.text().catch(() => '')

  if (response.ok) {
    return { ok: true, status: response.status }
  }

  return {
    ok: false,
    status: response.status,
    retryAfterMs: parseRetryAfter(response.headers.get('retry-after')),
    error: summarizeErrorBody(text) ?? `HTTP ${response.status}`,
  }
}
