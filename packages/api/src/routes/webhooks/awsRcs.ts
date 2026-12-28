import type { FastifyPluginAsync } from 'fastify'
import { SnsVerifier, parseSnsMessage } from '../../services/snsMessage.js'
import { parseRcsEvent, recordRcsEvent } from '../../services/rcsEvents.js'

export interface AwsRcsWebhookOptions {
  /** `fetch` implementation (for tests) */
  fetch?: typeof fetch
}

/**
 * POST /webhooks/aws/rcs
 *
 * Receives RCS delivery events that AWS End User Messaging publishes to an SNS
 * topic. There is no API key: a request is accepted when the topic is listed in
 * `AWS_RCS_EVENTS_TOPIC_ARN` and the SNS signature is valid.
 *
 * Status codes matter to SNS: it retries 5xx and drops the message on 4xx.
 */
export const awsRcsWebhookRoutes: FastifyPluginAsync<AwsRcsWebhookOptions> = async (fastify, opts) => {
  const topics = new Set(
    (process.env.AWS_RCS_EVENTS_TOPIC_ARN ?? '')
      .split(',')
      .map((arn) => arn.trim())
      .filter(Boolean),
  )
  const verifier = new SnsVerifier(opts.fetch)

  fastify.post('/webhooks/aws/rcs', async (request, reply) => {
    if (topics.size === 0) {
      request.log.warn('AWS RCS webhook: AWS_RCS_EVENTS_TOPIC_ARN not configured')
      return reply.code(503).send({ error: 'Webhook not configured' })
    }

    // SNS sends JSON as text/plain
    const message = parseSnsMessage(request.body)
    if (!message) {
      return reply.code(400).send({ error: 'Invalid SNS message' })
    }

    // Before the signature, so that strangers cannot make us download certificates
    if (!topics.has(message.TopicArn)) {
      request.log.warn({ topicArn: message.TopicArn }, 'AWS RCS webhook: topic not allowed')
      return reply.code(403).send({ error: 'Topic not allowed' })
    }

    let valid: boolean
    try {
      valid = await verifier.verify(message)
    } catch (err) {
      request.log.error({ err }, 'AWS RCS webhook: could not get the SNS signing certificate')
      return reply.code(503).send({ error: 'Could not verify signature' })
    }
    if (!valid) {
      request.log.warn({ topicArn: message.TopicArn }, 'AWS RCS webhook: invalid signature')
      return reply.code(403).send({ error: 'Invalid signature' })
    }

    if (message.Type === 'SubscriptionConfirmation') {
      try {
        await verifier.confirmSubscription(message)
      } catch (err) {
        request.log.error({ err, topicArn: message.TopicArn }, 'AWS RCS webhook: subscription not confirmed')
        return reply.code(503).send({ error: 'Could not confirm subscription' })
      }
      request.log.info({ topicArn: message.TopicArn }, 'AWS RCS webhook: subscription confirmed')
      return reply.send({ received: true })
    }

    const event = message.Type === 'Notification' ? parseRcsEvent(message.Message) : null
    if (!event) {
      request.log.debug({ type: message.Type }, 'AWS RCS webhook: nothing to record')
      return reply.send({ received: true })
    }

    const attemptId = await recordRcsEvent(request.server.db, event)
    const { externalId, via, status, awsStatus } = event
    if (attemptId) {
      request.log.info({ externalId, via, status, awsStatus, attemptId }, 'AWS RCS webhook: status recorded')
    } else {
      request.log.debug({ externalId, via, awsStatus }, 'AWS RCS webhook: no attempt found')
    }
    return reply.send({ received: true })
  })
}
