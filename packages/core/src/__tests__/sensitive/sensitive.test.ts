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

  it('requires an RCS ttl when a fallback is asked for along with a deadline', () => {
    const rcs = (overrides: object, extra: object = { expiresAt: '2030-01-01T00:00:00Z' }) =>
      issuesOf({ channels: ['rcs'], recipient: { rcs: { phoneNumber: PHONE } }, overrides: { rcs: overrides }, ...extra })
    expect(rcs({ fallback: {} })).toEqual(['overrides.rcs.ttl'])
    expect(rcs({ fallback: {}, ttl: 60 })).toEqual([])
    expect(rcs({ fallback: false })).toEqual([])
    expect(rcs({})).toEqual([])
    expect(rcs({ fallback: {} }, {})).toEqual([])
  })

  it('accepts sensitive only for sms and rcs', () => {
    expect(issuesOf({ sensitive: true })).toEqual([])
    expect(issuesOf({ sensitive: true, channels: ['rcs'] })).toEqual([])
    expect(issuesOf({ sensitive: true, channels: ['sms', 'whatsapp'] })).toEqual(['sensitive'])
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

  it('drops the content that RCS carries in overrides', () => {
    const stored = redactEnvelope(
      validateEnvelope({
        ...base,
        channels: ['rcs'],
        recipient: { rcs: { phoneNumber: PHONE } },
        overrides: {
          rcs: {
            sender: 'login',
            ttl: 60,
            fallback: { text: TEXT },
            mediaUrl: 'https://example.com/654321.png',
            card: { title: TEXT, description: TEXT },
            suggestions: [{ type: 'openUrl', text: '654321', url: 'https://example.com/?code=654321' }],
          },
        },
        sensitive: true,
      }),
    )
    expect(stored.recipient).toEqual({ rcs: { phoneNumber: '+1***006' } })
    expect(stored.overrides).toEqual({ rcs: { sender: 'login', ttl: 60, fallback: {} } })
    expect(JSON.stringify(stored)).not.toMatch(/654321|5005550006/)
  })

  it('keeps an RCS fallback that was turned off as such', () => {
    const envelope = { ...base, channels: ['rcs'], overrides: { rcs: { fallback: false } }, sensitive: true }
    expect(redactEnvelope(validateEnvelope(envelope)).overrides).toEqual({ rcs: { fallback: false } })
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

describe('redactProviderError on rcs', () => {
  it('keeps the AWS exception and reason, unless they look like something else', () => {
    const details = { sender: 'login', awsError: 'ValidationException', reason: 'FIELD_VALIDATION_FAILED' }
    expect(redactProviderError({ code: 'RCS_INVALID_REQUEST', message: TEXT, details })).toEqual({
      code: 'RCS_INVALID_REQUEST',
      message: REDACTED,
      details: { awsError: 'ValidationException', reason: 'FIELD_VALIDATION_FAILED' },
    })
    expect(redactProviderError({ message: TEXT, details: { awsError: TEXT, reason: '654321' } })).toEqual({ message: REDACTED })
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
