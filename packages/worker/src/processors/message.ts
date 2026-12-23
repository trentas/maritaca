import { eq } from 'drizzle-orm'
import { trace, SpanStatusCode, type Span } from '@opentelemetry/api'
import { UnrecoverableError } from 'bullmq'
import {
  messages,
  attempts,
  events,
  isFatalProviderError,
  isExpired,
  redactProviderError,
  type DbClient,
  type Logger,
} from '@maritaca/core'
import { IntegrationService } from '@maritaca/core/integrations'
import { createId } from '@paralleldrive/cuid2'
import { providerRegistry } from '../providers/registry.js'
import type { Envelope, Channel, MessageStatus } from '@maritaca/core'

const tracer = trace.getTracer('maritaca-worker', '1.0')

/** The deadline passed after the attempt had started: stop without calling the provider */
class MessageExpiredError extends Error {
  constructor() {
    super('Message expired before dispatch')
    this.name = 'MessageExpiredError'
  }
}

/** Error whose message is already free of content when the message is sensitive */
class SafeError extends Error {}

/**
 * An unexpected error of a sensitive message, without the original text: it is
 * stored in the database, in the queue and in spans, and may quote the content.
 */
function withoutContent(error: unknown): Error {
  if (
    error instanceof UnrecoverableError ||
    error instanceof MessageExpiredError ||
    error instanceof SafeError
  ) {
    return error
  }
  const name = error instanceof Error ? error.name : 'Error'
  return new SafeError(`Sensitive message failed (${name})`)
}

export interface MessageJobData {
  messageId: string
  channel: Channel
  envelope: Envelope
  projectId?: string
}

/**
 * Process a message job for a specific channel
 * Uses transactions to ensure consistency of database operations
 */
export async function processMessageJob(
  db: DbClient,
  jobData: MessageJobData,
  logger: Logger,
): Promise<void> {
  const { messageId, channel, envelope, projectId } = jobData

  const jobLogger = logger.child({ messageId, channel })

  // Create main span for the entire job processing
  return tracer.startActiveSpan('processMessageJob', {
    attributes: {
      'message.id': messageId,
      'message.channel': channel,
      'message.recipients': Array.isArray(envelope.recipient) 
        ? envelope.recipient.length 
        : 1,
    },
  }, async (span) => {
    try {
      // Guard: if message is scheduled for the future, reject so BullMQ retries later
      if (envelope.scheduleAt) {
        const scheduledTime = new Date(envelope.scheduleAt).getTime()
        const now = Date.now()
        const remainingMs = scheduledTime - now

        if (remainingMs > 5000) {
          jobLogger.warn(
            {
              messageId,
              scheduleAt: new Date(envelope.scheduleAt).toISOString(),
              remainingMs,
              remainingSec: Math.round(remainingMs / 1000),
              now: new Date().toISOString(),
            },
            'Job arrived before scheduled time, rejecting for retry',
          )
          throw new Error(
            `Message scheduled for ${new Date(envelope.scheduleAt).toISOString()}, ${Math.round(remainingMs / 1000)}s remaining`,
          )
        }
      }

      // Checked on every run, so it also covers retries. Returning (instead of
      // throwing) completes the job: there is nothing left to retry.
      if (isExpired(envelope)) {
        await markMessageExpired(db, messageId, channel, jobLogger)
        span.setAttribute('message.expired', true)
        return
      }

      jobLogger.debug('Processing message job')

      // Initialize provider registry with logger (idempotent)
      providerRegistry.initialize(jobLogger)

      // Get provider for channel (singleton instance)
      // Pass any channel-specific provider overrides
      const providerOptions = {
        emailProvider: envelope.overrides?.email?.provider,
        smsProvider: envelope.overrides?.sms?.provider,
      }
      const provider = providerRegistry.getProvider(channel, providerOptions)

      if (!provider) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: 'No provider found' })
        jobLogger.error({ channel }, 'No provider found for channel - fatal error')
        // No provider is a configuration error - don't retry
        throw new UnrecoverableError(`No provider found for channel: ${channel}`)
      }

      span.setAttribute('provider.name', provider.channel)

      // Validate envelope - validation errors are fatal (won't be fixed by retry)
      try {
        await traceOperation(span, 'validate', async () => {
          provider.validate(envelope)
        })
      } catch (validationError: any) {
        jobLogger.error({ channel, err: validationError }, 'Envelope validation failed - fatal error')
        throw new UnrecoverableError(`Validation failed: ${validationError.message}`)
      }

      // Transaction 1: Create attempt and emit started event atomically
      const attemptId = createId()
      const startedAt = new Date()
      
      await traceOperation(span, 'createAttempt', async () => {
        await db.transaction(async (tx) => {
          await tx.insert(attempts).values({
            id: attemptId,
            messageId,
            channel,
            provider: provider.name,
            status: 'started',
            startedAt,
          })

          await tx.insert(events).values({
            id: createId(),
            messageId,
            type: 'attempt.started',
            channel,
            provider: provider.name,
          })
        })
      })

      span.setAttribute('attempt.id', attemptId)

      try {
        // Prepare message
        const prepared = await traceOperation(span, 'prepare', async () => {
          return provider.prepare(envelope)
        })

        // Load per-tenant credentials (if available)
        let credentials: Record<string, string> | null = null
        if (projectId && process.env.INTEGRATION_ENCRYPTION_KEY) {
          const integrationService = new IntegrationService(db, process.env.INTEGRATION_ENCRYPTION_KEY)
          credentials = await integrationService.getCredentials(projectId, channel)
        }

        // Send message (external I/O - most important to trace)
        const response = await traceOperation(span, 'send', async (sendSpan) => {
          // Again, right before the I/O: the queries above may have waited on the database
          if (isExpired(envelope)) throw new MessageExpiredError()

          let result = await provider
            .send(prepared, { messageId, credentials, ...(envelope.sensitive && { sensitive: true }) })
            .catch((error: unknown) => {
              throw envelope.sensitive ? withoutContent(error) : error
            })
          if (envelope.sensitive && result.error) {
            result = { ...result, error: redactProviderError(result.error) }
          }
          sendSpan.setAttribute('send.success', result.success)
          if (result.externalId) {
            sendSpan.setAttribute('send.externalId', result.externalId)
          }
          if (!result.success && result.error) {
            sendSpan.setAttribute('send.error.code', result.error.code || 'UNKNOWN')
            sendSpan.setAttribute('send.error.message', result.error.message || '')
          }
          return result
        })

        // Transaction 2: Persist result atomically
        await traceOperation(span, 'persistResult', async () => {
          await db.transaction(async (tx) => {
            const providerEvents = provider.mapEvents(response, messageId)
            
            if (providerEvents.length > 0) {
              await tx.insert(events).values(
                providerEvents.map((event) => ({
                  id: event.id,
                  messageId: event.messageId,
                  type: event.type,
                  channel: event.channel,
                  provider: event.provider,
                  payload: event.payload,
                  createdAt: event.timestamp,
                })),
              )
            }

            await tx
              .update(attempts)
              .set({
                // Dispatcher providers (failover) report the underlying provider that
                // actually handled the send via response.provider; overwrite the row's
                // provider with that so per-provider queries stay accurate.
                ...(response.provider ? { provider: response.provider } : {}),
                status: response.success ? 'succeeded' : 'failed',
                error: response.error ? JSON.stringify(response.error) : null,
                finishedAt: new Date(),
                externalId: response.externalId ?? null,
              })
              .where(eq(attempts.id, attemptId))
          })
        })

        // Update message status
        await traceOperation(span, 'updateMessageStatus', async () => {
          await updateMessageStatus(db, messageId, jobLogger)
        })

        span.setAttribute('job.success', response.success)
        
        // If the send failed, check if it's a fatal error that shouldn't be retried
        if (!response.success && response.error) {
          const isFatal = isFatalProviderError(response.error)
          span.setAttribute('error.fatal', isFatal)
          
          if (isFatal) {
            jobLogger.warn(
              { attemptId, errorCode: response.error.code, isFatal: true },
              'Message failed with fatal error - will not retry',
            )
            span.setStatus({ code: SpanStatusCode.ERROR, message: 'Fatal error - no retry' })
            // Throw UnrecoverableError to prevent BullMQ from retrying
            throw new UnrecoverableError(
              `Fatal error: ${response.error.message} (code: ${response.error.code})`,
            )
          }
          
          // Non-fatal error - throw to trigger retry
          jobLogger.warn(
            { attemptId, errorCode: response.error.code, isFatal: false },
            'Message failed with transient error - will retry',
          )
          throw new SafeError(
            envelope.sensitive
              ? `Provider error: ${response.error.message} (code: ${response.error.code})`
              : `Provider error: ${response.error.message}`,
          )
        }
        
        span.setStatus({ code: SpanStatusCode.OK })
        jobLogger.info({ attemptId, success: response.success }, 'Message processed successfully')
      } catch (caught: any) {
        const error = envelope.sensitive ? withoutContent(caught) : caught
        // Check if this is already an UnrecoverableError (fatal error already handled)
        const isUnrecoverable = error instanceof UnrecoverableError
        const expired = error instanceof MessageExpiredError
        
        jobLogger.error(
          { attemptId, err: error, isUnrecoverable },
          isUnrecoverable ? 'Message failed with fatal error' : 'Failed to process message job',
        )
        
        // Transaction 3: Persist failure atomically
        await traceOperation(span, 'persistFailure', async () => {
          await db.transaction(async (tx) => {
            await tx
              .update(attempts)
              .set({
                status: 'failed',
                error: error.message || String(error),
                finishedAt: new Date(),
              })
              .where(eq(attempts.id, attemptId))

            await tx.insert(events).values({
              id: createId(),
              messageId,
              type: 'attempt.failed',
              channel,
              provider: provider.channel,
              payload: {
                error: error.message || String(error),
                fatal: isUnrecoverable,
              },
            })
          })
        })

        if (expired) {
          await markMessageExpired(db, messageId, channel, jobLogger)
          span.setAttribute('message.expired', true)
          return
        }

        // Update message status
        await traceOperation(span, 'updateMessageStatus', async () => {
          await updateMessageStatus(db, messageId, jobLogger)
        })

        // Re-throw the original error to preserve UnrecoverableError behavior
        throw error
      }
    } catch (error: any) {
      span.recordException(error)
      span.setStatus({ code: SpanStatusCode.ERROR, message: error.message })
      throw error
    } finally {
      span.end()
    }
  })
}

/**
 * Helper to trace an operation as a child span
 */
async function traceOperation<T>(
  parentSpan: Span,
  operationName: string,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  return tracer.startActiveSpan(operationName, async (span) => {
    try {
      const result = await fn(span)
      span.setStatus({ code: SpanStatusCode.OK })
      return result
    } catch (error: any) {
      span.recordException(error)
      span.setStatus({ code: SpanStatusCode.ERROR, message: error.message })
      throw error
    } finally {
      span.end()
    }
  })
}

/**
 * Close a message whose deadline passed. If another channel (or an earlier
 * attempt) did deliver, the message stays as partially delivered.
 */
async function markMessageExpired(
  db: DbClient,
  messageId: string,
  channel: Channel,
  logger: Logger,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [lockedMessage] = await tx
      .select()
      .from(messages)
      .where(eq(messages.id, messageId))
      .for('update')

    if (!lockedMessage) {
      logger.warn({ messageId }, 'Message not found for status update')
      return
    }

    const messageAttempts = await tx
      .select()
      .from(attempts)
      .where(eq(attempts.messageId, messageId))
    const delivered = messageAttempts.some((a) => a.status === 'succeeded')

    await tx
      .update(messages)
      .set({ status: delivered ? 'partially_delivered' : 'expired', updatedAt: new Date() })
      .where(eq(messages.id, messageId))

    await tx.insert(events).values({
      id: createId(),
      messageId,
      type: 'message.expired',
      channel,
    })
  })

  logger.warn({ messageId, channel }, 'Message expired before dispatch, provider not called')
}

/**
 * Update message status based on attempt results
 * Uses a transaction with row-level lock to prevent race conditions
 */
async function updateMessageStatus(
  db: DbClient,
  messageId: string,
  logger: Logger,
): Promise<void> {
  await db.transaction(async (tx) => {
    // Lock the message row to prevent concurrent updates
    const [lockedMessage] = await tx
      .select()
      .from(messages)
      .where(eq(messages.id, messageId))
      .for('update')

    if (!lockedMessage) {
      logger.warn({ messageId }, 'Message not found for status update')
      return
    }

    // Get all attempts for this message (within the same transaction)
    const messageAttempts = await tx
      .select()
      .from(attempts)
      .where(eq(attempts.messageId, messageId))

    const total = messageAttempts.length
    const succeeded = messageAttempts.filter((a) => a.status === 'succeeded').length
    const failed = messageAttempts.filter((a) => a.status === 'failed').length

    let status: MessageStatus
    let eventType: 'message.delivered' | 'message.failed' | null = null

    if (lockedMessage.status === 'expired') {
      // Another channel already expired: an expired channel has no successful attempt to count
      status = succeeded > 0 ? 'partially_delivered' : 'expired'
    } else if (succeeded === total && total > 0) {
      status = 'delivered'
      // Only emit if status is changing
      if (lockedMessage.status !== 'delivered') {
        eventType = 'message.delivered'
      }
    } else if (failed === total && total > 0) {
      status = 'failed'
      // Only emit if status is changing
      if (lockedMessage.status !== 'failed') {
        eventType = 'message.failed'
      }
    } else if (succeeded > 0) {
      status = 'partially_delivered'
    } else {
      status = 'processing'
    }

    // Update message status
    await tx
      .update(messages)
      .set({
        status,
        updatedAt: new Date(),
      })
      .where(eq(messages.id, messageId))

    // Emit event if needed (within transaction to ensure consistency)
    if (eventType) {
      await tx.insert(events).values({
        id: createId(),
        messageId,
        type: eventType,
      })
    }
  })
}
