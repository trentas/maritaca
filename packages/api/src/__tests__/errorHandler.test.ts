import { describe, it, expect, afterEach, vi } from 'vitest'
import Fastify, { FastifyInstance, FastifyPluginAsync } from 'fastify'
import fastifyRateLimit from '@fastify/rate-limit'
import { apiErrorHandler } from '../errorHandler.js'
import { buildRateLimitOptions } from '../rateLimit.js'

function httpError(message: string, statusCode: number, code?: string): Error {
  return Object.assign(new Error(message), { statusCode, ...(code ? { code } : {}) })
}

/** Erro no formato do que o drizzle/pg lança com o banco fora ou com schema errado. */
function dbError(): Error {
  return Object.assign(
    new Error('Failed query: update "attempts" set "provider_last_event" = $1 where "attempts"."id" = $2'),
    { code: '42P01' },
  )
}

/**
 * As rotas de teste ficam num plugin à parte, registrado depois do
 * `setErrorHandler`, como as rotas da api no `createServer`: é esse o caminho
 * que precisa herdar o handler.
 */
const routes: FastifyPluginAsync = async (app) => {
  app.get('/throws', async () => {
    throw new Error('segredo')
  })
  app.get('/db', async () => {
    throw dbError()
  })
  app.get('/sync-throws', () => {
    throw new Error('segredo síncrono')
  })
  app.get('/unavailable', async () => {
    throw httpError('upstream xyz caiu', 503)
  })
  app.get('/bad-request', async () => {
    throw httpError('campo x inválido', 400, 'BAD_X')
  })
  app.get('/reply-code-then-throw', async (_request, reply) => {
    reply.code(409)
    throw new Error('conflito em y')
  })
  app.post(
    '/validated',
    { schema: { body: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } } },
    async () => ({ ok: true }),
  )
  app.get('/ok', async () => ({ ok: true }))
}

interface BuildOptions {
  withHandler?: boolean
  rateLimitMax?: number
  /** Recebe cada linha de log (JSON do pino). */
  onLog?: (line: Record<string, any>) => void
}

async function buildApp(opts: BuildOptions = {}): Promise<FastifyInstance> {
  const onLog = opts.onLog
  const app = onLog
    ? Fastify({ logger: { level: 'info', stream: { write: (line: string) => onLog(JSON.parse(line)) } } })
    : Fastify()
  if (opts.withHandler !== false) app.setErrorHandler(apiErrorHandler)

  app.decorateRequest('projectId', undefined)
  // Hook no root que falha, como o de auth: erro de hook também passa pelo handler.
  app.addHook('onRequest', async (request) => {
    if (request.headers['x-hook-fails'] === '1') throw new Error('segredo do hook')
  })
  if (opts.rateLimitMax !== undefined) {
    await app.register(fastifyRateLimit, buildRateLimitOptions({ max: opts.rateLimitMax, timeWindow: 60_000 }))
  }
  await app.register(routes)
  await app.ready()
  return app
}

const GENERIC_500 = { statusCode: 500, error: 'Internal Server Error', message: 'Internal error' }

describe('error handler da api', () => {
  let app: FastifyInstance | undefined
  let other: FastifyInstance | undefined

  afterEach(async () => {
    vi.unstubAllEnvs()
    await app?.close()
    await other?.close()
    app = undefined
    other = undefined
  })

  it('500 não devolve a mensagem do erro', async () => {
    app = await buildApp()
    const res = await app.inject({ url: '/throws' })
    expect(res.statusCode).toBe(500)
    expect(res.json()).toEqual(GENERIC_500)
    expect(res.body).not.toContain('segredo')
  })

  it('500 de banco não vaza query nem código do postgres', async () => {
    app = await buildApp()
    const res = await app.inject({ url: '/db' })
    expect(res.statusCode).toBe(500)
    expect(res.json()).toEqual(GENERIC_500)
    expect(res.body).not.toMatch(/attempts|Failed query|42P01/)
  })

  it('vale para handler síncrono e para erro lançado em hook', async () => {
    app = await buildApp()
    const sync = await app.inject({ url: '/sync-throws' })
    expect(sync.statusCode).toBe(500)
    expect(sync.json()).toEqual(GENERIC_500)

    const hook = await app.inject({ url: '/ok', headers: { 'x-hook-fails': '1' } })
    expect(hook.statusCode).toBe(500)
    expect(hook.json()).toEqual(GENERIC_500)
  })

  it('mantém o status de um 5xx que não é 500, mas esconde a mensagem', async () => {
    app = await buildApp()
    const res = await app.inject({ url: '/unavailable' })
    expect(res.statusCode).toBe(503)
    expect(res.json()).toEqual({ statusCode: 503, error: 'Service Unavailable', message: 'Internal error' })
  })

  it('loga o erro original de um 5xx', async () => {
    const lines: Record<string, any>[] = []
    app = await buildApp({ onLog: (line) => lines.push(line) })
    await app.inject({ url: '/db' })
    const logged = lines.find((l) => l.msg === 'Unhandled error')
    expect(logged).toBeDefined()
    expect(logged!.level).toBe(50) // error
    expect(logged!.err.message).toContain('Failed query')
    expect(logged!.err.code).toBe('42P01')
  })

  it('com NODE_ENV=development o detail traz a mensagem original', async () => {
    vi.stubEnv('NODE_ENV', 'development')
    app = await buildApp()
    const res = await app.inject({ url: '/throws' })
    expect(res.statusCode).toBe(500)
    expect(res.json()).toEqual({ ...GENERIC_500, detail: 'segredo' })
  })

  it('4xx sai igual ao handler padrão do fastify', async () => {
    app = await buildApp()
    other = await buildApp({ withHandler: false })

    const requests = [
      { url: '/bad-request' },
      { url: '/reply-code-then-throw' },
      { method: 'POST' as const, url: '/validated', payload: {} },
      { url: '/nao-existe' },
    ]
    for (const req of requests) {
      const mine = await app.inject(req)
      const standard = await other.inject(req)
      expect(mine.statusCode, req.url).toBe(standard.statusCode)
      expect(mine.json(), req.url).toEqual(standard.json())
    }

    // Sanidade: os casos acima são mesmo 4xx com a mensagem do erro no corpo.
    const bad = await app.inject({ url: '/bad-request' })
    expect(bad.statusCode).toBe(400)
    expect(bad.json()).toMatchObject({ message: 'campo x inválido', code: 'BAD_X' })
    const conflict = await app.inject({ url: '/reply-code-then-throw' })
    expect(conflict.statusCode).toBe(409)
    const validation = await app.inject({ method: 'POST', url: '/validated', payload: {} })
    expect(validation.statusCode).toBe(400)
    expect(validation.json().message).toContain('name')
  })

  it('o 429 do rate limit continua 429, com o mesmo corpo', async () => {
    app = await buildApp({ rateLimitMax: 1 })
    expect((await app.inject({ url: '/ok' })).statusCode).toBe(200)
    const limited = await app.inject({ url: '/ok' })
    expect(limited.statusCode).toBe(429)
    expect(limited.headers['retry-after']).toBe('60')
    expect(limited.json()).toEqual({
      statusCode: 429,
      error: 'Too Many Requests',
      message: 'Rate limit exceeded. Try again in 60 seconds.',
      retryAfter: 60,
    })
  })
})
