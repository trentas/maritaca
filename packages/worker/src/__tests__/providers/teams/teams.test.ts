import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Envelope, Logger } from '@maritaca/core'
import { isFatalProviderError, TEAMS_MAX_PAYLOAD_BYTES } from '@maritaca/core'
import { TeamsProvider } from '../../../providers/teams/teams.js'
import { createTeamsProvider } from '../../../providers/teams/index.js'

const HOSTS = ['environment.api.powerplatform.com']
const ALERTS_URL = 'https://env1.environment.api.powerplatform.com/workflows/a/invoke?sig=SECRET_A'
const OPS_URL = 'https://env1.environment.api.powerplatform.com/workflows/b/invoke?sig=SECRET_B'
const CREDENTIALS = { alerts: ALERTS_URL, ops: OPS_URL }

function envelope(overrides: Partial<Envelope> = {}): Envelope {
  return {
    idempotencyKey: 'k1',
    sender: { name: 'Alerts' },
    recipient: { teams: { webhook: 'alerts' } },
    channels: ['teams'],
    payload: { title: 'Pedido 123 pago', text: 'R$ 150,00 via Pix' },
    ...overrides,
  }
}

function response(status: number, body = '', headers: Record<string, string> = {}): Response {
  return new Response(body || null, { status, headers })
}

function memoryLogger() {
  const lines: unknown[] = []
  const log = (obj: unknown, msg?: string) => lines.push({ obj, msg })
  const logger = { info: log, warn: log, error: log, debug: log } as unknown as Logger
  return { logger, lines }
}

describe('TeamsProvider', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  let sleep: ReturnType<typeof vi.fn>
  let logs: ReturnType<typeof memoryLogger>
  let provider: TeamsProvider

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(response(202))
    sleep = vi.fn().mockResolvedValue(undefined)
    logs = memoryLogger()
    provider = new TeamsProvider({
      logger: logs.logger,
      allowedHosts: HOSTS,
      fetch: fetchMock as unknown as typeof fetch,
      sleep,
    })
  })

  describe('validate / prepare', () => {
    it('requires a recipient with a webhook name', () => {
      expect(() => provider.validate(envelope())).not.toThrow()
      expect(() => provider.validate(envelope({ recipient: { email: 'a@b.test' } }))).toThrow(
        'Teams webhook name',
      )
      expect(() => provider.prepare(envelope({ recipient: { email: 'a@b.test' } }))).toThrow(
        'No Teams recipients',
      )
    })

    it('dedupes webhook names across recipients and builds the card', () => {
      const prepared = provider.prepare(
        envelope({
          recipient: [{ teams: { webhook: 'alerts' } }, { teams: { webhook: 'ops' } }, { teams: { webhook: 'alerts' } }],
        }),
      )
      expect(prepared.channel).toBe('teams')
      expect(prepared.data.webhooks).toEqual(['alerts', 'ops'])
      expect(prepared.data.body.attachments[0].content.body).toEqual([
        { type: 'TextBlock', text: 'Pedido 123 pago', weight: 'Bolder', size: 'Medium', wrap: true },
        { type: 'TextBlock', text: 'R$ 150,00 via Pix', wrap: true },
      ])
    })

    it('passes a custom card through unchanged', () => {
      const card = { type: 'AdaptiveCard', version: '1.4', body: [] }
      const prepared = provider.prepare(envelope({ overrides: { teams: { card } } }))
      expect(prepared.data.body.attachments[0].content).toBe(card)
    })
  })

  describe('send', () => {
    it('posts to the registered URL and reports acceptance', async () => {
      const prepared = provider.prepare(envelope())
      const result = await provider.send(prepared, { messageId: 'm1', credentials: CREDENTIALS })

      expect(result.success).toBe(true)
      expect(result.data).toEqual({
        sent: 1,
        failed: 0,
        webhooks: [
          { webhook: 'alerts', host: 'env1.environment.api.powerplatform.com', ok: true, status: 202, code: undefined },
        ],
      })
      expect(result.externalId).toBeUndefined()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0][0]).toBe(ALERTS_URL)
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual(prepared.data.body)
    })

    it('sends to every webhook and succeeds if any accepted', async () => {
      fetchMock.mockImplementation(async (url: string) => (url === OPS_URL ? response(500) : response(202)))
      const prepared = provider.prepare(
        envelope({ recipient: [{ teams: { webhook: 'alerts' } }, { teams: { webhook: 'ops' } }] }),
      )
      const result = await provider.send(prepared, { credentials: CREDENTIALS })
      expect(result.success).toBe(true)
      expect(result.data).toMatchObject({ sent: 1, failed: 1 })
    })

    it('fails fatally when the webhook name is not registered', async () => {
      const result = await provider.send(provider.prepare(envelope()), { credentials: { ops: OPS_URL } })
      expect(result.success).toBe(false)
      expect(result.error?.code).toBe('TEAMS_WEBHOOK_NOT_FOUND')
      expect(isFatalProviderError(result.error)).toBe(true)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('fails fatally without project credentials', async () => {
      const result = await provider.send(provider.prepare(envelope()), { credentials: null })
      expect(result.error?.code).toBe('TEAMS_WEBHOOK_NOT_FOUND')
    })

    it('rechecks the stored URL against the allowed hosts', async () => {
      const result = await provider.send(provider.prepare(envelope()), {
        credentials: { alerts: 'https://evil.example.com/hook?sig=X' },
      })
      expect(result.error?.code).toBe('TEAMS_WEBHOOK_NOT_ALLOWED')
      expect(isFatalProviderError(result.error)).toBe(true)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('rejects a body above 28 KB before calling Workflows', async () => {
      const prepared = provider.prepare(envelope({ payload: { text: 'x'.repeat(TEAMS_MAX_PAYLOAD_BYTES) } }))
      const result = await provider.send(prepared, { credentials: CREDENTIALS })
      expect(result.error?.code).toBe('TEAMS_PAYLOAD_TOO_LARGE')
      expect(isFatalProviderError(result.error)).toBe(true)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it.each([400, 401, 403, 404])('treats HTTP %i as fatal', async (status) => {
      fetchMock.mockResolvedValue(response(status, '{"error":{"code":"X","message":"nope"}}'))
      const result = await provider.send(provider.prepare(envelope()), { credentials: CREDENTIALS })
      expect(result.success).toBe(false)
      expect(result.error).toMatchObject({ code: 'TEAMS_WEBHOOK_ERROR', message: 'X: nope' })
      expect(result.error?.details?.statusCode).toBe(status)
      expect(isFatalProviderError(result.error)).toBe(true)
    })

    it('treats 5xx and network errors as transient', async () => {
      fetchMock.mockResolvedValue(response(502))
      const server = await provider.send(provider.prepare(envelope()), { credentials: CREDENTIALS })
      expect(isFatalProviderError(server.error)).toBe(false)

      fetchMock.mockRejectedValue(new TypeError('fetch failed'))
      const network = await provider.send(provider.prepare(envelope()), { credentials: CREDENTIALS })
      expect(network.error?.code).toBe('TEAMS_NETWORK_ERROR')
      expect(isFatalProviderError(network.error)).toBe(false)
    })

    it('reports a transient error when failures are mixed, so the job is retried', async () => {
      fetchMock.mockResolvedValue(response(503))
      const prepared = provider.prepare(
        envelope({ recipient: [{ teams: { webhook: 'missing' } }, { teams: { webhook: 'alerts' } }] }),
      )
      const result = await provider.send(prepared, { credentials: CREDENTIALS })
      expect(result.error?.details?.statusCode).toBe(503)
      expect(isFatalProviderError(result.error)).toBe(false)
    })

    it('retries once after a short Retry-After on 429', async () => {
      fetchMock
        .mockResolvedValueOnce(response(429, '', { 'Retry-After': '2' }))
        .mockResolvedValueOnce(response(202))
      const result = await provider.send(provider.prepare(envelope()), { credentials: CREDENTIALS })
      expect(result.success).toBe(true)
      expect(sleep).toHaveBeenCalledWith(2000)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('does not wait for a long Retry-After, and leaves the retry to the queue', async () => {
      fetchMock.mockResolvedValue(response(429, '', { 'Retry-After': '120' }))
      const result = await provider.send(provider.prepare(envelope()), { credentials: CREDENTIALS })
      expect(result.error?.code).toBe('TEAMS_RATE_LIMITED')
      expect(isFatalProviderError(result.error)).toBe(false)
      expect(sleep).not.toHaveBeenCalled()
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('does not wait on a 429 without Retry-After', async () => {
      fetchMock.mockResolvedValue(response(429))
      const result = await provider.send(provider.prepare(envelope()), { credentials: CREDENTIALS })
      expect(result.error?.code).toBe('TEAMS_RATE_LIMITED')
      expect(sleep).not.toHaveBeenCalled()
    })

    it('never logs or returns the webhook URL', async () => {
      fetchMock.mockResolvedValueOnce(response(202)).mockResolvedValueOnce(response(500, 'boom'))
      await provider.send(provider.prepare(envelope()), { credentials: CREDENTIALS })
      const failed = await provider.send(provider.prepare(envelope()), { credentials: CREDENTIALS })

      const everything = JSON.stringify({ logs: logs.lines, failed })
      expect(everything).not.toContain('SECRET_A')
      expect(everything).toContain('env1.environment.api.powerplatform.com')
    })

    it('turns an unexpected exception into a provider error', async () => {
      const result = await provider.send(
        { channel: 'teams', data: { webhooks: ['alerts'], body: undefined } },
        { credentials: CREDENTIALS },
      )
      expect(result).toMatchObject({ success: false, error: { code: 'TEAMS_EXCEPTION' } })
    })
  })

  describe('mapEvents', () => {
    it('maps success and failure', () => {
      const ok = provider.mapEvents({ success: true, data: { sent: 1 } }, 'm1')
      expect(ok[0]).toMatchObject({ type: 'attempt.succeeded', channel: 'teams', provider: 'teams-workflows' })

      const failed = provider.mapEvents({ success: false, error: { code: 'X', message: 'y' } }, 'm1')
      expect(failed[0]).toMatchObject({ type: 'attempt.failed', payload: { error: { code: 'X' } } })
    })
  })

  it('factory builds a provider with defaults', () => {
    const created = createTeamsProvider()
    expect(created.channel).toBe('teams')
    expect(created.name).toBe('teams-workflows')
  })
})
