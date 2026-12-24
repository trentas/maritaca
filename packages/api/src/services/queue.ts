import type Redis from 'ioredis'
import { Queue, JobsOptions, type QueueOptions } from 'bullmq'
import { parseRedisUrl, type Envelope, type Logger } from '@maritaca/core'

export interface QueueJobData {
  messageId: string
  channel: string
  envelope: Envelope
  projectId: string
}

/**
 * Create BullMQ queue client.
 * If connection is provided (e.g. shared Redis with error handler), it is used; otherwise connection is built from redisUrl.
 */
export function createQueue(redisUrl: string, connection?: Redis): Queue<QueueJobData> {
  const opts: QueueOptions = connection ? { connection } : { connection: parseRedisUrl(redisUrl) }
  return new Queue<QueueJobData>('maritaca-notifications', opts)
}

/**
 * Calculate delay in milliseconds for scheduled messages
 * Returns 0 if scheduleAt is in the past or not specified
 */
export function calculateDelay(scheduleAt?: Date): number {
  if (!scheduleAt) {
    return 0
  }

  const now = Date.now()
  const scheduledTime = new Date(scheduleAt).getTime()
  const delay = scheduledTime - now

  // If scheduled time is in the past, process immediately
  return delay > 0 ? delay : 0
}

/**
 * Get job priority based on envelope priority
 * BullMQ uses lower numbers for higher priority
 */
function getJobPriority(priority?: 'low' | 'normal' | 'high'): number {
  switch (priority) {
    case 'high':
      return 1
    case 'low':
      return 10
    case 'normal':
    default:
      return 5
  }
}

/**
 * Enqueue message for processing by channel
 * Supports scheduled messages via envelope.scheduleAt
 * Supports priority via envelope.priority
 */
export async function enqueueMessage(
  queue: Queue<QueueJobData>,
  messageId: string,
  envelope: Envelope,
  projectId: string,
  logger?: Logger,
): Promise<void> {
  const delay = calculateDelay(envelope.scheduleAt)
  const priority = getJobPriority(envelope.priority)

  if (envelope.scheduleAt) {
    logger?.info(
      {
        messageId,
        scheduleAt: envelope.scheduleAt.toISOString(),
        delayMs: delay,
        delaySec: Math.round(delay / 1000),
        delayMin: Math.round(delay / 60_000),
        now: new Date().toISOString(),
        scheduled: delay > 0,
      },
      delay > 0
        ? 'Scheduling message with delay'
        : 'scheduleAt is in the past, processing immediately',
    )
  }

  // Base job options
  const jobOptions: JobsOptions = {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 1000,
    },
    priority,
  }

  // Add delay for scheduled messages
  if (delay > 0) {
    jobOptions.delay = delay
  }

  // The job is the only place holding the content of a sensitive message, so it
  // goes away as soon as it finishes. Job options win over the worker's retention.
  if (envelope.sensitive) {
    jobOptions.removeOnComplete = true
    jobOptions.removeOnFail = true
  }

  // Create a job for each channel
  const jobs = envelope.channels.map((channel) =>
    queue.add(
      `channel-${channel}`,
      {
        messageId,
        channel,
        envelope,
        projectId,
      },
      jobOptions,
    ),
  )

  await Promise.all(jobs)
}
