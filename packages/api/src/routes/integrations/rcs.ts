import type { FastifyPluginAsync } from 'fastify'
import { RcsSenderRegistry } from '../../services/rcsSenders.js'

/**
 * RCS integration routes for projects.
 *
 * Read-only: senders are registered by an admin (see routes/admin/rcs-senders.ts).
 * AWS identities are left out, since the project only needs the name to use in
 * `overrides.rcs.sender`.
 */
export const rcsIntegrationRoutes: FastifyPluginAsync = async (fastify) => {
  const encryptionKey = process.env.INTEGRATION_ENCRYPTION_KEY

  /**
   * GET /v1/integrations/rcs/senders
   * List the project's senders.
   */
  fastify.get('/v1/integrations/rcs/senders', async (request, reply) => {
    if (!encryptionKey) {
      return reply.code(500).send({
        error: 'Configuration Error',
        message: 'INTEGRATION_ENCRYPTION_KEY not configured; the rcs channel needs it to store senders',
      })
    }
    const projectId = request.projectId
    if (!projectId) {
      return reply.code(401).send({ error: 'Unauthorized', message: 'Project ID not found in request' })
    }

    const senders = await new RcsSenderRegistry(request.server.db, encryptionKey).list(projectId)
    return reply.send({
      senders: senders.map(({ name, config, fallback }) => ({ name, provider: config.provider, fallback })),
    })
  })
}
