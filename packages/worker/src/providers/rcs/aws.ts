import type {
  Provider,
  Envelope,
  PreparedMessage,
  ProviderResponse,
  MaritacaEvent,
  Logger,
  RcsSender,
  RcsSuggestion,
  SendOptions,
} from '@maritaca/core'
import {
  RCS_LIMITS,
  canRcsSenderFallBack,
  createSyncLogger,
  isFatalErrorCode,
  maskPhone,
  recordMessageSent,
  recordProcessingDuration,
  recordProviderError,
  recordRateLimit,
  resolveRcsSender,
} from '@maritaca/core'
import { createId } from '@paralleldrive/cuid2'
import eumSdk from '@aws-sdk/client-pinpoint-sms-voice-v2'
import type {
  RcsMessageContent,
  RcsSuggestedAction,
  SendRcsMessageCommandInput,
} from '@aws-sdk/client-pinpoint-sms-voice-v2'
import { trace, SpanStatusCode } from '@opentelemetry/api'

const { PinpointSMSVoiceV2Client, SendRcsMessageCommand } = eumSdk

/**
 * AWS RCS provider options
 */
export interface AwsRcsProviderOptions {
  logger?: Logger
  /** AWS region (defaults to AWS_RCS_REGION, then AWS_REGION) */
  region?: string
  /** AWS access key ID (defaults to AWS_RCS_ACCESS_KEY_ID, then AWS_ACCESS_KEY_ID) */
  accessKeyId?: string
  /** AWS secret access key (defaults to AWS_RCS_SECRET_ACCESS_KEY, then AWS_SECRET_ACCESS_KEY) */
  secretAccessKey?: string
}

/** What `prepare` hands to `send`; the sender is only known at send time */
interface PreparedRcs {
  phoneNumbers: string[]
  senderName?: string
  content: RcsMessageContent
  /** SMS sent when RCS does not deliver; undefined when turned off */
  fallbackText?: string
  /** The caller asked for this fallback, so it cannot be skipped silently */
  fallbackRequired: boolean
  ttl?: number
  /** Absolute deadline: neither the RCS nor the fallback SMS may arrive after it */
  expiresAt?: Date
}

interface SendFailure {
  code: string
  message: string
  awsError?: string
  reason?: string
}

const PROVIDER_NAME = 'aws-rcs'

/**
 * AWS exceptions by name. HTTP status is not used to classify them: AWS answers
 * throttling with 400 too, which would look like a permanent error.
 */
const AWS_ERROR_CODES: Record<string, string> = {
  ValidationException: 'RCS_INVALID_REQUEST',
  AccessDeniedException: 'RCS_ACCESS_DENIED',
  UnrecognizedClientException: 'RCS_ACCESS_DENIED',
  InvalidSignatureException: 'RCS_ACCESS_DENIED',
  ResourceNotFoundException: 'RCS_RESOURCE_NOT_FOUND',
  ConflictException: 'RCS_CONFLICT',
  ServiceQuotaExceededException: 'RCS_QUOTA_EXCEEDED',
  ThrottlingException: 'RCS_RATE_LIMITED',
}

const tracer = trace.getTracer('maritaca-aws-rcs-provider')

/** A key pair only when both halves are there, so that pairs are never mixed */
function keyPair(accessKeyId?: string, secretAccessKey?: string) {
  return accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : undefined
}

/** Length in characters, not UTF-16 units, so an emoji counts as one */
function textLength(text: string): number {
  return [...text].length
}

/**
 * RCS provider (AWS End User Messaging)
 *
 * Sends branded messages with `SendRcsMessage`. Senders are registered per
 * project, by name, and reach `send` as `options.credentials`. An unknown name is
 * a fatal error: using another sender would deliver one brand's message under
 * another brand's name.
 *
 * When RCS cannot deliver, AWS sends the SMS in `FallbackConfiguration`. Success
 * here means "accepted by AWS"; delivery arrives later at
 * `POST /webhooks/aws/rcs`.
 *
 * Message content never goes to logs or traces.
 *
 * @see https://docs.aws.amazon.com/sms-voice/latest/userguide/rcs-rich-messaging.html
 */
export class AwsRcsProvider implements Provider {
  channel = 'rcs' as const
  name = PROVIDER_NAME
  private logger: Logger
  private client: InstanceType<typeof PinpointSMSVoiceV2Client> | null = null
  /** Why there is no client; reported by `validate` */
  private configError = 'AWS_RCS_REGION or AWS_REGION is required for the rcs channel'

  constructor(options?: AwsRcsProviderOptions) {
    this.logger = options?.logger ?? createSyncLogger({ serviceName: 'maritaca-aws-rcs-provider' })

    // `||`, not `??`: docker-compose passes unset variables as empty strings
    const region =
      options?.region ||
      process.env.AWS_RCS_REGION ||
      process.env.AWS_REGION ||
      process.env.AWS_DEFAULT_REGION
    if (!region) return

    // RCS can have its own AWS account: an active agent takes over the SMS that
    // the account sends through SNS, and they arrive under the agent's brand.
    const {
      AWS_RCS_ACCESS_KEY_ID: rcsKeyId,
      AWS_RCS_SECRET_ACCESS_KEY: rcsSecret,
      AWS_ACCESS_KEY_ID: sharedKeyId,
      AWS_SECRET_ACCESS_KEY: sharedSecret,
    } = process.env
    const ownKeys = keyPair(options?.accessKeyId, options?.secretAccessKey) ?? keyPair(rcsKeyId, rcsSecret)

    // Half a pair is a mistake. The shared keys may belong to another account, so do not use them instead.
    if (!ownKeys && (rcsKeyId || rcsSecret)) {
      this.configError = 'Set both AWS_RCS_ACCESS_KEY_ID and AWS_RCS_SECRET_ACCESS_KEY, or neither'
      return
    }

    const credentials = ownKeys ?? keyPair(sharedKeyId, sharedSecret)
    this.client = new PinpointSMSVoiceV2Client({ region, ...(credentials ? { credentials } : {}) })
  }

  /**
   * Validate that the envelope can be sent via RCS
   */
  validate(envelope: Envelope): void {
    if (this.phoneNumbers(envelope).length === 0) {
      throw new Error('At least one recipient must have an RCS phone number')
    }
    if (!this.client) {
      throw new Error(this.configError)
    }

    const message = this.buildMessage(envelope).content.Content
    const card = message?.RichCard?.CardContent
    this.checkLength('message text', message?.TextMessage?.Body, RCS_LIMITS.text)
    this.checkLength('card title', card?.Title, RCS_LIMITS.cardTitle)
    this.checkLength('card description', card?.Description, RCS_LIMITS.cardDescription)
  }

  /**
   * Prepare envelope for SendRcsMessage
   */
  prepare(envelope: Envelope): PreparedMessage {
    const phoneNumbers = this.phoneNumbers(envelope)
    if (phoneNumbers.length === 0) {
      throw new Error('No RCS recipients found')
    }

    const rcs = envelope.overrides?.rcs
    const data: PreparedRcs = {
      phoneNumbers,
      senderName: rcs?.sender,
      ...this.buildMessage(envelope),
      fallbackRequired: Boolean(rcs?.fallback),
      ttl: rcs?.ttl,
      ...(envelope.expiresAt && { expiresAt: envelope.expiresAt }),
    }
    return { channel: 'rcs', data }
  }

  /**
   * Send the message to every recipient
   */
  async send(prepared: PreparedMessage, options?: SendOptions): Promise<ProviderResponse> {
    const startTime = Date.now()
    const data = prepared.data as PreparedRcs
    const messageId = options?.messageId

    return tracer.startActiveSpan('aws-rcs.send', async (span) => {
      span.setAttribute('messaging.system', 'aws-end-user-messaging')
      span.setAttribute('messaging.operation', 'send')
      span.setAttribute('messaging.destination.kind', 'rcs')
      span.setAttribute('cloud.provider', 'aws')
      span.setAttribute('recipient_count', data.phoneNumbers.length)
      span.setAttribute('channel', 'rcs')
      if (messageId) span.setAttribute('message.id', messageId)

      const fail = (failure: SendFailure, sender?: string): ProviderResponse => {
        span.setStatus({ code: SpanStatusCode.ERROR, message: failure.code })
        span.setAttribute('error.code', failure.code)
        recordMessageSent('rcs', 'error')
        recordProviderError(PROVIDER_NAME, failure.code)
        recordProcessingDuration('rcs', PROVIDER_NAME, Date.now() - startTime)
        this.logger.warn(
          { provider: PROVIDER_NAME, messageId, sender, code: failure.code, awsError: failure.awsError },
          '💬 [RCS] Message not sent',
        )
        return {
          success: false,
          error: {
            code: failure.code,
            message: failure.message,
            details: { sender, awsError: failure.awsError, reason: failure.reason },
          },
        }
      }

      try {
        const resolved = resolveRcsSender(options?.credentials, data.senderName)
        if (!resolved.ok) return fail(resolved, data.senderName)
        const { name: sender, sender: config } = resolved
        span.setAttribute('rcs.sender', sender)

        const canFallBack = canRcsSenderFallBack(config)
        if (data.fallbackRequired && !canFallBack) {
          return fail(
            {
              code: 'RCS_FALLBACK_UNAVAILABLE',
              message: `RCS sender "${sender}" has no SMS identity to fall back to`,
            },
            sender,
          )
        }
        if (canFallBack && data.fallbackText && textLength(data.fallbackText) > RCS_LIMITS.fallbackText) {
          return fail(
            {
              code: 'RCS_INVALID_REQUEST',
              message:
                `The SMS fallback text has more than ${RCS_LIMITS.fallbackText} characters; ` +
                'set a shorter overrides.rcs.fallback.text, or overrides.rcs.fallback to false',
            },
            sender,
          )
        }

        const { ttl, fallbackInTime } = this.withinDeadline(data)
        const useFallback = canFallBack && data.fallbackText !== undefined && fallbackInTime

        const results = await Promise.allSettled(
          data.phoneNumbers.map((phoneNumber) =>
            this.sendToPhone(phoneNumber, sender, config, { ...data, ttl }, useFallback, messageId),
          ),
        )
        const messageIds = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
        const failures = results.flatMap((r) => (r.status === 'rejected' ? [this.toFailure(r.reason)] : []))
        span.setAttribute('successful', messageIds.length)
        span.setAttribute('failed', failures.length)

        if (messageIds.length === 0) {
          // A transient error, if any, so that BullMQ tries again
          return fail(failures.find((f) => !isFatalErrorCode(f.code)) ?? failures[0], sender)
        }

        span.setStatus({ code: SpanStatusCode.OK })
        recordMessageSent('rcs', 'success')
        recordProcessingDuration('rcs', PROVIDER_NAME, Date.now() - startTime)
        return {
          success: true,
          data: {
            sender,
            sent: messageIds.length,
            failed: failures.length,
            messageIds,
            fallback: useFallback,
            ...(failures.length > 0 ? { errors: failures.map((f) => f.code) } : {}),
          },
          externalId: messageIds[0],
        }
      } finally {
        span.end()
      }
    })
  }

  /**
   * Map provider response to Maritaca events
   */
  mapEvents(response: ProviderResponse, messageId: string): MaritacaEvent[] {
    return [
      {
        id: createId(),
        type: response.success ? 'attempt.succeeded' : 'attempt.failed',
        messageId,
        channel: 'rcs',
        provider: PROVIDER_NAME,
        timestamp: new Date(),
        payload: response.success ? response.data : { error: response.error },
      },
    ]
  }

  /**
   * Fit the send into `expiresAt`. AWS keeps trying RCS for the whole TTL and only
   * then sends the SMS, so a TTL that reaches the deadline would deliver an
   * expired SMS: the fallback is dropped unless the TTL ends before it.
   */
  private withinDeadline({ ttl, expiresAt }: PreparedRcs): { ttl?: number; fallbackInTime: boolean } {
    if (!expiresAt) return { ttl, fallbackInTime: true }
    // In the queue, expiresAt travels as an ISO string
    const remaining = Math.max(1, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000))
    return {
      ttl: Math.min(ttl ?? remaining, remaining, RCS_LIMITS.ttl),
      fallbackInTime: ttl !== undefined && ttl < remaining,
    }
  }

  private phoneNumbers(envelope: Envelope): string[] {
    const recipients = Array.isArray(envelope.recipient) ? envelope.recipient : [envelope.recipient]
    const numbers = recipients.flatMap((r) => (r.rcs?.phoneNumber ? [r.rcs.phoneNumber] : []))
    return [...new Set(numbers)]
  }

  private checkLength(what: string, value: string | undefined, max: number): void {
    const length = value ? textLength(value) : 0
    if (length > max) {
      throw new Error(`RCS ${what} has ${length} characters; the limit is ${max}`)
    }
  }

  /** RCS content and the SMS that replaces it when RCS does not deliver */
  private buildMessage(envelope: Envelope): { content: RcsMessageContent; fallbackText?: string } {
    const { title, text } = envelope.payload
    const rcs = envelope.overrides?.rcs
    const actions = rcs?.suggestions?.map((s) => this.toAction(s))

    let content: RcsMessageContent
    if (rcs?.card || rcs?.mediaUrl) {
      const horizontal = rcs.card?.orientation === 'horizontal'
      content = {
        Content: {
          RichCard: {
            CardOrientation: horizontal ? 'HORIZONTAL' : 'VERTICAL',
            CardContent: {
              Title: rcs.card?.title ?? title,
              Description: rcs.card?.description ?? text,
              // Height only applies to vertical cards; iOS ignores it
              Media: rcs.mediaUrl
                ? { FileUrl: rcs.mediaUrl, ...(horizontal ? {} : { Height: 'TALL' }) }
                : undefined,
              Suggestions: actions,
            },
          },
        },
      }
    } else {
      content = {
        Content: { TextMessage: { Body: title ? `${title}\n\n${text}` : text } },
        Suggestions: actions,
      }
    }

    if (rcs?.fallback === false) return { content }
    return { content, fallbackText: rcs?.fallback?.text ?? this.defaultFallbackText(envelope) }
  }

  /** Same format as the sms channel, plus the button URLs, since SMS has no buttons */
  private defaultFallbackText(envelope: Envelope): string {
    const { title, text } = envelope.payload
    const body = title ? `${title}: ${text}` : text
    const urls = (envelope.overrides?.rcs?.suggestions ?? [])
      .flatMap((s) => (s.type === 'openUrl' ? [s.url] : []))
      .filter((url) => !body.includes(url))
    return [body, ...new Set(urls)].join('\n')
  }

  /** `PostbackData` is required by AWS; replies are not received, so it only identifies the button */
  private toAction(suggestion: RcsSuggestion): RcsSuggestedAction {
    if (suggestion.type === 'openUrl') {
      return { OpenUrl: { Text: suggestion.text, PostbackData: 'openUrl', Url: suggestion.url } }
    }
    return { DialPhone: { Text: suggestion.text, PostbackData: 'dial', PhoneNumber: suggestion.phoneNumber } }
  }

  private async sendToPhone(
    phoneNumber: string,
    senderName: string,
    sender: RcsSender,
    data: PreparedRcs,
    useFallback: boolean,
    messageId: string | undefined,
  ): Promise<string> {
    const input: SendRcsMessageCommandInput = {
      DestinationPhoneNumber: phoneNumber,
      OriginationIdentity: sender.originationIdentity,
      RcsMessageContent: data.content,
      TimeToLive: data.ttl,
      ConfigurationSetName: sender.configurationSet,
      // Comes back in the status events, so the webhook can find the message
      Context: messageId ? { maritacaMessageId: messageId } : undefined,
      FallbackConfiguration:
        useFallback
          ? {
              Channel: 'SMS',
              MessageBody: data.fallbackText,
              OriginationIdentity: sender.fallbackIdentity,
            }
          : undefined,
    }

    const response = await this.client!.send(new SendRcsMessageCommand(input))
    if (!response.MessageId) throw new Error('AWS did not return a message id')

    this.logger.info(
      {
        provider: PROVIDER_NAME,
        messageId,
        sender: senderName,
        to: maskPhone(phoneNumber),
        externalId: response.MessageId,
        fallback: Boolean(input.FallbackConfiguration),
      },
      '💬 [RCS] Message accepted by AWS',
    )
    return response.MessageId
  }

  private toFailure(error: any): SendFailure {
    const awsError = typeof error?.name === 'string' ? error.name : undefined
    const code = (awsError && AWS_ERROR_CODES[awsError]) || 'RCS_PROVIDER_ERROR'
    if (code === 'RCS_RATE_LIMITED') recordRateLimit(PROVIDER_NAME)
    return {
      code,
      // AWS may quote the destination number in the message
      message: String(error?.message ?? 'Failed to send RCS message').replace(/\+?\d{8,15}/g, (n) => maskPhone(n)),
      awsError,
      reason: typeof error?.Reason === 'string' ? error.Reason : undefined,
    }
  }
}
