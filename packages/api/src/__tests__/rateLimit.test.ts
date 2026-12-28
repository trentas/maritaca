import { describe, it, expect, afterEach } from 'vitest'
import Fastify, { FastifyInstance } from 'fastify'
import fastifyRateLimit from '@fastify/rate-limit'
import { buildRateLimitOptions } from '../rateLimit.js'

/**
 * Sobe o plugin de verdade, com as opções da api e store em memória (sem
 * Redis). O projectId vem de um header só para o teste poder simular tenants,
 * no lugar do middleware de auth.
 */
async function buildApp(max: number): Promise<FastifyInstance> {
  const app = Fastify()
  app.decorateRequest('projectId', undefined)
  app.addHook('onRequest', async (request) => {
    const projectId = request.headers['x-test-project']
    if (typeof projectId === 'string') request.projectId = projectId
  })
  await app.register(fastifyRateLimit, buildRateLimitOptions({ max, timeWindow: 60_000 }))
  app.get('/v1/messages/abc', async () => ({ ok: true }))
  app.get('/health', async () => ({ status: 'ok' }))
  app.post('/webhooks/aws/rcs', async () => ({ received: true }))
  await app.ready()
  return app
}

describe('rate limit da api', () => {
  let app: FastifyInstance

  afterEach(async () => {
    await app?.close()
  })

  it('responde 429, não 500, quando o limite estoura', async () => {
    app = await buildApp(1)
    const first = await app.inject({ url: '/v1/messages/abc', headers: { 'x-test-project': 'p1' } })
    expect(first.statusCode).toBe(200)

    const limited = await app.inject({ url: '/v1/messages/abc', headers: { 'x-test-project': 'p1' } })
    expect(limited.statusCode).toBe(429)
    expect(limited.headers['retry-after']).toBe('60')
    expect(limited.json()).toEqual({
      statusCode: 429,
      error: 'Too Many Requests',
      message: 'Rate limit exceeded. Try again in 60 seconds.',
      retryAfter: 60,
    })
  })

  it('conta o limite por projectId, não por IP', async () => {
    app = await buildApp(1)
    expect((await app.inject({ url: '/v1/messages/abc', headers: { 'x-test-project': 'p1' } })).statusCode).toBe(200)
    // Mesmo IP do inject, outro projeto: tem o próprio limite.
    expect((await app.inject({ url: '/v1/messages/abc', headers: { 'x-test-project': 'p2' } })).statusCode).toBe(200)
    expect((await app.inject({ url: '/v1/messages/abc', headers: { 'x-test-project': 'p1' } })).statusCode).toBe(429)
  })

  it('does not limit AWS RCS events', async () => {
    app = await buildApp(1)
    for (let i = 0; i < 3; i++) {
      expect((await app.inject({ method: 'POST', url: '/webhooks/aws/rcs' })).statusCode).toBe(200)
    }
  })

  it('não limita o /health', async () => {
    app = await buildApp(1)
    for (let i = 0; i < 3; i++) {
      expect((await app.inject({ url: '/health' })).statusCode).toBe(200)
    }
  })
})
