import { describe, it, expect } from 'vitest'
import { validateEnvelope } from '../../validation/envelope.js'
import { REDACTED, isExpired, redactEnvelope, redactProviderError } from '../../sensitive/index.js'

const TEXT = 'Your code is 654321'
const PHONE = '+15005550006'
const base = {
  idempotencyKey: 'key-1',
  sender: { name: 'App' },
  recipient: { sms: { phoneNumber: PHONE } },
  channels: ['sms'],
  payload: { text: TEXT },
}
const issuesOf = (extra: object) => {
  try {
    validateEnvelope({ ...base, ...extra })
    return []
  } catch (error: any) {
    return error.issues.map((issue: any) => issue.path.join('.'))
  }
}

describe('sensitive and expiresAt validation', () => {
  it('leaves envelopes without the fields unchanged', () => {
    expect(validateEnvelope(base)).toEqual(base)
  })

  it('parses expiresAt as an absolute date', () => {
    const { expiresAt } = validateEnvelope({ ...base, expiresAt: '2030-01-01T09:00:00-03:00' })
    expect(expiresAt?.toISOString()).toBe('2030-01-01T12:00:00.000Z')
  })

  it.each([null, 0, 'tomorrow', '2030-01-01', '2030-01-01T09:00:00'])('rejects expiresAt %j', (expiresAt) => {
    expect(issuesOf({ expiresAt })).toEqual(['expiresAt'])
  })

  it('accepts a past expiresAt: the message ends as expired and idempotent retries keep working', () => {
    expect(issuesOf({ expiresAt: '2020-01-01T00:00:00Z' })).toEqual([])
  })

  it('rejects a deadline that is not after scheduleAt', () => {
    const at = '2030-01-01T00:00:00Z'
    expect(issuesOf({ scheduleAt: at, expiresAt: at })).toEqual(['expiresAt'])
  })

  it('accepts sensitive only for sms', () => {
    expect(issuesOf({ sensitive: true })).toEqual([])
    expect(issuesOf({ sensitive: true, channels: ['sms', 'email'] })).toEqual(['sensitive'])
    expect(issuesOf({ sensitive: 'true' })).toEqual(['sensitive'])
  })
})

describe('redactEnvelope', () => {
  it('returns the same envelope when it is not sensitive', () => {
    const envelope = validateEnvelope(base)
    expect(redactEnvelope(envelope)).toBe(envelope)
  })

  it('keeps only metadata of a sensitive envelope', () => {
    const envelope = validateEnvelope({
      ...base,
      recipient: [{ userId: PHONE, email: 'user@example.com', sms: { phoneNumber: PHONE } }, { userId: TEXT }],
      payload: { text: TEXT, title: TEXT, html: TEXT },
      metadata: { code: '654321' },
      overrides: { sms: { messageType: 'Transactional' }, email: { subject: TEXT } },
      priority: 'high',
      sensitive: true,
      expiresAt: '2030-01-01T00:00:00Z',
    })
    const stored = redactEnvelope(envelope)
    expect(stored).toEqual({
      idempotencyKey: 'key-1',
      sender: { name: 'App' },
      recipient: [{ sms: { phoneNumber: '+1***006' } }, {}],
      channels: ['sms'],
      payload: { text: REDACTED },
      metadata: { textLength: TEXT.length },
      overrides: { sms: { messageType: 'Transactional' } },
      priority: 'high',
      sensitive: true,
      expiresAt: new Date('2030-01-01T00:00:00Z'),
    })
    expect(envelope.payload.text).toBe(TEXT)
  })
})

describe('redactProviderError', () => {
  it('keeps codes and drops any text', () => {
    const error = {
      code: 'TWILIO_ERROR',
      message: `The number ${PHONE} is not valid`,
      details: { twilioCode: 21211, twilioStatus: 400, status: PHONE, body: TEXT },
    }
    expect(redactProviderError(error)).toEqual({
      code: 'TWILIO_ERROR',
      message: REDACTED,
      details: { twilioCode: 21211, twilioStatus: 400 },
    })
    const exception = Object.assign(new Error(TEXT), { name: 'Throttling' })
    expect(redactProviderError({ message: TEXT, details: exception })).toEqual({
      message: REDACTED,
      details: { name: 'Throttling' },
    })
  })
})

describe('isExpired', () => {
  const now = Date.parse('2030-01-01T00:00:00Z')
  it('compares the absolute deadline, as Date or as the ISO string stored in the queue', () => {
    expect(isExpired({}, now)).toBe(false)
    expect(isExpired({ expiresAt: new Date(now + 1) }, now)).toBe(false)
    expect(isExpired({ expiresAt: new Date(now) }, now)).toBe(true)
    expect(isExpired({ expiresAt: '2029-12-31T23:59:59Z' as unknown as Date }, now)).toBe(true)
  })
})
