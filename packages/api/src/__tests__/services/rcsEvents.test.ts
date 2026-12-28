import { describe, it, expect } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { DbClient } from '@maritaca/core'
import { recordRcsEvent, type RcsEvent } from '../../services/rcsEvents.js'
import { getMessage } from '../../services/message.js'

/** Database that answers each SELECT with the next rows and keeps what is written */
function fakeDb(...selects: unknown[][]) {
  const inserted: any[] = []
  const updated: Array<{ set: any; where: { sql: string; params: unknown[] } }> = []
  const select = () => {
    const rows = selects.shift() ?? []
    const query: any = {
      from: () => query,
      innerJoin: () => query,
      where: () => query,
      orderBy: () => query,
      limit: () => query,
      then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
    }
    return query
  }
  const db: any = {
    select,
    insert: () => ({
      values: (row: unknown) => ({ onConflictDoNothing: async () => void inserted.push(row) }),
    }),
    update: () => ({
      set: (set: unknown) => ({
        where: async (where: any) => void updated.push({ set, where: new PgDialect().sqlToQuery(where) }),
      }),
    }),
    transaction: (run: (tx: unknown) => Promise<unknown>) => run(db),
  }
  return { db: db as DbClient, inserted, updated }
}

const event: RcsEvent = {
  externalId: 'aws-1',
  messageId: 'msg-1',
  via: 'rcs',
  status: 'delivered',
  eventType: 'RCS_DELIVERED',
  awsStatus: 'DELIVERED',
  description: 'ok',
  occurredAt: new Date('2026-12-20T12:00:00Z'),
}
const attempt = { id: 'att-1', messageId: 'msg-1' }
const withRecipients = (recipient: unknown) => ({ ...attempt, envelope: { recipient } })
const one = { rcs: { phoneNumber: '+5511999999999' } }
const two = { rcs: { phoneNumber: '+5511888888888' } }

describe('recordRcsEvent', () => {
  it('stores the event and moves the attempt forward only', async () => {
    const { db, inserted, updated } = fakeDb([attempt])
    expect(await recordRcsEvent(db, event)).toBe('att-1')

    expect(inserted).toEqual([
      {
        id: expect.stringMatching(/^[0-9a-f]{32}$/),
        messageId: 'msg-1',
        type: 'attempt.status',
        channel: 'rcs',
        provider: 'aws-rcs',
        payload: {
          status: 'delivered',
          via: 'rcs',
          externalId: 'aws-1',
          eventType: 'RCS_DELIVERED',
          awsStatus: 'DELIVERED',
          description: 'ok',
        },
        createdAt: event.occurredAt,
      },
    ])
    expect(updated).toHaveLength(1)
    expect(updated[0].set).toEqual({ providerLastEvent: 'delivered' })
    expect(updated[0].where.sql).toContain('"provider_last_event" is null')
    expect(updated[0].where.params).toEqual([
      'att-1',
      'sent',
      'failed',
      'fallback_sent',
      'fallback_failed',
      'fallback_delivered',
    ])
  })

  it('gives a repeated event the same id, and other events their own', async () => {
    const idOf = async (changes: Partial<RcsEvent>) => {
      const { db, inserted } = fakeDb([attempt])
      await recordRcsEvent(db, { ...event, ...changes })
      return inserted[0].id
    }
    const id = await idOf({})
    expect(await idOf({ occurredAt: new Date() })).toBe(id)
    const others = await Promise.all([
      idOf({ externalId: 'aws-2' }),
      idOf({ via: 'sms' }),
      idOf({ awsStatus: 'READ' }),
      idOf({ eventType: 'RCS_READ' }),
    ])
    expect(new Set([id, ...others]).size).toBe(5)
  })

  it('stores an event of unknown outcome without touching the attempt', async () => {
    const { db, inserted, updated } = fakeDb([attempt])
    await recordRcsEvent(db, { ...event, status: undefined, awsStatus: 'UNKNOWN' })
    expect(inserted[0].payload.status).toBe('unknown')
    expect(updated).toEqual([])
  })

  it.each([
    ['an object', one, 1],
    ['a list with one recipient', [one], 1],
    ['a list with several', [one, two], 0],
  ])('found by context, updates the attempt only when it has one recipient: %s', async (_case, recipient, updates) => {
    const { db, inserted, updated } = fakeDb([], [withRecipients(recipient)])
    expect(await recordRcsEvent(db, { ...event, externalId: 'aws-other' })).toBe('att-1')
    expect(inserted).toHaveLength(1)
    expect(updated).toHaveLength(updates)
  })

  it.each([undefined, 'msg-unknown'])('writes nothing when the message is not ours (context: %s)', async (messageId) => {
    const { db, inserted, updated } = fakeDb()
    expect(await recordRcsEvent(db, { ...event, messageId })).toBeNull()
    expect([...inserted, ...updated]).toEqual([])
  })
})

describe('getMessage providerStatus.rcs', () => {
  const rcs = { id: 'a1', channel: 'rcs', provider: 'aws-rcs', status: 'succeeded', externalId: 'aws-1' }
  const resend = { id: 'a2', channel: 'email', provider: 'resend', status: 'succeeded', externalId: 're-1' }
  const statusOf = async (...attempts: object[]) => {
    const { db } = fakeDb([{ id: 'msg-1', status: 'delivered', envelope: {} }], [], attempts)
    return (await getMessage({ db, messageId: 'msg-1', projectId: 'p' } as any))?.providerStatus
  }

  it('is the last event, or sent before the first one', async () => {
    expect(await statusOf({ ...rcs, providerLastEvent: 'read' })).toEqual({ rcs: { aws: { last_event: 'read' } } })
    expect(await statusOf(rcs)).toEqual({ rcs: { aws: { last_event: 'sent' } } })
  })

  it('skips attempts that AWS did not accept', async () => {
    const failed = { ...rcs, status: 'failed', externalId: null }
    expect(await statusOf(failed)).toEqual({})
    expect(await statusOf(failed, rcs)).toEqual({ rcs: { aws: { last_event: 'sent' } } })
  })

  it('comes along with the e-mail status', async () => {
    expect(await statusOf(resend, rcs)).toEqual({
      email: { resend: { last_event: 'sent' } },
      rcs: { aws: { last_event: 'sent' } },
    })
  })
})
