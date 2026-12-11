import { describe, it, expect, vi } from 'vitest'
import { IntegrationService } from '../../integrations/service.js'
import { encryptCredentials, decryptCredentials } from '../../integrations/encryption.js'

const KEY = 'test-encryption-key-for-integrations'

/**
 * Banco falso com o encadeamento que `updateCredentials` usa dentro da
 * transação: insert…onConflictDoNothing, select…for('update'), update…set.
 */
function fakeDb(row: Record<string, any> | undefined) {
  const calls = { inserted: undefined as any, conflictTarget: undefined as any, lock: undefined as any, updated: undefined as any }
  const tx = {
    insert: () => ({
      values: (values: any) => {
        calls.inserted = values
        return {
          onConflictDoNothing: async (opts: any) => {
            calls.conflictTarget = opts?.target
          },
        }
      },
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          for: (mode: string) => {
            calls.lock = mode
            return { limit: async () => (row ? [row] : []) }
          },
        }),
      }),
    }),
    update: () => ({
      set: (values: any) => {
        calls.updated = values
        return { where: async () => undefined }
      },
    }),
  }
  const db = { transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)) }
  return { db: db as any, calls }
}

function activeRow(credentials: Record<string, string>, metadata: Record<string, unknown> = {}) {
  return {
    id: 'int_1',
    status: 'active',
    credentials: encryptCredentials(credentials, KEY),
    metadata,
    installedAt: new Date('2026-01-01T00:00:00Z'),
    installedBy: 'someone',
  }
}

describe('IntegrationService.updateCredentials', () => {
  it('locks the row and merges into the current credentials', async () => {
    const { db, calls } = fakeDb(activeRow({ a: 'https://a.test' }, { webhooks: { a: { host: 'a.test' } } }))
    const service = new IntegrationService(db, KEY)

    const result = await service.updateCredentials('p1', 'teams', 'workflows', ({ credentials, metadata }) => ({
      credentials: { ...credentials, b: 'https://b.test' },
      metadata: { ...metadata, touched: true },
    }))

    expect(db.transaction).toHaveBeenCalledTimes(1)
    expect(calls.lock).toBe('update')
    expect(calls.conflictTarget).toHaveLength(3)
    expect(result.credentials).toEqual({ a: 'https://a.test', b: 'https://b.test' })
    expect(decryptCredentials(calls.updated.credentials, KEY)).toEqual(result.credentials)
    expect(calls.updated.status).toBe('active')
    expect(calls.updated.metadata).toEqual({ webhooks: { a: { host: 'a.test' } }, touched: true })
    expect(calls.updated.installedAt).toEqual(new Date('2026-01-01T00:00:00Z'))
    expect(calls.updated.installedBy).toBe('someone')
  })

  it('starts empty when the integration was revoked', async () => {
    const row = { ...activeRow({ old: 'https://old.test' }, { stale: true }), status: 'revoked', installedAt: null }
    const { db, calls } = fakeDb(row)
    const service = new IntegrationService(db, KEY)
    const mutate = vi.fn(({ credentials, metadata }) => ({
      credentials: { ...credentials, a: 'https://a.test' },
      metadata,
    }))

    await service.updateCredentials('p1', 'teams', 'workflows', mutate, 'admin')

    expect(mutate).toHaveBeenCalledWith({ credentials: {}, metadata: {} })
    expect(calls.updated.status).toBe('active')
    expect(calls.updated.installedAt).toBeInstanceOf(Date)
    expect(calls.updated.installedBy).toBe('admin')
    // a linha criada pelo insert nasce revogada, até o update
    expect(calls.inserted).toMatchObject({ projectId: 'p1', channel: 'teams', provider: 'workflows', status: 'revoked' })
  })

  it('revokes the integration when no credentials remain', async () => {
    const { db, calls } = fakeDb(activeRow({ a: 'https://a.test' }))
    const service = new IntegrationService(db, KEY)

    const result = await service.updateCredentials('p1', 'teams', 'workflows', ({ metadata }) => ({
      credentials: {},
      metadata,
    }))

    expect(result.credentials).toEqual({})
    expect(calls.updated.status).toBe('revoked')
  })

  it('fails loudly if the row is missing after the insert', async () => {
    const { db } = fakeDb(undefined)
    const service = new IntegrationService(db, KEY)
    await expect(
      service.updateCredentials('p1', 'teams', 'workflows', (current) => current),
    ).rejects.toThrow('not found after insert')
  })
})
