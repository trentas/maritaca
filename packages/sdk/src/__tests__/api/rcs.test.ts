import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createClient } from '../../client.js'
import { MaritacaAPIError } from '../../errors.js'

global.fetch = vi.fn()

describe('RCS API', () => {
  const client = createClient({ apiKey: 'test-key', baseUrl: 'http://localhost:7377/' })

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('lists senders with GET', async () => {
    const body = { senders: [{ name: 'login', provider: 'aws', fallback: true }] }
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => body } as Response)
    expect(await client.rcs.senders.list()).toEqual(body)
    expect(fetch).toHaveBeenCalledWith(
      'http://localhost:7377/v1/integrations/rcs/senders',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ Authorization: 'Bearer test-key' }),
      }),
    )
  })

  it('throws MaritacaAPIError with the status on errors', async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ message: 'INTEGRATION_ENCRYPTION_KEY not configured' }),
    } as Response)
    await expect(client.rcs.senders.list()).rejects.toBeInstanceOf(MaritacaAPIError)
  })
})
