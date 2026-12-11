import { describe, it, expect, vi } from 'vitest'
import {
  DEFAULT_TEAMS_WEBHOOK_ALLOWED_HOSTS,
  TEAMS_MAX_PAYLOAD_BYTES,
  buildAdaptiveCard,
  buildTeamsMessage,
  buildTeamsTestMessage,
  checkTeamsWebhookUrl,
  getTeamsAllowedHosts,
  parseRetryAfter,
  parseTeamsAllowedHosts,
  postTeamsWebhook,
  teamsMessageSize,
} from '../../teams/workflows.js'

const HOSTS = ['environment.api.powerplatform.com']
const WEBHOOK_URL =
  'https://default1234.ab.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/abc/triggers/manual/paths/invoke?api-version=1&sig=SECRET'

function fakeResponse(status: number, body = '', headers: Record<string, string> = {}): Response {
  return new Response(body || null, { status, headers })
}

describe('parseTeamsAllowedHosts', () => {
  it('uses the default list when unset or blank', () => {
    expect(parseTeamsAllowedHosts(undefined)).toEqual([...DEFAULT_TEAMS_WEBHOOK_ALLOWED_HOSTS])
    expect(parseTeamsAllowedHosts('  , ')).toEqual([...DEFAULT_TEAMS_WEBHOOK_ALLOWED_HOSTS])
  })

  it('normalizes a comma-separated list', () => {
    expect(parseTeamsAllowedHosts(' .Example.com., hooks.test ')).toEqual(['example.com', 'hooks.test'])
  })

  it('reads TEAMS_WEBHOOK_ALLOWED_HOSTS from the given env', () => {
    expect(getTeamsAllowedHosts({ TEAMS_WEBHOOK_ALLOWED_HOSTS: 'a.test' })).toEqual(['a.test'])
  })
})

describe('checkTeamsWebhookUrl', () => {
  it('accepts an https URL on an allowed host suffix', () => {
    expect(checkTeamsWebhookUrl(WEBHOOK_URL, HOSTS)).toEqual({
      ok: true,
      host: 'default1234.ab.environment.api.powerplatform.com',
    })
  })

  it('accepts the allowed host itself', () => {
    expect(checkTeamsWebhookUrl('https://environment.api.powerplatform.com/x', HOSTS).ok).toBe(true)
  })

  it.each([
    ['not a url', 'not a valid URL'],
    ['http://x.environment.api.powerplatform.com/x', 'https'],
    ['https://user:pass@x.environment.api.powerplatform.com/x', 'credentials'],
    ['https://x.environment.api.powerplatform.com:8443/x', 'port'],
    ['https://evil.example.com/x', 'not allowed'],
    ['https://environment.api.powerplatform.com.evil.com/x', 'not allowed'],
    ['https://fakeenvironment.api.powerplatform.com/x', 'not allowed'],
  ])('rejects %s', (url, reason) => {
    const result = checkTeamsWebhookUrl(url, HOSTS)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain(reason)
  })
})

describe('buildTeamsMessage', () => {
  it('builds a card with only the text', () => {
    const body = buildTeamsMessage({ text: 'hello' })
    expect(body.type).toBe('message')
    expect(body.attachments).toHaveLength(1)
    expect(body.attachments[0].contentType).toBe('application/vnd.microsoft.card.adaptive')
    expect(body.attachments[0].contentUrl).toBeNull()
    expect(body.attachments[0].content).toMatchObject({
      type: 'AdaptiveCard',
      version: '1.4',
      body: [{ type: 'TextBlock', text: 'hello', wrap: true }],
    })
  })

  it('puts the title first, in bold', () => {
    const card = buildAdaptiveCard({ title: 'Title', text: 'Body' }, '1.2')
    expect(card.version).toBe('1.2')
    expect(card.body).toEqual([
      { type: 'TextBlock', text: 'Title', weight: 'Bolder', size: 'Medium', wrap: true },
      { type: 'TextBlock', text: 'Body', wrap: true },
    ])
  })

  it('honors cardVersion', () => {
    const body = buildTeamsMessage({ text: 'x' }, { cardVersion: '1.5' })
    expect(body.attachments[0].content.version).toBe('1.5')
  })

  it('sends a custom card unchanged', () => {
    const card = { type: 'AdaptiveCard', version: '1.4', body: [{ type: 'TextBlock', text: 'custom' }] }
    const body = buildTeamsMessage({ text: 'ignored' }, { card })
    expect(body.attachments[0].content).toBe(card)
  })

  it('builds a test card that names the webhook', () => {
    const body = buildTeamsTestMessage('alerts')
    const blocks = body.attachments[0].content.body as Array<{ text: string }>
    expect(blocks[1].text).toContain('"alerts"')
  })

  it('measures the serialized size in bytes', () => {
    const body = buildTeamsMessage({ text: 'ção' })
    expect(teamsMessageSize(body)).toBe(Buffer.byteLength(JSON.stringify(body), 'utf8'))
    expect(teamsMessageSize(buildTeamsMessage({ text: 'x'.repeat(TEAMS_MAX_PAYLOAD_BYTES) }))).toBeGreaterThan(
      TEAMS_MAX_PAYLOAD_BYTES,
    )
  })
})

describe('parseRetryAfter', () => {
  it('reads seconds', () => {
    expect(parseRetryAfter('3')).toBe(3000)
  })

  it('reads an HTTP date', () => {
    const now = Date.parse('2026-01-01T00:00:00Z')
    expect(parseRetryAfter('Thu, 01 Jan 2026 00:00:05 GMT', now)).toBe(5000)
    expect(parseRetryAfter('Wed, 31 Dec 2025 23:59:00 GMT', now)).toBe(0)
  })

  it('returns undefined when absent or invalid', () => {
    expect(parseRetryAfter(null)).toBeUndefined()
    expect(parseRetryAfter('soon')).toBeUndefined()
  })
})

describe('postTeamsWebhook', () => {
  const body = buildTeamsMessage({ text: 'hello' })

  it('posts JSON without following redirects and reports acceptance', async () => {
    const fetchMock = vi.fn().mockResolvedValue(fakeResponse(202))
    const result = await postTeamsWebhook(WEBHOOK_URL, body, { fetch: fetchMock })

    expect(result).toEqual({ ok: true, status: 202 })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(WEBHOOK_URL)
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' })
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' })
    expect(JSON.parse(init.body)).toEqual(body)
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it('summarizes a JSON error from Workflows', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      fakeResponse(400, JSON.stringify({ error: { code: 'TriggerInputSchemaMismatch', message: 'Bad input' } })),
    )
    const result = await postTeamsWebhook(WEBHOOK_URL, body, { fetch: fetchMock })
    expect(result).toEqual({
      ok: false,
      status: 400,
      retryAfterMs: undefined,
      error: 'TriggerInputSchemaMismatch: Bad input',
    })
  })

  it('truncates a long text error and falls back to the status', async () => {
    const long = await postTeamsWebhook(WEBHOOK_URL, body, {
      fetch: vi.fn().mockResolvedValue(fakeResponse(500, 'x'.repeat(1000))),
    })
    expect(long.error!.length).toBeLessThanOrEqual(301)

    const empty = await postTeamsWebhook(WEBHOOK_URL, body, {
      fetch: vi.fn().mockResolvedValue(fakeResponse(503)),
    })
    expect(empty.error).toBe('HTTP 503')
  })

  it('returns Retry-After on 429', async () => {
    const result = await postTeamsWebhook(WEBHOOK_URL, body, {
      fetch: vi.fn().mockResolvedValue(fakeResponse(429, '', { 'Retry-After': '2' })),
    })
    expect(result).toMatchObject({ ok: false, status: 429, retryAfterMs: 2000 })
  })

  it('reports network errors without a status and without the URL', async () => {
    const result = await postTeamsWebhook(WEBHOOK_URL, body, {
      fetch: vi.fn().mockRejectedValue(new TypeError(`fetch failed: ${WEBHOOK_URL}`)),
    })
    expect(result).toEqual({ ok: false, error: 'Network error calling Teams webhook' })
    expect(JSON.stringify(result)).not.toContain('SECRET')
  })

  it('reports timeouts', async () => {
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    const result = await postTeamsWebhook(WEBHOOK_URL, body, { fetch: vi.fn().mockRejectedValue(timeout) })
    expect(result).toEqual({ ok: false, error: 'Request to Teams webhook timed out' })
  })
})
