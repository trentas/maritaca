import { createHash } from 'crypto'
import { and, desc, eq, inArray, isNull, or } from 'drizzle-orm'
import { attempts, events, messages, rcsStatusesBefore, type DbClient, type RcsDeliveryStatus } from '@maritaca/core'

const PROVIDER_NAME = 'aws-rcs'

/** Delivery event, in the terms Maritaca uses */
export interface RcsEvent {
  /** `MessageId` returned by SendRcsMessage */
  externalId: string
  /** Maritaca message id, from the `context` attached to the send */
  messageId?: string
  /** Channel that produced the event: RCS itself or the SMS fallback */
  via: 'rcs' | 'sms'
  /** Undefined when AWS does not know what happened to the message */
  status?: RcsDeliveryStatus
  /** Type of the AWS event (e.g. RCS_DELIVERED, TEXT_SUCCESSFUL) */
  eventType: string
  /** Status as AWS reports it (e.g. UNDELIVERABLE, TTL_EXPIRATION_REVOKED) */
  awsStatus: string
  description?: string
  occurredAt: Date
}

/** SUCCESSFUL only means that the carrier accepted the message */
const SENT = new Set(['PENDING', 'QUEUED', 'SENT', 'SUCCESSFUL'])
const FAILED = new Set([
  'BLOCKED',
  'CARRIER_BLOCKED',
  'CARRIER_UNREACHABLE',
  'FAILED',
  'INVALID',
  'INVALID_MESSAGE',
  'PROTECT_BLOCKED',
  'REJECTED',
  'SPAM',
  'TTL_EXPIRATION_REVOKED',
  'TTL_EXPIRED',
  'UNDELIVERABLE',
  'UNREACHABLE',
])

/**
 * Undefined for UNKNOWN (no receipt), TTL_EXPIRATION_REVOKE_FAILED (the message
 * may still arrive) and statuses AWS adds later: none of them proves a failure.
 */
function deliveryStatus(awsStatus: string, via: RcsEvent['via']): RcsDeliveryStatus | undefined {
  if (awsStatus === 'READ') return 'read'
  if (awsStatus === 'DELIVERED') return via === 'sms' ? 'fallback_delivered' : 'delivered'
  if (SENT.has(awsStatus)) return via === 'sms' ? 'fallback_sent' : 'sent'
  if (FAILED.has(awsStatus)) return via === 'sms' ? 'fallback_failed' : 'failed'
  return undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Read an End User Messaging event. Returns null when it is not the status of an
 * outbound RCS message or of its SMS fallback.
 *
 * @see https://docs.aws.amazon.com/sms-voice/latest/userguide/rcs-events.html
 */
export function parseRcsEvent(body: string): RcsEvent | null {
  let data: Record<string, unknown>
  try {
    data = JSON.parse(body)
  } catch {
    return null
  }
  if (!data || typeof data !== 'object') return null

  const eventType = text(data.eventType)
  const externalId = text(data.messageId)
  if (!eventType || !externalId || !/^(RCS|TEXT|MEDIA)_/.test(eventType)) return null

  // The origination is an RCS agent when RCS delivered, and a number otherwise.
  // The type does not tell: RCS deliveries can also be reported as TEXT_*
  const origination = text(data.originationPhoneNumber)
  const isRcs = origination ? origination.startsWith('rcs-') : eventType.startsWith('RCS_')
  const fellBack = eventType === 'RCS_FALLEN_BACK_TO_SMS'
  const via = isRcs && !fellBack ? 'rcs' : 'sms'
  const awsStatus = (text(data.messageStatus) ?? eventType.replace(/^(RCS|TEXT|MEDIA)_/, '')).toUpperCase()
  let status = deliveryStatus(awsStatus, via)
  // This event announces the SMS; its status may still describe the RCS failure
  if (fellBack && status !== 'fallback_delivered') status = 'fallback_sent'
  const context = data.context as Record<string, unknown> | null | undefined
  const timestamp = typeof data.eventTimestamp === 'number' ? new Date(data.eventTimestamp) : new Date()

  return {
    externalId,
    messageId: text(context?.maritacaMessageId),
    via,
    status,
    eventType,
    awsStatus,
    description: text(data.messageStatusDescription),
    occurredAt: Number.isNaN(timestamp.getTime()) ? new Date() : timestamp,
  }
}

/**
 * Record a delivery event: one row in `events` and, when it moves the delivery
 * forward, `attempts.provider_last_event`.
 *
 * With several recipients, the attempt follows the one whose id is in
 * `external_id`. Events of the others are only recorded in `events`.
 *
 * @returns the attempt's id, or null when the message is not ours
 */
export async function recordRcsEvent(db: DbClient, event: RcsEvent): Promise<string | null> {
  const attempt = await findAttempt(db, event)
  if (!attempt) return null

  await db.transaction(async (tx) => {
    // SNS delivers at least once: a repeated event has the same id
    await tx
      .insert(events)
      .values({
        id: createHash('sha256')
          .update(`${event.externalId}:${event.eventType}:${event.via}:${event.awsStatus}`)
          .digest('hex')
          .slice(0, 32),
        messageId: attempt.messageId,
        type: 'attempt.status',
        channel: 'rcs',
        provider: PROVIDER_NAME,
        payload: {
          status: event.status ?? 'unknown',
          via: event.via,
          externalId: event.externalId,
          eventType: event.eventType,
          awsStatus: event.awsStatus,
          description: event.description,
        },
        createdAt: event.occurredAt,
      })
      .onConflictDoNothing({ target: events.id })

    if (!event.status || !attempt.followed) return

    // The condition is part of the UPDATE so that concurrent events cannot move it back
    await tx
      .update(attempts)
      .set({ providerLastEvent: event.status })
      .where(
        and(
          eq(attempts.id, attempt.id),
          or(
            isNull(attempts.providerLastEvent),
            inArray(attempts.providerLastEvent, rcsStatusesBefore(event.status)),
          ),
        ),
      )
  })
  return attempt.id
}

/** The event's attempt, and whether the event is about the recipient it follows */
async function findAttempt(
  db: DbClient,
  event: RcsEvent,
): Promise<{ id: string; messageId: string; followed: boolean } | null> {
  const [byExternalId] = await db
    .select({ id: attempts.id, messageId: attempts.messageId })
    .from(attempts)
    .where(and(eq(attempts.externalId, event.externalId), eq(attempts.provider, PROVIDER_NAME)))
    .limit(1)
  if (byExternalId) return { ...byExternalId, followed: true }
  if (!event.messageId) return null

  // Another recipient, an event that beat the worker's write, or a fallback SMS
  // that AWS reports under an id of its own
  const [byContext] = await db
    .select({ id: attempts.id, messageId: attempts.messageId, envelope: messages.envelope })
    .from(attempts)
    .innerJoin(messages, eq(messages.id, attempts.messageId))
    .where(and(eq(attempts.messageId, event.messageId), eq(attempts.provider, PROVIDER_NAME)))
    .orderBy(desc(attempts.startedAt))
    .limit(1)
  if (!byContext) return null
  const { envelope, ...attempt } = byContext
  const { recipient } = envelope
  return { ...attempt, followed: !Array.isArray(recipient) || recipient.length === 1 }
}
