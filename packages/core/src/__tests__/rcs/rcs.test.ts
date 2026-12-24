import { describe, it, expect } from 'vitest'
import {
  canRcsSenderFallBack,
  checkRcsSender,
  parseRcsSender,
  resolveRcsSender,
  serializeRcsSender,
  type RcsSender,
} from '../../rcs/senders.js'
import { RCS_DELIVERY_STATUSES, rcsStatusesBefore } from '../../rcs/status.js'
import { isFatalProviderError } from '../../errors/index.js'

const AGENT_ARN = 'arn:aws:sms-voice:us-east-1:123456789012:rcs-agent/rcs-a1b2c3d4'
const POOL_ARN = 'arn:aws:sms-voice:us-east-1:123456789012:pool/pool-a1b2c3d4'

const sender: RcsSender = { provider: 'aws', originationIdentity: 'rcs-a1b2c3d4' }

describe('checkRcsSender', () => {
  it.each(['rcs-a1b2c3d4', 'pool-a1b2c3d4', AGENT_ARN, POOL_ARN])('accepts %s as origination', (identity) => {
    expect(checkRcsSender({ provider: 'aws', originationIdentity: identity })).toEqual({
      ok: true,
      sender: { provider: 'aws', originationIdentity: identity },
    })
  })

  it('keeps the optional fields', () => {
    const full = { ...sender, fallbackIdentity: '+15551234567', configurationSet: 'maritaca' }
    expect(checkRcsSender(full)).toEqual({ ok: true, sender: full })
  })

  it.each([
    ['not an object', 'rcs-1'],
    ['an array', []],
    ['null', null],
    ['no provider', { originationIdentity: 'rcs-1' }],
    ['another provider', { provider: 'twilio', originationIdentity: 'rcs-1' }],
    ['no origination', { provider: 'aws' }],
    ['a phone number as origination', { provider: 'aws', originationIdentity: '+15551234567' }],
    [
      'the ARN of another resource',
      { provider: 'aws', originationIdentity: 'arn:aws:sms-voice:us-east-1:123456789012:phone-number/phone-1' },
    ],
    ['an ARN of another service', { provider: 'aws', originationIdentity: 'arn:aws:s3:::rcs-bucket' }],
    ['a pool as fallback', { ...sender, fallbackIdentity: 'pool-1' }],
    ['an empty fallback', { ...sender, fallbackIdentity: '' }],
    ['spaces', { ...sender, configurationSet: 'a b' }],
    ['a value that is too long', { ...sender, configurationSet: 'a'.repeat(257) }],
    ['an unknown field', { ...sender, fallback: '+15551234567' }],
  ])('refuses %s', (_case, input) => {
    expect(checkRcsSender(input).ok).toBe(false)
  })
})

describe('canRcsSenderFallBack', () => {
  it('needs a fallback identity or a pool', () => {
    expect(canRcsSenderFallBack(sender)).toBe(false)
    expect(canRcsSenderFallBack({ ...sender, fallbackIdentity: '+15551234567' })).toBe(true)
    expect(canRcsSenderFallBack({ ...sender, originationIdentity: 'pool-1' })).toBe(true)
    expect(canRcsSenderFallBack({ ...sender, originationIdentity: POOL_ARN })).toBe(true)
  })
})

describe('parseRcsSender', () => {
  it('reads what serializeRcsSender wrote', () => {
    expect(parseRcsSender(serializeRcsSender(sender))).toEqual(sender)
  })

  it.each([undefined, '', 'not json', '{"provider":"other"}'])('returns null for %s', (value) => {
    expect(parseRcsSender(value)).toBeNull()
  })
})

describe('resolveRcsSender', () => {
  const login = serializeRcsSender(sender)
  const notices = serializeRcsSender({ ...sender, originationIdentity: 'rcs-other' })

  it('uses the only sender when no name is given', () => {
    expect(resolveRcsSender({ login }, undefined)).toEqual({ ok: true, name: 'login', sender })
  })

  it('picks a sender by name', () => {
    expect(resolveRcsSender({ login, notices }, 'notices')).toMatchObject({
      ok: true,
      name: 'notices',
      sender: { originationIdentity: 'rcs-other' },
    })
  })

  it.each([
    ['there are no senders', null, undefined, 'RCS_SENDER_NOT_FOUND'],
    ['the name is unknown, even with a single sender', { login }, 'ghost', 'RCS_SENDER_NOT_FOUND'],
    ['the name is an Object.prototype member', { login }, 'constructor', 'RCS_SENDER_NOT_FOUND'],
    ['there are several and none was chosen', { login, notices }, undefined, 'RCS_SENDER_REQUIRED'],
    ['the stored configuration is broken', { login: '{}' }, 'login', 'RCS_SENDER_INVALID'],
  ])('fails for good when %s', (_case, credentials, name, code) => {
    const result = resolveRcsSender(credentials as Record<string, string> | null, name)
    expect(result).toMatchObject({ ok: false, code })
    expect(isFatalProviderError({ code, message: '' })).toBe(true)
  })
})

describe('rcsStatusesBefore', () => {
  it('orders RCS delivery above the SMS fallback, and fallback above an RCS failure', () => {
    expect(rcsStatusesBefore('sent')).toEqual([])
    expect(rcsStatusesBefore('fallback_sent')).toEqual(['sent', 'failed'])
    expect(rcsStatusesBefore('delivered')).toContain('fallback_delivered')
    expect(rcsStatusesBefore('read')).toHaveLength(RCS_DELIVERY_STATUSES.length - 1)
  })
})
