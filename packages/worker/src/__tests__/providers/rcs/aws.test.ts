import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { Envelope } from '@maritaca/core'
import { isFatalProviderError, serializeRcsSender, validateEnvelope } from '@maritaca/core'

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }))

vi.mock('@aws-sdk/client-pinpoint-sms-voice-v2', () => {
  const PinpointSMSVoiceV2Client = vi.fn().mockImplementation(function () {
    return { send: mockSend }
  })
  const SendRcsMessageCommand = vi.fn().mockImplementation(function (input) {
    return { input }
  })
  return { default: { PinpointSMSVoiceV2Client, SendRcsMessageCommand } }
})

import eumSdk from '@aws-sdk/client-pinpoint-sms-voice-v2'
import { AwsRcsProvider } from '../../../providers/rcs/aws.js'
import { createRcsProvider } from '../../../providers/rcs/index.js'
import { providerRegistry } from '../../../providers/registry.js'

const PHONE = '+5511999999999'
const OTHER_PHONE = '+5511888888888'
const SECRET_TEXT = 'Your code is 482913'

const credentials = {
  login: serializeRcsSender({
    provider: 'aws',
    originationIdentity: 'rcs-login',
    fallbackIdentity: '+15551234567',
    configurationSet: 'maritaca',
  }),
}
const noFallback = { login: serializeRcsSender({ provider: 'aws', originationIdentity: 'rcs-login' }) }
const twoSenders = {
  ...credentials,
  notices: serializeRcsSender({ provider: 'aws', originationIdentity: 'pool-notices' }),
}

function envelope(rcs?: NonNullable<Envelope['overrides']>['rcs'], extra: Partial<Envelope> = {}): Envelope {
  return validateEnvelope({
    idempotencyKey: 'k',
    sender: {},
    channels: ['rcs'],
    recipient: { rcs: { phoneNumber: PHONE } },
    payload: { text: SECRET_TEXT },
    ...(rcs ? { overrides: { rcs } } : {}),
    ...extra,
  })
}

function awsError(name: string, message = name, extra: object = {}) {
  return Object.assign(new Error(message), { name, $metadata: { httpStatusCode: 400 }, ...extra })
}

describe('AwsRcsProvider', () => {
  const originalEnv = process.env
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  let provider: AwsRcsProvider

  beforeEach(() => {
    vi.clearAllMocks()
    mockSend.mockReset().mockResolvedValue({ MessageId: 'aws-1' })
    process.env = { ...originalEnv, AWS_REGION: 'us-east-1' }
    for (const name of ['REGION', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY']) delete process.env[`AWS_RCS_${name}`]
    delete process.env.AWS_ACCESS_KEY_ID
    delete process.env.AWS_SECRET_ACCESS_KEY
    provider = new AwsRcsProvider({ logger: logger as any })
  })

  afterEach(() => {
    process.env = originalEnv
    providerRegistry.clear()
  })

  const send = (env: Envelope, creds: Record<string, string> | null = credentials) =>
    provider.send(provider.prepare(env), { messageId: 'msg-1', credentials: creds })
  const sentInput = (call = 0) => mockSend.mock.calls[call][0].input

  it('is what the registry returns for the rcs channel', () => {
    expect(createRcsProvider()).toBeInstanceOf(AwsRcsProvider)
    expect(providerRegistry.getProvider('rcs')).toBeInstanceOf(AwsRcsProvider)
  })

  describe('configuration', () => {
    const lastConfig = () => vi.mocked(eumSdk.PinpointSMSVoiceV2Client).mock.lastCall?.[0]

    it('prefers AWS_RCS_REGION and passes explicit keys', () => {
      process.env.AWS_RCS_REGION = 'us-west-2'
      new AwsRcsProvider({ logger: logger as any, accessKeyId: 'id', secretAccessKey: 'secret' })
      expect(lastConfig()).toEqual({
        region: 'us-west-2',
        credentials: { accessKeyId: 'id', secretAccessKey: 'secret' },
      })
    })

    it('ignores empty variables, as docker-compose sets them', () => {
      process.env.AWS_RCS_REGION = ''
      new AwsRcsProvider({ logger: logger as any })
      expect(lastConfig()).toMatchObject({ region: 'us-east-1' })
    })

    describe('credentials', () => {
      const shared = { AWS_ACCESS_KEY_ID: 'shared-id', AWS_SECRET_ACCESS_KEY: 'shared-secret' }
      const own = { AWS_RCS_ACCESS_KEY_ID: 'rcs-id', AWS_RCS_SECRET_ACCESS_KEY: 'rcs-secret' }
      const create = (env: Record<string, string>, options = {}) => {
        Object.assign(process.env, env)
        vi.mocked(eumSdk.PinpointSMSVoiceV2Client).mockClear()
        return new AwsRcsProvider({ logger: logger as any, ...options })
      }

      it('uses the RCS keys instead of the shared ones', () => {
        create({ ...shared, ...own })
        expect(lastConfig()).toEqual({
          region: 'us-east-1',
          credentials: { accessKeyId: 'rcs-id', secretAccessKey: 'rcs-secret' },
        })
      })

      it('keeps using the shared keys when the RCS ones are unset or empty', () => {
        const credentials = { accessKeyId: 'shared-id', secretAccessKey: 'shared-secret' }
        create(shared)
        expect(lastConfig()).toMatchObject({ credentials })
        create({ ...shared, AWS_RCS_ACCESS_KEY_ID: '', AWS_RCS_SECRET_ACCESS_KEY: '' })
        expect(lastConfig()).toMatchObject({ credentials })
      })

      it('leaves the credentials to the AWS SDK when there are no keys', () => {
        create({})
        expect(lastConfig()).toEqual({ region: 'us-east-1' })
      })

      it('lets explicit options win', () => {
        create({ ...shared, ...own }, { accessKeyId: 'id', secretAccessKey: 'secret' })
        expect(lastConfig()).toMatchObject({ credentials: { accessKeyId: 'id', secretAccessKey: 'secret' } })
      })

      it.each(['AWS_RCS_ACCESS_KEY_ID', 'AWS_RCS_SECRET_ACCESS_KEY'] as const)(
        'refuses %s alone instead of using the shared keys',
        (name) => {
          const incomplete = create({ ...shared, [name]: own[name] })
          expect(eumSdk.PinpointSMSVoiceV2Client).not.toHaveBeenCalled()
          expect(() => incomplete.validate(envelope())).toThrow('Set both AWS_RCS_ACCESS_KEY_ID')
          // The message is stored and logged, so it must not carry the key
          expect(() => incomplete.validate(envelope())).not.toThrow(own[name])
        },
      )
    })

    it('fails validation without a region', () => {
      delete process.env.AWS_REGION
      delete process.env.AWS_DEFAULT_REGION
      expect(() => new AwsRcsProvider({ logger: logger as any }).validate(envelope())).toThrow('AWS_REGION')
    })
  })

  describe('validate', () => {
    it('accepts a message with an RCS recipient', () => {
      expect(() => provider.validate(envelope())).not.toThrow()
    })

    it('needs an RCS recipient', () => {
      const env = envelope(undefined, { recipient: { sms: { phoneNumber: PHONE } } })
      expect(() => provider.validate(env)).toThrow('RCS phone number')
      expect(() => provider.prepare(env)).toThrow('No RCS recipients')
    })

    it.each([
      ['message text', undefined, { text: 'a'.repeat(3073) }],
      ['card title', { card: {} }, { title: 'a'.repeat(201), text: 'x' }],
      ['card description', { card: {} }, { text: 'a'.repeat(2001) }],
    ])('refuses a %s over the limit', (what, rcs, payload) => {
      expect(() => provider.validate(envelope(rcs, { payload }))).toThrow(what)
    })

    it('counts an emoji as one character', () => {
      expect(() => provider.validate(envelope(undefined, { payload: { text: '🎉'.repeat(3072) } }))).not.toThrow()
    })
  })

  describe('content', () => {
    it('sends text, with the title on top', async () => {
      await send(envelope(undefined, { payload: { title: 'Acme', text: 'Hello' } }))
      expect(sentInput()).toEqual({
        DestinationPhoneNumber: PHONE,
        OriginationIdentity: 'rcs-login',
        RcsMessageContent: { Content: { TextMessage: { Body: 'Acme\n\nHello' } }, Suggestions: undefined },
        TimeToLive: undefined,
        ConfigurationSetName: 'maritaca',
        Context: { maritacaMessageId: 'msg-1' },
        FallbackConfiguration: { Channel: 'SMS', MessageBody: 'Acme: Hello', OriginationIdentity: '+15551234567' },
      })
    })

    it('turns media into a card that keeps the text', async () => {
      const mediaUrl = 'https://example.com/a.png'
      await send(envelope({ mediaUrl }, { payload: { title: 'Shipped', text: 'On its way' } }))
      expect(sentInput().RcsMessageContent.Content).toEqual({
        RichCard: {
          CardOrientation: 'VERTICAL',
          CardContent: {
            Title: 'Shipped',
            Description: 'On its way',
            Media: { FileUrl: mediaUrl, Height: 'TALL' },
            Suggestions: undefined,
          },
        },
      })
    })

    it('uses the card overrides, with buttons inside the card', async () => {
      await send(
        envelope({
          card: { title: 'T', description: 'D', orientation: 'horizontal' },
          mediaUrl: 'https://example.com/a.png',
          suggestions: [
            { type: 'openUrl', text: 'Open', url: 'https://example.com' },
            { type: 'dial', text: 'Call', phoneNumber: '+551130000000' },
          ],
        }),
      )
      const content = sentInput().RcsMessageContent
      expect(content.Suggestions).toBeUndefined()
      expect(content.Content.RichCard).toEqual({
        CardOrientation: 'HORIZONTAL',
        CardContent: {
          Title: 'T',
          Description: 'D',
          Media: { FileUrl: 'https://example.com/a.png' },
          Suggestions: [
            { OpenUrl: { Text: 'Open', PostbackData: 'openUrl', Url: 'https://example.com' } },
            { DialPhone: { Text: 'Call', PostbackData: 'dial', PhoneNumber: '+551130000000' } },
          ],
        },
      })
    })

    it('passes the ttl', async () => {
      await send(envelope({ ttl: 45 }))
      expect(sentInput().TimeToLive).toBe(45)
    })
  })

  describe('SMS fallback', () => {
    it('adds button URLs that are not in the text yet', async () => {
      await send(
        envelope(
          {
            suggestions: [
              { type: 'openUrl', text: 'Open', url: 'https://example.com/a' },
              { type: 'openUrl', text: 'Again', url: 'https://example.com/a' },
              { type: 'openUrl', text: 'Other', url: 'https://example.com/b' },
            ],
          },
          { payload: { text: 'See https://example.com/b' } },
        ),
      )
      expect(sentInput().FallbackConfiguration.MessageBody).toBe('See https://example.com/b\nhttps://example.com/a')
    })

    it('uses the given text', async () => {
      await send(envelope({ fallback: { text: 'short' } }))
      expect(sentInput().FallbackConfiguration.MessageBody).toBe('short')
    })

    it('can be turned off', async () => {
      const response = await send(envelope({ fallback: false }))
      expect(sentInput().FallbackConfiguration).toBeUndefined()
      expect(response.data?.fallback).toBe(false)
    })

    it('lets a pool choose the number', async () => {
      await send(envelope({ sender: 'notices' }), twoSenders)
      expect(sentInput().FallbackConfiguration).toEqual({
        Channel: 'SMS',
        MessageBody: SECRET_TEXT,
        OriginationIdentity: undefined,
      })
    })

    it('is skipped when the sender has no SMS identity', async () => {
      const response = await send(envelope(), noFallback)
      expect(response).toMatchObject({ success: true, data: { fallback: false } })
      expect(sentInput().FallbackConfiguration).toBeUndefined()
    })

    it('fails when it was asked for and the sender has no SMS identity', async () => {
      const response = await send(envelope({ fallback: { text: 'short' } }), noFallback)
      expect(response.error?.code).toBe('RCS_FALLBACK_UNAVAILABLE')
      expect(isFatalProviderError(response.error)).toBe(true)
      expect(mockSend).not.toHaveBeenCalled()
    })

    it('refuses a generated text over the SMS limit, only when there is a fallback', async () => {
      const long = { payload: { text: 'a'.repeat(1601) } }
      const response = await send(envelope(undefined, long))
      expect(response.error?.code).toBe('RCS_INVALID_REQUEST')
      expect(mockSend).not.toHaveBeenCalled()

      expect((await send(envelope({ fallback: false }, long))).success).toBe(true)
      expect((await send(envelope(undefined, long), noFallback)).success).toBe(true)
    })
  })

  describe('deadline (expiresAt)', () => {
    const NOW = Date.parse('2030-01-01T00:00:00Z')
    const inSeconds = (seconds: number) => ({ expiresAt: new Date(NOW + seconds * 1000) })
    beforeEach(() => {
      vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('stops RCS at the deadline and sends no SMS after it', async () => {
      const result = await send(envelope(undefined, inSeconds(300)))
      expect(sentInput().TimeToLive).toBe(300)
      expect(sentInput().FallbackConfiguration).toBeUndefined()
      expect(result.data).toMatchObject({ fallback: false })
    })

    it('keeps the SMS when the ttl ends before the deadline', async () => {
      const result = await send(envelope({ ttl: 60 }, inSeconds(300)))
      expect(sentInput().TimeToLive).toBe(60)
      expect(sentInput().FallbackConfiguration).toMatchObject({ MessageBody: SECRET_TEXT })
      expect(result.data).toMatchObject({ fallback: true })
    })

    it('drops the SMS on a late retry, even when it was asked for', async () => {
      const prepared = provider.prepare(envelope({ ttl: 60, fallback: {} }, inSeconds(300)))
      vi.setSystemTime(NOW + 250_500)
      await provider.send(prepared, { messageId: 'msg-1', credentials })
      expect(sentInput().TimeToLive).toBe(49)
      expect(sentInput().FallbackConfiguration).toBeUndefined()
    })

    it('reads the deadline as the ISO string stored in the queue', async () => {
      await send(JSON.parse(JSON.stringify(envelope({ ttl: 600 }, inSeconds(300)))))
      expect(sentInput().TimeToLive).toBe(300)
    })

    it('stays within what AWS accepts', async () => {
      await send(envelope(undefined, inSeconds(0.4)))
      await send(envelope(undefined, inSeconds(400_000)))
      expect(sentInput(0).TimeToLive).toBe(1)
      expect(sentInput(1).TimeToLive).toBe(172800)
    })
  })

  describe('senders', () => {
    it.each([
      ['an unknown name', 'ghost', credentials, 'RCS_SENDER_NOT_FOUND'],
      ['no name with several senders', undefined, twoSenders, 'RCS_SENDER_REQUIRED'],
      ['no senders', undefined, null, 'RCS_SENDER_NOT_FOUND'],
    ])('does not send with %s', async (_case, sender, creds, code) => {
      const response = await send(envelope(sender ? { sender } : undefined), creds)
      expect(response).toMatchObject({ success: false, error: { code } })
      expect(isFatalProviderError(response.error)).toBe(true)
      expect(mockSend).not.toHaveBeenCalled()
    })
  })

  describe('results', () => {
    const recipient = [{ rcs: { phoneNumber: PHONE } }, { rcs: { phoneNumber: OTHER_PHONE } }]

    it('returns the AWS id', async () => {
      expect(await send(envelope())).toEqual({
        success: true,
        externalId: 'aws-1',
        data: { sender: 'login', sent: 1, failed: 0, messageIds: ['aws-1'], fallback: true },
      })
    })

    it('sends once per number', async () => {
      await send(envelope(undefined, { recipient: [recipient[0], recipient[0], recipient[1]] }))
      expect(mockSend).toHaveBeenCalledTimes(2)
    })

    it('reports a partial failure', async () => {
      mockSend.mockResolvedValueOnce({ MessageId: 'aws-1' }).mockRejectedValueOnce(awsError('ConflictException'))
      const response = await send(envelope(undefined, { recipient }))
      expect(response).toMatchObject({ success: true, data: { sent: 1, failed: 1, errors: ['RCS_CONFLICT'] } })
    })

    it('returns a transient error over a fatal one, so that the job is retried', async () => {
      mockSend.mockRejectedValueOnce(awsError('ValidationException')).mockRejectedValueOnce(awsError('ThrottlingException'))
      const response = await send(envelope(undefined, { recipient }))
      expect(response.error?.code).toBe('RCS_RATE_LIMITED')
    })

    it.each([
      ['ValidationException', 'RCS_INVALID_REQUEST', true],
      ['AccessDeniedException', 'RCS_ACCESS_DENIED', true],
      ['ResourceNotFoundException', 'RCS_RESOURCE_NOT_FOUND', true],
      ['ConflictException', 'RCS_CONFLICT', true],
      ['ServiceQuotaExceededException', 'RCS_QUOTA_EXCEEDED', true],
      ['ThrottlingException', 'RCS_RATE_LIMITED', false],
      ['InternalServerException', 'RCS_PROVIDER_ERROR', false],
      ['TimeoutError', 'RCS_PROVIDER_ERROR', false],
    ])('maps %s to %s (fatal: %s)', async (name, code, fatal) => {
      mockSend.mockRejectedValue(awsError(name, name, { Reason: 'SOME_REASON' }))
      const response = await send(envelope())
      expect(response.error).toMatchObject({ code, details: { sender: 'login', awsError: name, reason: 'SOME_REASON' } })
      expect(isFatalProviderError(response.error)).toBe(fatal)
    })

    it('treats an answer without an id as an error', async () => {
      mockSend.mockResolvedValue({})
      expect((await send(envelope())).error?.code).toBe('RCS_PROVIDER_ERROR')
    })

    it('never exposes the text or the full number', async () => {
      await send(envelope())
      mockSend.mockRejectedValue(awsError('ValidationException', `Invalid destination ${PHONE}`))
      const failed = await send(envelope())
      const output = JSON.stringify([logger.info.mock.calls, logger.warn.mock.calls, failed])
      expect(output).not.toContain('482913')
      expect(output).not.toContain(PHONE)
      expect(output).not.toContain(PHONE.slice(1))
    })
  })

  it('maps responses to events', () => {
    expect(provider.mapEvents({ success: true, data: { sent: 1 } }, 'm')[0]).toMatchObject({
      type: 'attempt.succeeded',
      messageId: 'm',
      channel: 'rcs',
      provider: 'aws-rcs',
      payload: { sent: 1 },
    })
    const error = { code: 'RCS_CONFLICT', message: 'x' }
    expect(provider.mapEvents({ success: false, error }, 'm')[0]).toMatchObject({
      type: 'attempt.failed',
      payload: { error },
    })
  })
})
