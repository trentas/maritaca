import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { Envelope } from '@maritaca/core'

const { snsSend, poolSend } = vi.hoisted(() => ({ snsSend: vi.fn(), poolSend: vi.fn() }))

const command = vi.hoisted(() => (name: string) =>
  vi.fn().mockImplementation(function (input) {
    return { name, input }
  }),
)

vi.mock('@aws-sdk/client-sns', () => ({
  default: {
    SNSClient: vi.fn().mockImplementation(function () {
      return { send: snsSend }
    }),
    PublishCommand: command('Publish'),
    GetSMSAttributesCommand: command('GetSMSAttributes'),
  },
}))

vi.mock('@aws-sdk/client-pinpoint-sms-voice-v2', () => ({
  default: {
    PinpointSMSVoiceV2Client: vi.fn().mockImplementation(function () {
      return { send: poolSend }
    }),
    SendTextMessageCommand: command('SendTextMessage'),
    DescribePoolsCommand: command('DescribePools'),
    SendRcsMessageCommand: command('SendRcsMessage'),
  },
}))

import smsVoiceSdk from '@aws-sdk/client-pinpoint-sms-voice-v2'
import { createSmsProvider, SnsSmsProvider } from '../../../providers/sms/index.js'

const PHONE = '+5511999999999'
const POOL = 'pool-a1b2c3d4'
const POOL_ARN = `arn:aws:sms-voice:us-east-1:123456789012:pool/${POOL}`

const envelope = (sms?: NonNullable<Envelope['overrides']>['sms'], phones = [PHONE]): Envelope => ({
  idempotencyKey: 'k',
  sender: { name: 'Acme' },
  recipient: phones.map((phoneNumber) => ({ sms: { phoneNumber } })),
  channels: ['sms'],
  payload: { text: 'Your code is 482913' },
  ...(sms && { overrides: { sms } }),
})

describe('SnsSmsProvider with a pool', () => {
  const originalEnv = process.env
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  const create = (env: Record<string, string> = { AWS_SMS_POOL_ID: POOL }) => {
    Object.assign(process.env, env)
    return new SnsSmsProvider({ logger: logger as any })
  }
  const send = (provider: SnsSmsProvider, env = envelope()) => provider.send(provider.prepare(env), { messageId: 'msg-1' })

  beforeEach(() => {
    vi.clearAllMocks()
    snsSend.mockReset().mockResolvedValue({ MessageId: 'sns-1' })
    poolSend.mockReset().mockResolvedValue({ MessageId: 'pool-msg-1' })
    process.env = { ...originalEnv, AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: 'id', AWS_SECRET_ACCESS_KEY: 'secret' }
    delete process.env.AWS_SMS_POOL_ID
    delete process.env.AWS_SMS_CONFIGURATION_SET
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('sends through the pool and never through SNS', async () => {
    const response = await send(create())

    expect(response).toMatchObject({ success: true, externalId: 'pool-msg-1' })
    expect(poolSend.mock.calls[0][0]).toEqual({
      name: 'SendTextMessage',
      input: {
        DestinationPhoneNumber: PHONE,
        OriginationIdentity: POOL,
        MessageBody: 'Your code is 482913',
        MessageType: 'TRANSACTIONAL',
      },
    })
    expect(snsSend).not.toHaveBeenCalled()
    expect(smsVoiceSdk.PinpointSMSVoiceV2Client).toHaveBeenCalledWith({
      region: 'us-east-1',
      credentials: { accessKeyId: 'id', secretAccessKey: 'secret' },
    })
  })

  it('also applies when the message asks for the sns provider', async () => {
    process.env.AWS_SMS_POOL_ID = POOL
    const provider = createSmsProvider('sns', { logger: logger as any })
    await provider.send(provider.prepare(envelope()))
    expect(poolSend).toHaveBeenCalledOnce()
    expect(snsSend).not.toHaveBeenCalled()
  })

  it.each([['unset', {}], ['empty, as docker-compose sets it', { AWS_SMS_POOL_ID: '', AWS_SMS_CONFIGURATION_SET: '' }]])(
    'keeps using SNS when the pool is %s',
    async (_, env) => {
      expect(await send(create(env))).toMatchObject({ success: true, externalId: 'sns-1' })
      expect(snsSend.mock.calls[0][0].name).toBe('Publish')
      expect(smsVoiceSdk.PinpointSMSVoiceV2Client).not.toHaveBeenCalled()
    },
  )

  it('passes the message type and the configuration set', async () => {
    const provider = create({ AWS_SMS_POOL_ID: POOL_ARN, AWS_SMS_CONFIGURATION_SET: 'sms-events' })
    await send(provider, envelope({ messageType: 'Promotional' }))
    expect(poolSend.mock.calls[0][0].input).toMatchObject({
      OriginationIdentity: POOL_ARN,
      MessageType: 'PROMOTIONAL',
      ConfigurationSetName: 'sms-events',
    })
  })

  it('stays in the pool when the message has a senderId, and warns', async () => {
    await send(create(), envelope({ senderId: 'MyBrand' }))
    expect(poolSend.mock.calls[0][0].input.OriginationIdentity).toBe(POOL)
    expect(logger.warn).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('senderId ignored'))
  })

  it('sends one request per recipient', async () => {
    const response = await send(create(), envelope(undefined, [PHONE, '+5511888888888']))
    expect(poolSend).toHaveBeenCalledTimes(2)
    expect(response.data).toMatchObject({ sent: 2, failed: 0 })
  })

  it.each(['ThrottlingException', 'ResourceNotFoundException'])('reports %s and does not try SNS', async (name) => {
    poolSend.mockRejectedValue(Object.assign(new Error('refused'), { name }))
    expect(await send(create())).toMatchObject({ success: false, error: { code: 'SNS_SMS_ERROR', message: 'refused' } })
    expect(snsSend).not.toHaveBeenCalled()
  })

  it.each(['rcs-a1b2c3d4', '+15551234567', 'MyBrand', POOL_ARN.replace(`pool/${POOL}`, 'rcs-agent/rcs-1')])(
    'refuses %s as a pool',
    async (identity) => {
      const provider = create({ AWS_SMS_POOL_ID: identity })
      await expect(send(provider)).rejects.toThrow('AWS_SMS_POOL_ID')
      expect(await provider.healthCheck()).toMatchObject({ ok: false, error: expect.stringContaining('AWS_SMS_POOL_ID') })
      expect(poolSend).not.toHaveBeenCalled()
      expect(snsSend).not.toHaveBeenCalled()
    },
  )

  it('does not log the full phone number', async () => {
    await send(create())
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain(PHONE)
  })

  describe('healthCheck', () => {
    it('is ok when the pool is active', async () => {
      poolSend.mockResolvedValue({ Pools: [{ Status: 'ACTIVE', SharedRoutesEnabled: true }] })
      expect(await create().healthCheck()).toEqual({
        ok: true,
        details: { region: 'us-east-1', poolId: POOL, sharedRoutes: true },
      })
      expect(poolSend.mock.calls[0][0]).toEqual({ name: 'DescribePools', input: { PoolIds: [POOL] } })
    })

    it.each([
      ['CREATING', [{ Status: 'CREATING' }]],
      ['not found', []],
    ])('is not ok when the pool is %s', async (status, Pools) => {
      poolSend.mockResolvedValue({ Pools })
      expect(await create().healthCheck()).toMatchObject({ ok: false, error: expect.stringContaining(status) })
    })
  })
})
