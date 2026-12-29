import { createSign, generateKeyPairSync } from 'crypto'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import Fastify, { FastifyInstance } from 'fastify'
import { awsRcsWebhookRoutes } from '../../../routes/webhooks/awsRcs.js'
import { createAuthOnRequestHandler } from '../../../middleware/auth.js'
import * as rcsEvents from '../../../services/rcsEvents.js'
import { isSnsUrl, snsStringToSign, type SnsMessage } from '../../../services/snsMessage.js'
import { CAPTURED_RCS_EVENTS } from '../../fixtures/rcsEvents.js'

const TOPIC = 'arn:aws:sns:us-east-1:123456789012:maritaca-rcs'
const CERT_URL = 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-abc.pem'
const SUBSCRIBE_URL = 'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=t'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString()

const EVENT = CAPTURED_RCS_EVENTS.RCS_DELIVERED

function signed(overrides: Partial<SnsMessage> = {}, version: '1' | '2' = '2'): SnsMessage {
  const message: SnsMessage = {
    Type: 'Notification',
    MessageId: 'sns-1',
    TopicArn: TOPIC,
    Message: JSON.stringify(EVENT),
    Timestamp: '2026-12-20T12:00:00.000Z',
    SignatureVersion: version,
    Signature: '',
    SigningCertURL: CERT_URL,
    ...overrides,
  }
  message.Signature = createSign(version === '1' ? 'RSA-SHA1' : 'RSA-SHA256')
    .update(snsStringToSign(message))
    .sign(privateKey, 'base64')
  return message
}

describe('POST /webhooks/aws/rcs', () => {
  let app: FastifyInstance
  const fetchMock = vi.fn()
  const record = vi.spyOn(rcsEvents, 'recordRcsEvent')

  async function buildApp() {
    const instance = Fastify()
    instance.decorate('db', {} as any)
    instance.addHook('onRequest', createAuthOnRequestHandler())
    await instance.register(awsRcsWebhookRoutes, { fetch: fetchMock as unknown as typeof fetch })
    return instance
  }

  beforeEach(async () => {
    process.env.AWS_RCS_EVENTS_TOPIC_ARN = `arn:aws:sns:us-east-1:123456789012:other, ${TOPIC}`
    fetchMock.mockReset().mockImplementation(async () => new Response(PEM))
    record.mockReset().mockResolvedValue('att-1')
    app = await buildApp()
  })

  afterEach(async () => {
    await app.close()
    delete process.env.AWS_RCS_EVENTS_TOPIC_ARN
  })

  // SNS sends JSON as text/plain
  const post = (body: unknown) =>
    app.inject({
      method: 'POST',
      url: '/webhooks/aws/rcs',
      headers: { 'content-type': 'text/plain; charset=UTF-8' },
      payload: typeof body === 'string' ? body : JSON.stringify(body),
    })

  it.each(['1', '2'] as const)('records an event with a valid signature, version %s', async (version) => {
    expect((await post(signed({}, version))).statusCode).toBe(200)
    expect(record).toHaveBeenCalledExactlyOnceWith(
      {},
      {
        externalId: EVENT.messageId,
        messageId: 'msg-delivered',
        via: 'rcs',
        status: 'delivered',
        eventType: 'RCS_DELIVERED',
        awsStatus: 'DELIVERED',
        description: 'Message has been accepted by phone',
        occurredAt: new Date(EVENT.eventTimestamp),
      },
    )
  })

  it('signs the subject when there is one', async () => {
    expect((await post(signed({ Subject: 'RCS' }))).statusCode).toBe(200)
  })

  it('downloads the certificate once', async () => {
    await post(signed())
    await post(signed())
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('answers 200 when the message is not ours', async () => {
    record.mockResolvedValue(null)
    expect((await post(signed())).statusCode).toBe(200)
  })

  it('ignores notifications that are not delivery events', async () => {
    expect((await post(signed({ Message: 'hello' }))).statusCode).toBe(200)
    expect(record).not.toHaveBeenCalled()
  })

  describe('refuses', () => {
    afterEach(() => {
      expect(record).not.toHaveBeenCalled()
    })

    it('a topic outside the allowlist, before downloading anything', async () => {
      expect((await post(signed({ TopicArn: 'arn:aws:sns:us-east-1:999999999999:evil' }))).statusCode).toBe(403)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('a body changed after signing', async () => {
      const message = signed()
      message.Message = message.Message.replace('DELIVERED', 'READ')
      expect((await post(message)).statusCode).toBe(403)
    })

    it('a certificate from another host', async () => {
      expect((await post(signed({ SigningCertURL: 'https://evil.example.com/a.pem' }))).statusCode).toBe(403)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('an SNS URL that is not a certificate', async () => {
      expect((await post(signed({ SigningCertURL: SUBSCRIBE_URL }))).statusCode).toBe(403)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('an unknown signature version', async () => {
      expect((await post({ ...signed(), SignatureVersion: '3' })).statusCode).toBe(403)
    })

    it('a certificate that is not one', async () => {
      fetchMock.mockImplementation(async () => new Response('<html>'))
      expect((await post(signed())).statusCode).toBe(403)
    })

    it.each(['not json', '[]', '{}', JSON.stringify({ ...signed(), Type: 'Other' }), JSON.stringify({ ...signed(), Signature: 1 })])(
      'a body that is not an SNS message: %s',
      async (body) => {
        expect((await post(body)).statusCode).toBe(400)
      },
    )
  })

  it('asks SNS to retry (503) when the certificate cannot be downloaded', async () => {
    fetchMock.mockImplementation(async () => new Response('', { status: 500 }))
    expect((await post(signed())).statusCode).toBe(503)
  })

  it('answers 503 when no topic is configured', async () => {
    await app.close()
    delete process.env.AWS_RCS_EVENTS_TOPIC_ARN
    app = await buildApp()
    expect((await post(signed())).statusCode).toBe(503)
  })

  describe('subscription', () => {
    const confirmation = (SubscribeURL: string, extra: Partial<SnsMessage> = {}) =>
      signed({ Type: 'SubscriptionConfirmation', Token: 't', SubscribeURL, ...extra })

    it('is confirmed for an allowed topic', async () => {
      expect((await post(confirmation(SUBSCRIBE_URL))).statusCode).toBe(200)
      expect(fetchMock).toHaveBeenLastCalledWith(SUBSCRIBE_URL, expect.anything())
    })

    it('never visits a URL outside SNS', async () => {
      expect((await post(confirmation('https://evil.example.com/'))).statusCode).toBe(503)
      expect(fetchMock).toHaveBeenCalledTimes(1) // the certificate
    })

    it('is not confirmed for another topic', async () => {
      const other = 'arn:aws:sns:us-east-1:999999999999:evil'
      expect((await post(confirmation(SUBSCRIBE_URL, { TopicArn: other }))).statusCode).toBe(403)
      expect(fetchMock).not.toHaveBeenCalled()
    })
  })
})

describe('isSnsUrl', () => {
  it.each([CERT_URL, 'https://sns.cn-north-1.amazonaws.com.cn/a.pem'])('accepts %s', (url) => {
    expect(isSnsUrl(url)).toBe(true)
  })

  it.each([
    'http://sns.us-east-1.amazonaws.com/a.pem',
    'https://sns.us-east-1.amazonaws.com:8443/a.pem',
    'https://sns.us-east-1.amazonaws.com.evil.com/a.pem',
    'https://sns.us-east-1.amazonaws.com@evil.com/a.pem',
    'https://bucket.s3.amazonaws.com/a.pem',
    'nonsense',
  ])('refuses %s', (url) => {
    expect(isSnsUrl(url)).toBe(false)
  })
})

describe('parseRcsEvent', () => {
  const parse = (overrides: object) => rcsEvents.parseRcsEvent(JSON.stringify({ ...EVENT, ...overrides }))
  const sms = { eventType: 'TEXT_DELIVERED', originationPhoneNumber: '+15551234567' }

  it.each([
    ['RCS_DELIVERED', 'delivered', 'msg-delivered'],
    ['RCS_READ', 'read', 'msg-delivered'],
    ['RCS_TTL_EXPIRED', 'failed', 'msg-expired'],
  ] as const)('reads the event captured from AWS: %s → %s', (type, status, messageId) => {
    const captured = CAPTURED_RCS_EVENTS[type]
    expect(rcsEvents.parseRcsEvent(JSON.stringify(captured))).toEqual({
      externalId: captured.messageId,
      messageId,
      via: 'rcs',
      status,
      eventType: type,
      awsStatus: captured.messageStatus,
      description: captured.messageStatusDescription,
      occurredAt: new Date(captured.eventTimestamp),
    })
  })

  // Not captured yet: these follow the AWS documentation

  it.each([
    [{ messageStatus: 'PENDING' }, 'sent'],
    [{ eventType: 'RCS_READ', messageStatus: 'READ' }, 'read'],
    [{ messageStatus: 'UNDELIVERABLE' }, 'failed'],
    [{ messageStatus: 'REJECTED' }, 'failed'],
    [{ eventType: 'RCS_TTL_EXPIRATION_REVOKED', messageStatus: undefined }, 'failed'],
    [{ messageStatus: 'TTL_EXPIRATION_REVOKE_FAILED' }, undefined],
    [{ messageStatus: 'UNKNOWN' }, undefined],
    [{ messageStatus: 'ADDED_BY_AWS_LATER' }, undefined],
    [{ ...sms, messageStatus: 'QUEUED' }, 'fallback_sent'],
    // Accepted by the carrier, not delivered
    [{ ...sms, messageStatus: 'SUCCESSFUL' }, 'fallback_sent'],
    [{ ...sms, messageStatus: 'DELIVERED' }, 'fallback_delivered'],
    // Announces the SMS, whatever became of the RCS message
    [{ eventType: 'RCS_FALLEN_BACK_TO_SMS', messageStatus: 'UNDELIVERABLE' }, 'fallback_sent'],
    [{ eventType: 'RCS_FALLEN_BACK_TO_SMS', messageStatus: undefined }, 'fallback_sent'],
    [{ ...sms, messageStatus: 'CARRIER_BLOCKED' }, 'fallback_failed'],
    // A text sent over RCS keeps the TEXT_ prefix; the origination tells them apart
    [{ eventType: 'TEXT_DELIVERED' }, 'delivered'],
    [{ originationPhoneNumber: undefined }, 'delivered'],
  ])('%j → %s', (event, status) => {
    expect(parse(event)?.status).toBe(status)
  })

  it('survives a missing context and a bad timestamp', () => {
    expect(parse({ context: null, eventTimestamp: Number.MAX_VALUE })).toMatchObject({ messageId: undefined })
    expect(parse({ eventTimestamp: 'x' })?.occurredAt).toBeInstanceOf(Date)
  })

  it.each(['nope', 'null', '{}', '{"eventType":"VOICE_COMPLETED","messageId":"1"}', '{"messageBody":"hi"}'])(
    'returns null for %s',
    (body) => {
      expect(rcsEvents.parseRcsEvent(body)).toBeNull()
    },
  )
})
