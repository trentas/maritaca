import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { RCS_SENDER_NAME_PATTERN, checkRcsSender } from '@maritaca/core'
import { createAdminAuthOnRequestHandler } from '../../middleware/adminAuth.js'
import { RcsSenderRegistry } from '../../services/rcsSenders.js'

const MAX_PROJECT_ID_LENGTH = 255

/**
 * Admin routes for RCS senders (/v1/admin/projects/:projectId/rcs/senders).
 *
 * Registration is admin-only because every project shares one AWS account: a
 * project able to register its own senders could register the RCS agent of
 * another project and send under that brand. Projects can only list theirs
 * (see routes/integrations/rcs.ts).
 */
export const adminRcsSenderRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('onRequest', createAdminAuthOnRequestHandler())

  const encryptionKey = process.env.INTEGRATION_ENCRYPTION_KEY

  /** Validate the params and build the registry; replies (and returns null) on error */
  function contextFor(
    request: FastifyRequest,
    params: { projectId: string; name?: string },
    reply: FastifyReply,
  ): { registry: RcsSenderRegistry; projectId: string } | null {
    if (!encryptionKey) {
      reply.code(500).send({
        error: 'Configuration Error',
        message: 'INTEGRATION_ENCRYPTION_KEY not configured; the rcs channel needs it to store senders',
      })
      return null
    }
    const projectId = params.projectId.trim()
    if (!projectId || projectId.length > MAX_PROJECT_ID_LENGTH) {
      reply.code(400).send({ error: 'Bad Request', message: 'projectId is required' })
      return null
    }
    if (params.name !== undefined && !RCS_SENDER_NAME_PATTERN.test(params.name)) {
      reply.code(400).send({
        error: 'Invalid Sender Name',
        message: 'Sender name must use only a-z, 0-9, "_" and "-" (up to 64 characters)',
      })
      return null
    }
    return { registry: new RcsSenderRegistry(request.server.db, encryptionKey), projectId }
  }

  /**
   * PUT /v1/admin/projects/:projectId/rcs/senders/:name
   * Create or replace a sender.
   * Body: { provider: 'aws', originationIdentity, fallbackIdentity?, configurationSet? }
   */
  fastify.put<{ Params: { projectId: string; name: string } }>(
    '/v1/admin/projects/:projectId/rcs/senders/:name',
    async (request, reply) => {
      const { name } = request.params
      const ctx = contextFor(request, request.params, reply)
      if (!ctx) return reply

      const check = checkRcsSender(request.body)
      if (!check.ok) {
        return reply.code(400).send({ error: 'Invalid Sender', message: check.reason })
      }

      const created = await ctx.registry.set(ctx.projectId, name, check.sender)
      request.log.info(
        { projectId: ctx.projectId, sender: name, action: created ? 'created' : 'updated' },
        '[admin] RCS sender saved',
      )
      return reply.code(created ? 201 : 200).send({ projectId: ctx.projectId, name, ...check.sender, created })
    },
  )

  /**
   * GET /v1/admin/projects/:projectId/rcs/senders
   * List a project's senders with their AWS identities.
   */
  fastify.get<{ Params: { projectId: string } }>(
    '/v1/admin/projects/:projectId/rcs/senders',
    async (request, reply) => {
      const ctx = contextFor(request, request.params, reply)
      if (!ctx) return reply

      const senders = await ctx.registry.list(ctx.projectId)
      return reply.send({
        projectId: ctx.projectId,
        senders: senders.map(({ name, config }) => ({ name, ...config })),
      })
    },
  )

  /**
   * DELETE /v1/admin/projects/:projectId/rcs/senders/:name
   * Remove one sender; the others are kept.
   */
  fastify.delete<{ Params: { projectId: string; name: string } }>(
    '/v1/admin/projects/:projectId/rcs/senders/:name',
    async (request, reply) => {
      const { name } = request.params
      const ctx = contextFor(request, request.params, reply)
      if (!ctx) return reply

      if (!(await ctx.registry.remove(ctx.projectId, name))) {
        return reply.code(404).send({ error: 'Not Found', message: `RCS sender not found: ${name}` })
      }
      request.log.info({ projectId: ctx.projectId, sender: name }, '[admin] RCS sender deleted')
      return reply.send({ projectId: ctx.projectId, name, status: 'deleted' })
    },
  )
}
