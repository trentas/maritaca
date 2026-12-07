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
})
