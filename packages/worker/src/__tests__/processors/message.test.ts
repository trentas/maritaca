import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest'
import { getTableName } from 'drizzle-orm'
import { NodeSDK } from '@opentelemetry/sdk-node'
import { UnrecoverableError } from 'bullmq'
import { createSyncLogger, type Envelope } from '@maritaca/core'

const publish = vi.hoisted(() => vi.fn())
vi.mock('@aws-sdk/client-sns', () => {
  const SNSClient = vi.fn().mockImplementation(function () {
    return { send: publish }
  })
  const PublishCommand = vi.fn().mockImplementation(function (input) {
    return { input }
  })
  const GetSMSAttributesCommand = vi.fn()
  return { SNSClient, PublishCommand, GetSMSAttributesCommand, default: { SNSClient, PublishCommand, GetSMSAttributesCommand } }
})

import { processMessageJob } from '../../processors/message.js'
import { SnsSmsProvider } from '../../providers/sms/sns.js'

const TEXT = 'SENTINEL code 654321'
const PHONE = '+15005550006'
const NOW = Date.parse('2030-01-01T00:00:00Z')

/** Just enough of the Drizzle API for the processor: rows in memory, one message */
function fakeDb(status = 'pending', beforeInsert: () => void = () => {}) {
  const rows: Record<string, any[]> = { messages: [{ id: 'm1', status }], attempts: [], events: [] }
  const db: any = {
    transaction: (fn: (tx: any) => Promise<unknown>) => fn(db),
    insert: (table: any) => ({
      values: async (value: any) => {
        beforeInsert()
        rows[getTableName(table)].push(...[value].flat())
      },
    }),
    update: (table: any) => ({
      set: (value: any) => ({
        // Only the last attempt or the single message is ever updated
        where: async () => void Object.assign(rows[getTableName(table)].at(-1), value),
      }),
    }),
    select: () => ({
      from: (table: any) => ({
        where: () => {
          const result: any = Promise.resolve(rows[getTableName(table)])
          result.for = () => result
          return result
        },
      }),
    }),
  }
  return { db, rows, types: () => rows.events.map((e) => e.type) }
}

const envelope = (extra: Partial<Envelope> = {}): Envelope => ({
  idempotencyKey: 'k',
  sender: {},
  recipient: { sms: { phoneNumber: PHONE } },
  channels: ['sms'],
  payload: { text: TEXT },
  ...extra,
})
// What the worker receives went through JSON in Redis
const job = (env: Envelope) => JSON.parse(JSON.stringify({ messageId: 'm1', channel: 'sms', projectId: 'p', envelope: env }))

describe('processMessageJob', () => {
  const spans: any[] = []
  const sdk = new NodeSDK({
    instrumentations: [],
    metricReaders: [],
    spanProcessors: [
      { onStart() {}, onEnd: (span) => void spans.push(span), forceFlush: async () => {}, shutdown: async () => {} },
    ],
  })
  let logs = ''
  let write: ReturnType<typeof vi.spyOn>
  const logger = createSyncLogger({ level: 'trace' })

  beforeAll(() => {
    sdk.start()
  })
  afterAll(async () => {
    await sdk.shutdown()
  })
  beforeEach(() => {
    vi.stubEnv('AWS_REGION', 'us-east-1')
    vi.stubEnv('SMS_PROVIDER', 'sns')
    vi.stubEnv('INTEGRATION_ENCRYPTION_KEY', '')
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
    spans.length = 0
    publish.mockReset()
    logs = ''
    const stream = (logger as any)[Object.getOwnPropertySymbols(logger).find((s) => String(s) === 'Symbol(pino.stream)')!]
    write = vi.spyOn(stream, 'write').mockImplementation((line: any) => ((logs += line), true))
  })
  afterEach(() => {
    write.mockRestore()
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  /** Everything that outlives the job */
  const traces = (rows: unknown, error?: any) =>
    JSON.stringify([
      rows,
      logs,
      spans.map((s) => [s.name, s.attributes, s.events, s.status]),
      error && [error.message, error.stack],
    ])

  // Provider errors quote what was sent
  const quoting = (extra: object = {}) =>
    Object.assign(new Error(`Invalid parameter: ${PHONE} "${TEXT}"`), { name: 'InvalidParameter', ...extra })

  it('delivers a sensitive message without leaving its content behind', async () => {
    publish.mockResolvedValue({ MessageId: 'sns-1' })
    const { db, rows, types } = fakeDb()
    await processMessageJob(db, job(envelope({ sensitive: true, expiresAt: new Date(NOW + 1000) })), logger)

    expect(publish.mock.calls[0][0].input).toMatchObject({ PhoneNumber: PHONE, Message: TEXT })
    expect(rows.messages[0].status).toBe('delivered')
    expect(types()).toEqual(['attempt.started', 'attempt.succeeded', 'message.delivered'])
    expect(logs).toContain('Message processed successfully')
    expect(spans.map((s) => s.name)).toContain('send')
    expect(traces(rows)).not.toMatch(/SENTINEL|654321|5005550006/)
  })

  it.each([
    ['returned by the provider', 'SNS_SMS_ERROR', () => publish.mockRejectedValue(quoting())],
    ['raised while sending', 'SNS_SMS_ERROR', () => publish.mockImplementation(() => { throw quoting() })],
  ])('keeps the content out of an error %s', async (_name, code, fail) => {
    fail()
    const { db, rows } = fakeDb()
    const error = await processMessageJob(db, job(envelope({ sensitive: true })), logger).catch((e) => e)

    expect(error).toBeInstanceOf(Error)
    expect(rows.messages[0].status).toBe('failed')
    expect(rows.attempts[0].error).toBe(`Provider error: [redacted] (code: ${code})`)
    expect(traces(rows, error)).not.toMatch(/SENTINEL|654321|5005550006/)
  })

  it('keeps the content out of an unexpected error', async () => {
    const spy = vi.spyOn(SnsSmsProvider.prototype, 'send').mockRejectedValue(quoting())
    const { db, rows } = fakeDb()
    const error = await processMessageJob(db, job(envelope({ sensitive: true })), logger).catch((e) => e)
    spy.mockRestore()

    expect(rows.attempts[0].error).toBe('Sensitive message failed (InvalidParameter)')
    expect(traces(rows, error)).not.toMatch(/SENTINEL|654321|5005550006/)
  })

  it('keeps the provider message of a regular message', async () => {
    publish.mockRejectedValue(quoting())
    const { db, rows } = fakeDb()
    await expect(processMessageJob(db, job(envelope()), logger)).rejects.toThrow(TEXT)
    expect(rows.attempts[0].error).toContain(TEXT)
  })

  it('does not call the provider for a job that expired in the queue', async () => {
    const { db, rows, types } = fakeDb()
    await processMessageJob(db, job(envelope({ sensitive: true, expiresAt: new Date(NOW) })), logger)

    expect(publish).not.toHaveBeenCalled()
    expect(rows.messages[0].status).toBe('expired')
    expect(rows.attempts).toEqual([])
    expect(types()).toEqual(['message.expired'])
    expect(traces(rows)).not.toMatch(/SENTINEL|654321|5005550006/)
  })

  it('does not retry past the deadline', async () => {
    publish.mockRejectedValue(new Error('timeout'))
    const { db, rows, types } = fakeDb()
    const data = job(envelope({ expiresAt: new Date(NOW + 1000) }))
    const first = await processMessageJob(db, data, logger).catch((e) => e)
    expect(first).toBeInstanceOf(Error)
    expect(first).not.toBeInstanceOf(UnrecoverableError)

    vi.setSystemTime(NOW + 1000)
    await processMessageJob(db, data, logger)
    expect(publish).toHaveBeenCalledTimes(1)
    expect(rows.messages[0].status).toBe('expired')
    expect(types().at(-1)).toBe('message.expired')
  })

  it('checks the deadline again right before calling the provider', async () => {
    // The database takes two seconds to record the attempt
    const { db, rows } = fakeDb('pending', () => vi.setSystemTime(NOW + 2000))
    await processMessageJob(db, job(envelope({ expiresAt: new Date(NOW + 1000) })), logger)

    expect(publish).not.toHaveBeenCalled()
    expect(rows.attempts).toMatchObject([{ status: 'failed', error: 'Message expired before dispatch' }])
    expect(rows.messages[0].status).toBe('expired')
  })

  it('reports partial delivery when another channel had already delivered or expired', async () => {
    const other = fakeDb('delivered')
    other.rows.attempts.push({ status: 'succeeded' })
    await processMessageJob(other.db, job(envelope({ expiresAt: new Date(NOW) })), logger)
    expect(other.rows.messages[0].status).toBe('partially_delivered')

    publish.mockResolvedValue({ MessageId: 'sns-1' })
    const late = fakeDb('expired')
    await processMessageJob(late.db, job(envelope()), logger)
    expect(late.rows.messages[0].status).toBe('partially_delivered')
  })
})
