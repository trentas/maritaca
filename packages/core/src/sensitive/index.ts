import type { Envelope, Recipient } from '../types/envelope.js'
import type { ProviderResponse } from '../providers/types.js'
import { maskPhone } from '../logger/masking.js'

/** Stands in for the content of a sensitive message */
export const REDACTED = '[redacted]'

/**
 * The envelope that may be stored and returned by the API. Sensitive envelopes
 * are rebuilt from an allowlist, so a field added later stays out by default:
 * metadata, title, html and other free-form fields may carry the content.
 */
export function redactEnvelope(envelope: Envelope): Envelope {
  if (!envelope.sensitive) return envelope

  const maskRecipient = (recipient: Recipient): Recipient =>
    recipient.sms ? { sms: { phoneNumber: maskPhone(recipient.sms.phoneNumber) } } : {}
  const { idempotencyKey, sender, recipient, channels, payload, overrides, scheduleAt, priority, expiresAt } = envelope

  return {
    idempotencyKey,
    sender,
    recipient: Array.isArray(recipient) ? recipient.map(maskRecipient) : maskRecipient(recipient),
    channels,
    payload: { text: REDACTED },
    metadata: { textLength: payload.text.length },
    ...(overrides?.sms && { overrides: { sms: overrides.sms } }),
    ...(scheduleAt && { scheduleAt }),
    ...(priority && { priority }),
    sensitive: true,
    ...(expiresAt && { expiresAt }),
  }
}

/** Provider error reduced to its codes: provider messages often quote the recipient or the text */
export function redactProviderError(error: NonNullable<ProviderResponse['error']>): NonNullable<ProviderResponse['error']> {
  const { twilioCode, twilioStatus, statusCode, status } = error.details ?? {}
  const details: Record<string, unknown> = Object.fromEntries(
    Object.entries({ twilioCode, twilioStatus, statusCode, status }).filter(([, value]) => typeof value === 'number'),
  )
  // AWS passes the exception itself: its name (Throttling, OptedOut…) is a code, not content
  if (error.details instanceof Error) details.name = error.details.name
  return {
    ...(error.code && { code: error.code }),
    message: REDACTED,
    ...(Object.keys(details).length > 0 && { details }),
  }
}

/** Whether the absolute deadline has passed. In the queue, expiresAt travels as an ISO string. */
export function isExpired(envelope: Pick<Envelope, 'expiresAt'>, now: number = Date.now()): boolean {
  return envelope.expiresAt != null && new Date(envelope.expiresAt).getTime() <= now
}
