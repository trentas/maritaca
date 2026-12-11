import { describe, it, expect } from 'vitest'
import { safeValidateEnvelope } from '../../validation/envelope.js'
import { TEAMS_MAX_PAYLOAD_BYTES } from '../../teams/workflows.js'

function envelope(overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey: 'teams-1',
    sender: { name: 'Alerts' },
    recipient: { teams: { webhook: 'alerts' } },
    channels: ['teams'],
    payload: { title: 'Title', text: 'Body' },
    ...overrides,
  }
}

function messages(result: ReturnType<typeof safeValidateEnvelope>): string {
  return (result.error?.issues ?? []).map((issue) => issue.message).join(' | ')
}

describe('envelope validation: teams', () => {
  it('accepts the teams channel with a webhook name', () => {
    const result = safeValidateEnvelope(envelope())
    expect(result.success).toBe(true)
    expect(result.data?.recipient).toEqual({ teams: { webhook: 'alerts' } })
  })

  it.each(['Alerts', 'with space', '', 'a'.repeat(65), 'ação'])('rejects the webhook name %j', (webhook) => {
    const result = safeValidateEnvelope(envelope({ recipient: { teams: { webhook } } }))
    expect(result.success).toBe(false)
  })

  it.each(['webhookUrl', 'url'])('rejects a URL in the recipient (%s) with a clear message', (key) => {
    const result = safeValidateEnvelope(
      envelope({ recipient: { teams: { webhook: 'alerts', [key]: 'https://x.test/hook' } } }),
    )
    expect(result.success).toBe(false)
    expect(messages(result)).toContain('PUT /v1/integrations/teams/webhooks/:name')
  })

  it('accepts a custom Adaptive Card and a card version', () => {
    const card = { type: 'AdaptiveCard', version: '1.4', body: [] }
    const result = safeValidateEnvelope(envelope({ overrides: { teams: { card, cardVersion: '1.5' } } }))
    expect(result.success).toBe(true)
    expect(result.data?.overrides?.teams?.card).toEqual(card)
  })

  it('rejects a card that is not an Adaptive Card', () => {
    const result = safeValidateEnvelope(envelope({ overrides: { teams: { card: { type: 'MessageCard' } } } }))
    expect(result.success).toBe(false)
    expect(messages(result)).toContain('Adaptive Card')
  })

  it('rejects a card above the Workflows size limit', () => {
    const card = { type: 'AdaptiveCard', body: [{ type: 'TextBlock', text: 'x'.repeat(TEAMS_MAX_PAYLOAD_BYTES) }] }
    const result = safeValidateEnvelope(envelope({ overrides: { teams: { card } } }))
    expect(result.success).toBe(false)
    expect(messages(result)).toContain('at most')
  })

  it('rejects an invalid card version', () => {
    const result = safeValidateEnvelope(envelope({ overrides: { teams: { cardVersion: '2' } } }))
    expect(result.success).toBe(false)
  })
})
