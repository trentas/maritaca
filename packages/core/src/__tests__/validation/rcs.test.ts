import { describe, it, expect } from 'vitest'
import { safeValidateEnvelope } from '../../validation/envelope.js'

const PHONE = '+5511999999999'
const link = { type: 'openUrl', text: 'Track', url: 'https://example.com/t/1' }

function validate(rcs?: unknown, recipient: unknown = { rcs: { phoneNumber: PHONE } }) {
  return safeValidateEnvelope({
    idempotencyKey: 'k',
    sender: {},
    channels: ['rcs'],
    recipient,
    payload: { text: 'hello' },
    ...(rcs !== undefined ? { overrides: { rcs } } : {}),
  })
}

describe('RCS envelope validation', () => {
  it('accepts a minimal message', () => {
    expect(validate().success).toBe(true)
  })

  it('requires an E.164 phone number', () => {
    expect(validate(undefined, { rcs: { phoneNumber: '11999999999' } }).success).toBe(false)
  })

  it('accepts and keeps every option', () => {
    const rcs = {
      sender: 'login',
      ttl: 60,
      fallback: { text: 'short' },
      mediaUrl: 'https://example.com/a.png',
      card: { title: 'T', description: 'D', orientation: 'horizontal' },
      suggestions: [link, { type: 'dial', text: 'Call us', phoneNumber: '+551130000000' }],
    }
    const result = validate(rcs)
    expect(result.success).toBe(true)
    expect(result.data?.overrides?.rcs).toEqual(rcs)
  })

  it.each([25, 100_800])('accepts a ttl of %s seconds, a limit of AWS', (ttl) => {
    expect(validate({ ttl }).success).toBe(true)
  })

  it('accepts fallback: false', () => {
    expect(validate({ fallback: false }).success).toBe(true)
  })

  it.each([
    ['a sender name with other characters', { sender: 'My Brand' }],
    ['a misspelled option', { sendr: 'login' }],
    ['fallback: true', { fallback: true }],
    ['a fallback text over 1600 characters', { fallback: { text: 'a'.repeat(1601) } }],
    ['ttl under 25 seconds', { ttl: 24 }],
    ['ttl over 28 hours', { ttl: 100_801 }],
    ['http media', { mediaUrl: 'http://example.com/a.png' }],
    ['s3 media', { mediaUrl: 's3://bucket/a.png' }],
    ['an http button', { suggestions: [{ ...link, url: 'http://example.com' }] }],
    ['a javascript button', { suggestions: [{ ...link, url: 'javascript:alert(1)' }] }],
    ['a label over 25 characters', { suggestions: [{ ...link, text: 'a'.repeat(26) }] }],
    ['an unknown button type', { suggestions: [{ type: 'reply', text: 'Yes' }] }],
    ['no buttons in the list', { suggestions: [] }],
    ['more than 11 buttons', { suggestions: Array(12).fill(link) }],
    ['more than 4 buttons on a card', { card: {}, suggestions: Array(5).fill(link) }],
    ['more than 4 buttons with media', { mediaUrl: 'https://example.com/a.png', suggestions: Array(5).fill(link) }],
  ])('refuses %s', (_case, rcs) => {
    expect(validate(rcs).success).toBe(false)
  })

  it('accepts 11 buttons on a text message', () => {
    expect(validate({ suggestions: Array(11).fill(link) }).success).toBe(true)
  })
})
