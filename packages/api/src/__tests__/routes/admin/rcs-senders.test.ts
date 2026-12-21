import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import Fastify, { FastifyInstance } from 'fastify'
import { IntegrationService, type CredentialsUpdate } from '@maritaca/core/integrations'
import { adminRcsSenderRoutes } from '../../../routes/admin/rcs-senders.js'
import { rcsIntegrationRoutes } from '../../../routes/integrations/rcs.js'

const ADMIN_KEY = 'test-admin-key-123'
const AGENT = { provider: 'aws', originationIdentity: 'rcs-a1b2c3d4' }
const FULL = { ...AGENT, fallbackIdentity: '+15551234567', configurationSet: 'maritaca' }

describe('RCS sender routes', () => {
  let app: FastifyInstance
  let project: string | undefined
  /** Credentials per project, as `updateCredentials` would store them */
  const stored = new Map<string, Record<string, string>>()
  const auth = { authorization: `Bearer ${ADMIN_KEY}` }

  async function buildApp() {
    const instance = Fastify()
    instance.decorate('db', {} as any)
    instance.decorateRequest('projectId', undefined)
    instance.addHook('onRequest', async (request) => {
      request.projectId = project
    })
    await instance.register(rcsIntegrationRoutes)
    await instance.register(adminRcsSenderRoutes)
    await instance.ready()
    return instance
  }

  beforeEach(async () => {
    process.env.ADMIN_API_KEY = ADMIN_KEY
    process.env.INTEGRATION_ENCRYPTION_KEY = 'test-encryption-key'
    project = 'tenant-a'
    stored.clear()
    vi.spyOn(IntegrationService.prototype, 'updateCredentials').mockImplementation(
      async (projectId, channel, provider, mutate) => {
        expect([channel, provider]).toEqual(['rcs', 'senders'])
        const next: CredentialsUpdate = mutate({ credentials: { ...stored.get(projectId) }, metadata: {} })
        stored.set(projectId, next.credentials)
        return next
      },
    )
    vi.spyOn(IntegrationService.prototype, 'getCredentials').mockImplementation(
      async (projectId) => stored.get(projectId) ?? null,
    )
    app = await buildApp()
  })

  afterEach(async () => {
    await app.close()
    vi.restoreAllMocks()
    delete process.env.ADMIN_API_KEY
    delete process.env.INTEGRATION_ENCRYPTION_KEY
  })

  const base = '/v1/admin/projects/tenant-a/rcs/senders'
  const put = (name: string, payload: object, headers: Record<string, string> = auth) =>
    app.inject({ method: 'PUT', url: `${base}/${name}`, headers, payload })
  const adminList = async (url = base) => (await app.inject({ url, headers: auth })).json()
  const projectList = () => app.inject({ url: '/v1/integrations/rcs/senders' })

  it('requires the admin key on every route', async () => {
    const projectKey = { authorization: 'Bearer maritaca_project_key' }
    expect((await put('login', AGENT, {})).statusCode).toBe(401)
    expect((await put('login', AGENT, projectKey)).statusCode).toBe(403)
    expect((await app.inject({ url: base, headers: projectKey })).statusCode).toBe(403)
    expect((await app.inject({ method: 'DELETE', url: `${base}/login`, headers: projectKey })).statusCode).toBe(403)
    expect(stored.size).toBe(0)
  })

  it('creates (201), replaces (200) and lists senders', async () => {
    const created = await put('login', AGENT)
    expect(created.statusCode).toBe(201)
    expect(created.json()).toEqual({ projectId: 'tenant-a', name: 'login', ...AGENT, created: true })

    expect((await put('login', FULL)).statusCode).toBe(200)
    await put('alerts', AGENT)
    expect(await adminList()).toEqual({
      projectId: 'tenant-a',
      senders: [
        { name: 'alerts', ...AGENT },
        { name: 'login', ...FULL },
      ],
    })
  })

  it('shows a project only its own senders, without AWS identities', async () => {
    await put('login', FULL)
    await put('alerts', AGENT)
    expect((await projectList()).json()).toEqual({
      senders: [
        { name: 'alerts', provider: 'aws', fallback: false },
        { name: 'login', provider: 'aws', fallback: true },
      ],
    })

    project = 'tenant-b'
    expect((await projectList()).json()).toEqual({ senders: [] })
    project = undefined
    expect((await projectList()).statusCode).toBe(401)
  })

  it('removes one sender and keeps the others', async () => {
    await put('login', FULL)
    await put('alerts', AGENT)
    const removed = await app.inject({ method: 'DELETE', url: `${base}/login`, headers: auth })
    expect(removed.json()).toEqual({ projectId: 'tenant-a', name: 'login', status: 'deleted' })
    expect((await adminList()).senders).toHaveLength(1)
    expect((await app.inject({ method: 'DELETE', url: `${base}/login`, headers: auth })).statusCode).toBe(404)
  })

  it('does not take Object.prototype members for senders', async () => {
    expect((await app.inject({ method: 'DELETE', url: `${base}/constructor`, headers: auth })).statusCode).toBe(404)
    expect((await put('constructor', AGENT)).statusCode).toBe(201)
  })

  it('refuses bad names and configurations', async () => {
    expect((await put('My%20Brand', AGENT)).statusCode).toBe(400)
    const response = await put('login', { ...AGENT, originationIdentity: '+15551234567' })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ error: 'Invalid Sender' })
    expect((await adminList('/v1/admin/projects/%20/rcs/senders')).message).toBe('projectId is required')
  })

  it('answers 500 without the encryption key', async () => {
    await app.close()
    delete process.env.INTEGRATION_ENCRYPTION_KEY
    app = await buildApp()
    expect((await put('login', AGENT)).statusCode).toBe(500)
    expect((await projectList()).statusCode).toBe(500)
  })
})
