import { afterEach, describe, expect, it, vi } from 'vitest'
import { scheduleMaintenanceJobs } from '../../queues/maintenance.js'
import { processMaintenanceJob } from '../../processors/maintenance.js'

const queue = (existing: { name: string; key: string }[] = []) => ({
  getRepeatableJobs: vi.fn().mockResolvedValue(existing),
  removeRepeatableByKey: vi.fn(),
  add: vi.fn(),
})
const names = (q: ReturnType<typeof queue>) => q.add.mock.calls.map(([name]) => name)

describe('sensitive retention', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it.each([undefined, ''])('is off when SENSITIVE_RETENTION_DAYS is %j, and drops an old schedule', async (value) => {
    vi.stubEnv('SENSITIVE_RETENTION_DAYS', value)
    const q = queue([{ name: 'sensitive-retention', key: 'old' }])
    await scheduleMaintenanceJobs(q as any)
    expect(names(q)).toEqual(['partition-maintenance'])
    expect(q.removeRepeatableByKey).toHaveBeenCalledWith('old')
  })

  it('schedules a daily job with the configured days', async () => {
    vi.stubEnv('SENSITIVE_RETENTION_DAYS', '90')
    const q = queue()
    await scheduleMaintenanceJobs(q as any)
    expect(q.add).toHaveBeenLastCalledWith(
      'sensitive-retention',
      { type: 'sensitive-retention', sensitiveRetentionDays: 90 },
      expect.objectContaining({ repeat: { pattern: '0 3 * * *' } }),
    )
  })

  it.each(['0', '-1', '1.5', '90d'])('refuses to start with %s', async (value) => {
    vi.stubEnv('SENSITIVE_RETENTION_DAYS', value)
    const q = queue()
    await expect(scheduleMaintenanceJobs(q as any)).rejects.toThrow('SENSITIVE_RETENTION_DAYS')
    expect(q.add).not.toHaveBeenCalled()
  })

  it('deletes in batches until one comes back short, and never without a period', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any
    const db = { execute: vi.fn().mockResolvedValueOnce(Array(1000).fill({ id: 'x' })).mockResolvedValueOnce([{ id: 'y' }]) } as any
    const result = await processMaintenanceJob(db, { type: 'sensitive-retention', sensitiveRetentionDays: 90 }, logger)
    expect(result).toEqual({ type: 'sensitive-retention', deletedMessages: 1001 })
    expect(db.execute).toHaveBeenCalledTimes(2)

    db.execute.mockClear()
    await expect(processMaintenanceJob(db, { type: 'sensitive-retention' }, logger)).rejects.toThrow('retentionDays')
    expect(db.execute).not.toHaveBeenCalled()
  })
})
