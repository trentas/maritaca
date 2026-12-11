import { describe, it, expect, vi, beforeEach } from 'vitest'
import { TeamsAPI } from '../../api/teams.js'
import { createClient } from '../../client.js'
import { MaritacaAPIError, MaritacaError, MaritacaNetworkError } from '../../errors.js'

global.fetch = vi.fn()

function ok(body: unknown): Response {
  return { ok: true, json: async () => body } as Response
}

describe('Teams API', () => {
  let api: TeamsAPI

  beforeEach(() => {
    api = new TeamsAPI('http://localhost:7377', 'test-key')
    vi.clearAllMocks()
  })

  it('is exposed on the client', () => {
    const client = createClient({ apiKey: 'k', baseUrl: 'http://localhost:7377/' })
    expect(client.teams.webhooks).toBeDefined()
  })

  it('sets a webhook with PUT', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      ok({ name: 'alerts', host: 'h', createdAt: 'c', updatedAt: 'u', created: true }),
    )
    const result = await api.webhooks.set('alerts', 'https://h/hook')
    expect(result.created).toBe(true)
    expect(fetch).toHaveBeenCalledWith(
      'http://localhost:7377/v1/integrations/teams/webhooks/alerts',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ url: 'https://h/hook' }),
        headers: expect.objectContaining({ Authorization: 'Bearer test-key' }),
      }),
    )
  })

  it('lists webhooks with GET', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok({ webhooks: [] }))
    expect(await api.webhooks.list()).toEqual({ webhooks: [] })
    expect(fetch).toHaveBeenCalledWith(
      'http://localhost:7377/v1/integrations/teams/webhooks',
      expect.objectContaining({ method: 'GET' }),
    )
  })

  it('removes a webhook with DELETE, encoding the name', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok({ name: 'a b', status: 'deleted' }))
    await api.webhooks.remove('a b')
    expect(fetch).toHaveBeenCalledWith(
      'http://localhost:7377/v1/integrations/teams/webhooks/a%20b',
      expect.objectContaining({ method: 'DELETE' }),
    )
  })

  it('tests a webhook with POST', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok({ name: 'alerts', host: 'h', ok: false, status: 403 }))
    const result = await api.webhooks.test('alerts')
    expect(result).toMatchObject({ ok: false, status: 403 })
    expect(fetch).toHaveBeenCalledWith(
      'http://localhost:7377/v1/integrations/teams/webhooks/alerts/test',
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('throws MaritacaAPIError with the status on errors', async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ error: 'Not Found', message: 'Teams webhook not found: ghost' }),
    } as Response)
    await expect(api.webhooks.remove('ghost')).rejects.toBeInstanceOf(MaritacaAPIError)
    await expect(api.webhooks.remove('ghost')).rejects.toMatchObject({ statusCode: 404 })
  })

  it('falls back to a default message when the error body is not JSON', async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 502,
      json: async () => {
        throw new SyntaxError('Unexpected token')
      },
    } as unknown as Response)
    await expect(api.webhooks.test('alerts')).rejects.toMatchObject({
      statusCode: 502,
      message: 'Failed to test Teams webhook',
    })
  })

  it('wraps unexpected errors in MaritacaError', async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error('boom'))
    await expect(api.webhooks.list()).rejects.toBeInstanceOf(MaritacaError)
  })

  it('throws MaritacaNetworkError when the API is unreachable', async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError('fetch failed'))
    await expect(api.webhooks.list()).rejects.toBeInstanceOf(MaritacaNetworkError)
  })
})
