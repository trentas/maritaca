import { describe, it, expect, afterEach } from 'vitest'
import Fastify, { FastifyInstance } from 'fastify'
import { messageRoutes } from '../../routes/messages.js'

/**
 * O envelope é validado antes de qualquer acesso a banco ou fila, então dá para
 * testar a resposta 400 com db/queue falsos. O resto da rota precisa de
 * Postgres e Redis (teste de integração).
 */
async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify()
  app.decorate('db', {} as any)
  app.decorate('queue', {} as any)
  app.decorateRequest('projectId', undefined)
  await app.register(messageRoutes)
  await app.ready()
  return app
}

describe('Message Routes', () => {
  let app: FastifyInstance | undefined

  afterEach(async () => {
    await app?.close()
    app = undefined
  })

  it('should export messageRoutes', () => {
    expect(messageRoutes).toBeDefined()
    expect(typeof messageRoutes).toBe('function')
  })

  it('responde 400 com details por campo quando o envelope é inválido', async () => {
    app = await buildApp()
    const res = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        idempotencyKey: 'k1',
        sender: { name: 'x' },
        recipient: { email: 'não-é-email' },
        channels: [],
        payload: { title: 't', text: 'b' },
      },
    })

    expect(res.statusCode).toBe(400)
    const body = res.json()
    expect(body.error).toBe('Validation Error')
    expect(body.message).toBe('Invalid envelope format')
    // Contrato estável: só path, code e message, sem os campos internos do zod.
    expect(body.details).toEqual(
      expect.arrayContaining([
        { path: ['recipient', 'email'], code: expect.any(String), message: expect.any(String) },
        { path: ['channels'], code: 'too_small', message: 'At least one channel is required' },
      ]),
    )
    for (const issue of body.details) {
      expect(Object.keys(issue).sort()).toEqual(['code', 'message', 'path'])
    }
  })

  it('stores, answers and events only the redacted envelope of a sensitive message', async () => {
    const stored: unknown[] = []
    const jobs: any[] = []
    const text = 'SENTINEL code 654321'
    const db = {
      insert: () => ({
        values: (value: any) => {
          stored.push(value)
          const row = [{ id: 'm1', status: 'pending' }]
          return Object.assign(Promise.resolve(), { onConflictDoNothing: () => ({ returning: async () => row }) })
        },
      }),
    }
    app = Fastify()
    app.decorate('db', db as any)
    app.decorate('queue', { add: async (...job: unknown[]) => void jobs.push(job) } as any)
    app.decorateRequest('projectId', undefined)
    app.addHook('onRequest', async (request) => {
      request.projectId = 'project-1'
    })
    await app.register(messageRoutes)

    const send = (extra: object) =>
      app!.inject({
        method: 'POST',
        url: '/v1/messages',
        payload: {
          idempotencyKey: 'k1',
          sender: { name: 'x' },
          recipient: { sms: { phoneNumber: '+15005550006' } },
          channels: ['sms'],
          payload: { text },
          ...extra,
        },
      })

    const res = await send({ sensitive: true, expiresAt: '2030-01-01T00:00:00Z' })
    expect(res.statusCode).toBe(201)
    expect(res.json().sensitive).toBe(true)
    expect(stored).toHaveLength(3)
    // project_id is a Drizzle sql object with cycles: only the envelope and events matter here
    const kept = JSON.stringify(stored.map(({ projectId: _projectId, ...row }: any) => row))
    expect(kept).toContain('[redacted]')
    expect(kept).not.toMatch(/SENTINEL|654321|5005550006/)
    // The worker still needs the content, and the job is removed when it finishes
    expect(jobs[0][1].envelope.payload.text).toBe(text)
    expect(jobs[0][2]).toMatchObject({ removeOnComplete: true, removeOnFail: true })

    const regular = await send({})
    expect(regular.json()).not.toHaveProperty('sensitive')
    expect((stored[3] as any).envelope.payload.text).toBe(text)
    expect(jobs[1][2]).not.toHaveProperty('removeOnFail')
  })
})
