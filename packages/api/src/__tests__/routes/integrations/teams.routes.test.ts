import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import Fastify, { FastifyInstance } from 'fastify'
import { IntegrationService, type CredentialsUpdate } from '@maritaca/core/integrations'
import { teamsIntegrationRoutes } from '../../../routes/integrations/teams.js'

const URL_A = 'https://env1.environment.api.powerplatform.com/workflows/a/invoke?sig=SECRET_A'
const URL_B = 'https://env1.environment.api.powerplatform.com/workflows/b/invoke?sig=SECRET_B'
const HOST = 'env1.environment.api.powerplatform.com'

/**
 * Guarda em memória, por projeto, o que `updateCredentials` gravaria, e aplica
 * `mutate` como o serviço real (vazio = revogado).
 */
function memoryStore() {
  const projects = new Map<string, CredentialsUpdate>()
  const update = vi.fn(
    async (projectId: string, _channel: string, _provider: string, mutate: (c: CredentialsUpdate) => CredentialsUpdate) => {
      const current = projects.get(projectId) ?? { credentials: {}, metadata: {} }
      const next = mutate({ credentials: { ...current.credentials }, metadata: { ...current.metadata } })
      if (Object.keys(next.credentials).length > 0) projects.set(projectId, next)
      else projects.delete(projectId)
      return next
    },
  )
  const getActive = vi.fn(async (projectId: string) => {
    const entry = projects.get(projectId)
    return entry ? ({ metadata: entry.metadata } as any) : null
  })
  const getCredentials = vi.fn(async (projectId: string) => projects.get(projectId)?.credentials ?? null)
  return { projects, update, getActive, getCredentials }
}

async function buildApp(
  projectIdRef: { value: string | undefined },
  fetchImpl?: typeof fetch,
  logLines?: string[],
): Promise<FastifyInstance> {
  // Logger pino de verdade, com os serializers do Fastify, gravando em memória
  const app = logLines
    ? Fastify({ logger: { level: 'info', stream: { write: (line: string) => logLines.push(line) } } })
    : Fastify()
  app.decorate('db', {} as any)
  app.addHook('preHandler', (req, _reply, done) => {
    ;(req as any).projectId = projectIdRef.value
    done()
  })
  await app.register(teamsIntegrationRoutes, { fetch: fetchImpl })
  await app.ready()
  return app
}

describe('Teams webhook routes', () => {
  let app: FastifyInstance
  let store: ReturnType<typeof memoryStore>
  let fetchMock: ReturnType<typeof vi.fn>
  const projectIdRef = { value: 'project-a' as string | undefined }
  const spies: Array<{ mockRestore: () => void }> = []
  const logged: string[] = []

  beforeEach(async () => {
    process.env.INTEGRATION_ENCRYPTION_KEY = 'test-encryption-key'
    delete process.env.TEAMS_WEBHOOK_ALLOWED_HOSTS
    projectIdRef.value = 'project-a'
    store = memoryStore()
    fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 202 }))
    spies.push(
      vi.spyOn(IntegrationService.prototype, 'updateCredentials').mockImplementation(store.update as any),
      vi.spyOn(IntegrationService.prototype, 'getActive').mockImplementation(store.getActive as any),
      vi.spyOn(IntegrationService.prototype, 'getCredentials').mockImplementation(store.getCredentials as any),
    )
    logged.length = 0
    app = await buildApp(projectIdRef, fetchMock as unknown as typeof fetch, logged)
  })

  afterEach(async () => {
    await app.close()
    spies.splice(0).forEach((spy) => spy.mockRestore())
    delete process.env.INTEGRATION_ENCRYPTION_KEY
  })

  const put = (name: string, url: unknown) =>
    app.inject({ method: 'PUT', url: `/v1/integrations/teams/webhooks/${name}`, payload: { url } })

  describe('PUT', () => {
    it('creates a webhook (201) and updates it (200) without echoing the URL', async () => {
      const created = await put('alerts', URL_A)
      expect(created.statusCode).toBe(201)
      expect(created.json()).toMatchObject({ name: 'alerts', host: HOST, created: true })
      expect(created.body).not.toContain('SECRET_A')

      const updated = await put('alerts', URL_B)
      expect(updated.statusCode).toBe(200)
      expect(updated.json()).toMatchObject({ created: false, createdAt: created.json().createdAt })
      expect(store.projects.get('project-a')?.credentials).toEqual({ alerts: URL_B })
    })

    it('keeps other webhooks when adding one', async () => {
      await put('alerts', URL_A)
      await put('ops', URL_B)
      expect(store.projects.get('project-a')?.credentials).toEqual({ alerts: URL_A, ops: URL_B })
      expect(store.update).toHaveBeenCalledWith('project-a', 'teams', 'workflows', expect.any(Function))
    })

    it.each([
      ['http://env1.environment.api.powerplatform.com/x', 'https'],
      ['https://evil.example.com/hook', 'not allowed'],
      ['not a url', 'valid URL'],
    ])('rejects the URL %s', async (url, reason) => {
      const res = await put('alerts', url)
      expect(res.statusCode).toBe(400)
      expect(res.json().message).toContain(reason)
      expect(store.update).not.toHaveBeenCalled()
    })

    it('requires a url', async () => {
      const res = await app.inject({ method: 'PUT', url: '/v1/integrations/teams/webhooks/alerts', payload: {} })
      expect(res.statusCode).toBe(400)
    })

    it('rejects an invalid name', async () => {
      const res = await put('Not-Valid', URL_A)
      expect(res.statusCode).toBe(400)
      expect(res.json().error).toBe('Invalid Webhook Name')
    })

    it('honors TEAMS_WEBHOOK_ALLOWED_HOSTS', async () => {
      await app.close()
      process.env.TEAMS_WEBHOOK_ALLOWED_HOSTS = 'hooks.example.com'
      app = await buildApp(projectIdRef)
      expect((await put('alerts', 'https://x.hooks.example.com/h')).statusCode).toBe(201)
      expect((await put('alerts', URL_A)).statusCode).toBe(400)
    })

    it('logs the name and host, never the URL (request logs included)', async () => {
      await put('alerts', URL_A)
      await app.inject({ method: 'POST', url: '/v1/integrations/teams/webhooks/alerts/test' })
      const all = logged.join('\n')
      expect(all).toContain('alerts')
      expect(all).toContain(HOST)
      expect(all).not.toContain('SECRET_A')
    })
  })

  describe('GET', () => {
    it('lists names and hosts sorted, without URLs, per project', async () => {
      await put('ops', URL_B)
      await put('alerts', URL_A)
      projectIdRef.value = 'project-b'
      await put('other', URL_A)
      projectIdRef.value = 'project-a'

      const res = await app.inject({ method: 'GET', url: '/v1/integrations/teams/webhooks' })
      expect(res.statusCode).toBe(200)
      const { webhooks } = res.json()
      expect(webhooks.map((w: any) => w.name)).toEqual(['alerts', 'ops'])
      expect(webhooks[0]).toEqual({
        name: 'alerts',
        host: HOST,
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
      })
      expect(res.body).not.toContain('SECRET')
    })

    it('returns an empty list when nothing is registered', async () => {
      const res = await app.inject({ method: 'GET', url: '/v1/integrations/teams/webhooks' })
      expect(res.json()).toEqual({ webhooks: [] })
    })
  })

  describe('DELETE', () => {
    it('removes only that webhook', async () => {
      await put('alerts', URL_A)
      await put('ops', URL_B)
      const res = await app.inject({ method: 'DELETE', url: '/v1/integrations/teams/webhooks/alerts' })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual({ name: 'alerts', status: 'deleted' })
      expect(store.projects.get('project-a')?.credentials).toEqual({ ops: URL_B })
      const list = await app.inject({ method: 'GET', url: '/v1/integrations/teams/webhooks' })
      expect(list.json().webhooks.map((w: any) => w.name)).toEqual(['ops'])
    })

    it('returns 404 for an unknown name', async () => {
      const res = await app.inject({ method: 'DELETE', url: '/v1/integrations/teams/webhooks/ghost' })
      expect(res.statusCode).toBe(404)
    })

    it('rejects an invalid name', async () => {
      const res = await app.inject({ method: 'DELETE', url: '/v1/integrations/teams/webhooks/BAD' })
      expect(res.statusCode).toBe(400)
    })
  })

  describe('POST /test', () => {
    it('posts a test card and reports acceptance', async () => {
      await put('alerts', URL_A)
      const res = await app.inject({ method: 'POST', url: '/v1/integrations/teams/webhooks/alerts/test' })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual({ name: 'alerts', host: HOST, ok: true, status: 202 })
      expect(fetchMock).toHaveBeenCalledWith(URL_A, expect.objectContaining({ method: 'POST' }))
    })

    it('reports a Workflows failure in the body', async () => {
      await put('alerts', URL_A)
      fetchMock.mockResolvedValue(new Response('{"error":{"code":"Forbidden","message":"flow off"}}', { status: 403 }))
      const res = await app.inject({ method: 'POST', url: '/v1/integrations/teams/webhooks/alerts/test' })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toMatchObject({ ok: false, status: 403, error: 'Forbidden: flow off' })
      expect(res.body).not.toContain('SECRET_A')
    })

    it('returns 404 for an unknown name', async () => {
      const res = await app.inject({ method: 'POST', url: '/v1/integrations/teams/webhooks/ghost/test' })
      expect(res.statusCode).toBe(404)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('refuses a stored URL that is no longer allowed', async () => {
      store.projects.set('project-a', { credentials: { alerts: 'https://evil.example.com/h' }, metadata: {} })
      const res = await app.inject({ method: 'POST', url: '/v1/integrations/teams/webhooks/alerts/test' })
      expect(res.statusCode).toBe(400)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('rejects an invalid name', async () => {
      const res = await app.inject({ method: 'POST', url: '/v1/integrations/teams/webhooks/BAD/test' })
      expect(res.statusCode).toBe(400)
    })
  })

  describe('configuration and auth', () => {
    it('refuses every route without INTEGRATION_ENCRYPTION_KEY', async () => {
      await app.close()
      delete process.env.INTEGRATION_ENCRYPTION_KEY
      app = await buildApp(projectIdRef)
      const responses = await Promise.all([
        put('alerts', URL_A),
        app.inject({ method: 'GET', url: '/v1/integrations/teams/webhooks' }),
        app.inject({ method: 'DELETE', url: '/v1/integrations/teams/webhooks/alerts' }),
        app.inject({ method: 'POST', url: '/v1/integrations/teams/webhooks/alerts/test' }),
      ])
      for (const res of responses) {
        expect(res.statusCode).toBe(500)
        expect(res.json().message).toContain('INTEGRATION_ENCRYPTION_KEY')
      }
    })

    it('returns 401 without a project', async () => {
      projectIdRef.value = undefined
      const res = await app.inject({ method: 'GET', url: '/v1/integrations/teams/webhooks' })
      expect(res.statusCode).toBe(401)
    })
  })
})
