import { z } from 'zod'
import type { Channel, Envelope } from '../types/envelope.js'
import { RCS_LIMITS } from '../rcs/limits.js'
import { RCS_SENDER_NAME_PATTERN } from '../rcs/senders.js'
import { TEAMS_MAX_PAYLOAD_BYTES, TEAMS_WEBHOOK_NAME_PATTERN } from '../teams/workflows.js'

/**
 * Channel schema
 */
export const channelSchema = z.enum(['email', 'slack', 'push', 'web', 'sms', 'whatsapp', 'telegram', 'teams', 'rcs'])

/**
 * Sender schema
 * Note: Sensitive credentials (like API tokens) should NOT be included here.
 * They should be configured via environment variables or secure project configuration.
 */
export const senderSchema = z.object({
  name: z.string().optional(),
  email: z.string().email().optional(),
})

/**
 * Slack recipient schema
 * At least one identifier must be provided: userId, channelId, channelName, or email
 */
export const slackRecipientSchema = z
  .object({
    userId: z.string().min(1, 'Slack user ID cannot be empty').optional(),
    channelId: z.string().min(1, 'Slack channel ID cannot be empty').optional(),
    channelName: z.string().min(1, 'Slack channel name cannot be empty').optional(),
    email: z.string().email('Invalid email format').optional(),
  })
  .refine(
    (data) => data.userId || data.channelId || data.channelName || data.email,
    { message: 'At least one of userId, channelId, channelName, or email must be provided for Slack recipient' }
  )

/**
 * SMS recipient schema (E.164 phone number format)
 */
export const smsRecipientSchema = z.object({
  phoneNumber: z
    .string()
    .regex(/^\+[1-9]\d{1,14}$/, 'Phone number must be in E.164 format (e.g., +5511999999999)'),
})

/**
 * WhatsApp recipient schema (E.164 phone number format)
 */
export const whatsappRecipientSchema = z.object({
  phoneNumber: z
    .string()
    .regex(/^\+[1-9]\d{1,14}$/, 'Phone number must be in E.164 format (e.g., +5511999999999)'),
})

/**
 * RCS recipient schema (E.164 phone number format)
 */
export const rcsRecipientSchema = z.object({
  phoneNumber: z
    .string()
    .regex(/^\+[1-9]\d{1,14}$/, 'Phone number must be in E.164 format (e.g., +5511999999999)'),
})

/**
 * Telegram recipient schema
 * chatId is required (can be string or number)
 */
export const telegramRecipientSchema = z.object({
  chatId: z.union([
    z.string().min(1, 'Telegram chat ID cannot be empty'),
    z.number().int('Telegram chat ID must be an integer'),
  ]),
  username: z.string().optional(),
})

/**
 * Microsoft Teams recipient schema
 * Só o nome de um webhook cadastrado no projeto. A URL nunca vem no envelope:
 * ela carrega a assinatura que autoriza postar no canal, e o envelope é gravado
 * no banco. Qualquer outro campo (`webhookUrl`, `url`…) é recusado.
 */
export const teamsRecipientSchema = z.strictObject(
  {
    webhook: z
      .string()
      .regex(TEAMS_WEBHOOK_NAME_PATTERN, 'Teams webhook name must use only a-z, 0-9, "_" and "-" (up to 64 characters)'),
  },
  {
    error: (issue) =>
      issue.code === 'unrecognized_keys'
        ? 'Teams recipient accepts only "webhook" (a registered webhook name). Register the URL with PUT /v1/integrations/teams/webhooks/:name instead of sending it in the envelope'
        : undefined,
  },
)

/**
 * Push notification recipient schema (mobile)
 */
export const pushRecipientSchema = z
  .object({
    endpointArn: z.string().optional(),
    deviceToken: z.string().optional(),
    platform: z.enum(['APNS', 'APNS_SANDBOX', 'GCM']).optional(),
  })
  .refine(
    (data) => data.endpointArn || (data.deviceToken && data.platform),
    { message: 'Either endpointArn or both deviceToken and platform must be provided' }
  )

/**
 * Web Push keys schema
 */
export const webPushKeysSchema = z.object({
  p256dh: z.string().min(1, 'p256dh key is required'),
  auth: z.string().min(1, 'auth key is required'),
})

/**
 * URL http(s) para recurso que outro sistema busca: ícone do Slack, mídia do
 * WhatsApp, ícone/badge/imagem da notificação web. O `z.url()` puro aceita
 * qualquer esquema, inclusive `javascript:`, `data:` e `mailto:`.
 */
const httpUrlSchema = z.url({ protocol: /^https?$/, error: 'must be an http(s) URL' })

/**
 * Endpoint de Web Push (RFC 8030): sempre `https:` no serviço de push do
 * navegador (fcm.googleapis.com, updates.push.services.mozilla.com,
 * web.push.apple.com…), então exige também um hostname de domínio. Isso barra
 * `localhost` e IP literal, que o worker usaria para um POST a partir da rede
 * interna.
 */
const webPushEndpointSchema = z.url({
  protocol: /^https$/,
  hostname: z.regexes.domain,
  error: 'endpoint must be an https URL on a push service domain',
})

/**
 * Web Push recipient schema (browser push notifications)
 */
export const webPushRecipientSchema = z.object({
  endpoint: webPushEndpointSchema,
  expirationTime: z.number().nullable().optional(),
  keys: webPushKeysSchema,
})

/**
 * Recipient schema
 */
export const recipientSchema = z.object({
  userId: z.string().optional(),
  email: z.string().email().optional(),
  slack: slackRecipientSchema.optional(),
  sms: smsRecipientSchema.optional(),
  push: pushRecipientSchema.optional(),
  web: webPushRecipientSchema.optional(),
  whatsapp: whatsappRecipientSchema.optional(),
  telegram: telegramRecipientSchema.optional(),
  teams: teamsRecipientSchema.optional(),
  rcs: rcsRecipientSchema.optional(),
})

/**
 * Payload schema
 */
export const payloadSchema = z.object({
  title: z.string().optional(),
  text: z.string().min(1, 'Text content is required'),
  html: z.string().optional(),
})

/**
 * Email provider schema
 */
export const emailProviderSchema = z.enum(['resend', 'ses', 'mock'])

/**
 * SMS message type schema
 */
export const smsMessageTypeSchema = z.enum(['Transactional', 'Promotional'])

/**
 * SMS provider schema
 */
export const smsProviderSchema = z.enum(['sns', 'twilio'])

/**
 * URL opened or fetched by an RCS message. AWS refuses plain `http:`. `s3:` is
 * refused here because every project shares the same AWS account, and it would
 * let one read objects from the account's buckets.
 */
const rcsUrlSchema = z.url({ protocol: /^https$/, error: 'must be an https URL' }).max(RCS_LIMITS.url)

/**
 * RCS button schema
 */
export const rcsSuggestionSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('openUrl'),
    text: z.string().min(1).max(RCS_LIMITS.suggestionText),
    url: rcsUrlSchema,
  }),
  z.strictObject({
    type: z.literal('dial'),
    text: z.string().min(1).max(RCS_LIMITS.suggestionText),
    phoneNumber: z
      .string()
      .regex(/^\+[1-9]\d{1,14}$/, 'Phone number must be in E.164 format (e.g., +5511999999999)'),
  }),
])

/**
 * RCS overrides schema. Strict, so that a misspelled `sender` or `fallback` is
 * refused instead of silently changing how the message goes out.
 */
export const rcsOverridesSchema = z
  .strictObject({
    sender: z
      .string()
      .regex(RCS_SENDER_NAME_PATTERN, 'RCS sender name must use only a-z, 0-9, "_" and "-" (up to 64 characters)')
      .optional(),
    ttl: z.number().int().min(RCS_LIMITS.ttlMin).max(RCS_LIMITS.ttl).optional(),
    fallback: z
      .union([z.literal(false), z.strictObject({ text: z.string().min(1).max(RCS_LIMITS.fallbackText).optional() })])
      .optional(),
    mediaUrl: rcsUrlSchema.optional(),
    card: z
      .strictObject({
        title: z.string().min(1).max(RCS_LIMITS.cardTitle).optional(),
        description: z.string().min(1).max(RCS_LIMITS.cardDescription).optional(),
        orientation: z.enum(['vertical', 'horizontal']).optional(),
      })
      .optional(),
    suggestions: z.array(rcsSuggestionSchema).min(1).max(RCS_LIMITS.suggestions).optional(),
  })
  .refine((rcs) => !(rcs.card || rcs.mediaUrl) || (rcs.suggestions?.length ?? 0) <= RCS_LIMITS.cardSuggestions, {
    path: ['suggestions'],
    message: `An RCS card accepts at most ${RCS_LIMITS.cardSuggestions} suggestions`,
  })

/**
 * Channel overrides schema
 */
export const channelOverridesSchema = z.object({
  email: z
    .object({
      subject: z.string().optional(),
      provider: emailProviderSchema.optional(),
      replyTo: z.string().email().optional(),
    })
    .optional(),
  slack: z
    .object({
      blocks: z.array(z.any()).optional(),
      username: z.string().optional(),
      iconUrl: httpUrlSchema.optional(),
      iconEmoji: z.string().optional(),
    })
    .optional(),
  sms: z
    .object({
      provider: smsProviderSchema.optional(),
      messageType: smsMessageTypeSchema.optional(),
      senderId: z.string().max(11, 'Sender ID must be 11 characters or less').optional(),
    })
    .optional(),
  whatsapp: z
    .object({
      contentSid: z.string().optional(),
      contentVariables: z.record(z.string(), z.string()).optional(),
      mediaUrl: httpUrlSchema.optional(),
    })
    .optional(),
  push: z
    .object({
      badge: z.number().int().min(0).optional(),
      sound: z.string().optional(),
      data: z.record(z.string(), z.any()).optional(),
      ttl: z.number().int().min(0).optional(),
    })
    .optional(),
  web: z
    .object({
      icon: httpUrlSchema.optional(),
      badge: httpUrlSchema.optional(),
      image: httpUrlSchema.optional(),
      tag: z.string().optional(),
      renotify: z.boolean().optional(),
      requireInteraction: z.boolean().optional(),
      vibrate: z.array(z.number().int().min(0)).optional(),
      actions: z
        .array(
          z.object({
            action: z.string(),
            title: z.string(),
            icon: z.string().optional(),
          })
        )
        .optional(),
      data: z.record(z.string(), z.any()).optional(),
      ttl: z.number().int().min(0).optional(),
      urgency: z.enum(['very-low', 'low', 'normal', 'high']).optional(),
    })
    .optional(),
  telegram: z
    .object({
      parseMode: z.enum(['HTML', 'MarkdownV2']).optional(),
      disableNotification: z.boolean().optional(),
      replyToMessageId: z.number().int().optional(),
    })
    .optional(),
  teams: z
    .object({
      card: z
        .record(z.string(), z.unknown())
        .refine((card) => card.type === 'AdaptiveCard', 'teams.card must be an Adaptive Card (type "AdaptiveCard")')
        .refine(
          (card) => Buffer.byteLength(JSON.stringify(card), 'utf8') <= TEAMS_MAX_PAYLOAD_BYTES,
          `teams.card must be at most ${TEAMS_MAX_PAYLOAD_BYTES} bytes`,
        )
        .optional(),
      cardVersion: z.string().regex(/^1\.\d{1,2}$/, 'teams.cardVersion must look like "1.4"').optional(),
    })
    .optional(),
  rcs: rcsOverridesSchema.optional(),
})

/**
 * Message priority schema
 */
export const messagePrioritySchema = z.enum(['low', 'normal', 'high'])

/**
 * Complete envelope validation schema
 */
export const envelopeSchema = z
  .object({
    idempotencyKey: z.string().min(1, 'Idempotency key is required'),
    sender: senderSchema,
    recipient: z.union([recipientSchema, z.array(recipientSchema).min(1)]),
    channels: z
      .array(channelSchema)
      .min(1, 'At least one channel is required'),
    payload: payloadSchema,
    metadata: z.record(z.string(), z.any()).optional(),
    overrides: channelOverridesSchema.optional(),
    scheduleAt: z.coerce.date().optional(),
    priority: messagePrioritySchema.optional(),
    sensitive: z.boolean().optional(),
    // Not z.coerce.date(): it turns null into 1970, which would silently expire the message
    expiresAt: z
      .union([z.date(), z.iso.datetime({ offset: true }).transform((value) => new Date(value))], {
        error: 'expiresAt must be an ISO 8601 date-time with timezone',
      })
      .optional(),
  })
  .refine((envelope) => !envelope.sensitive || envelope.channels.every((channel) => channel === 'sms' || channel === 'rcs'), {
    // The guarantee depends on each provider's logs and errors, reviewed only for these
    message: 'sensitive messages support only the "sms" and "rcs" channels',
    path: ['sensitive'],
  })
  .refine(
    ({ channels, expiresAt, overrides }) =>
      !channels.includes('rcs') || !expiresAt || !overrides?.rcs?.fallback || overrides.rcs.ttl !== undefined,
    {
      // The SMS goes out when the RCS ttl ends, which by default is the deadline itself
      message: 'overrides.rcs.fallback with expiresAt needs overrides.rcs.ttl, so the SMS can arrive before the deadline',
      path: ['overrides', 'rcs', 'ttl'],
    },
  )
  .refine(
    ({ scheduleAt, expiresAt }) => !scheduleAt || !expiresAt || scheduleAt.getTime() < expiresAt.getTime(),
    { message: 'expiresAt must be after scheduleAt', path: ['expiresAt'] },
  )

/**
 * Validate an envelope against the schema
 * @param envelope - The envelope to validate
 * @returns The validated envelope
 * @throws {z.ZodError} If validation fails
 */
export function validateEnvelope(envelope: unknown): Envelope {
  return envelopeSchema.parse(envelope)
}

/**
 * Safely validate an envelope and return result
 * @param envelope - The envelope to validate
 * @returns Validation result with success status and data/error
 */
export function safeValidateEnvelope(envelope: unknown): {
  success: boolean
  data?: Envelope
  error?: z.ZodError
} {
  const result = envelopeSchema.safeParse(envelope)
  if (result.success) {
    return { success: true, data: result.data }
  }
  return { success: false, error: result.error }
}

/**
 * Validate that a channel is supported
 * @param channel - The channel to validate
 * @returns The validated channel
 * @throws {z.ZodError} If channel is invalid
 */
export function validateChannel(channel: unknown): Channel {
  return channelSchema.parse(channel)
}
