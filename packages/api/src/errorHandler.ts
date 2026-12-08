import { STATUS_CODES } from 'node:http'
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify'

/**
 * Error handler da api. Sem ele, um erro que escapa de uma rota cai no handler
 * padrão do fastify, que devolve o `message` original no corpo do 500 — com o
 * banco fora, o webhook do Resend respondia o texto da query, com tabela e
 * colunas (#117).
 *
 * - 5xx: loga o erro completo e responde uma mensagem genérica. Com
 *   `NODE_ENV=development` o `detail` traz a mensagem original, como já faz o
 *   `POST /v1/messages`.
 * - 4xx: comportamento de antes. Um `Error` segue para o handler padrão do
 *   fastify (o `send` de um erro dentro do error handler vai para o handler
 *   pai), então validação e erros HTTP prontos saem como sempre saíram. O que
 *   não é `Error` sai como está: é o caso do 429 do rate limit, que o plugin
 *   lança como objeto simples, já com o corpo pronto.
 */
export function apiErrorHandler(
  error: FastifyError | Record<string, unknown>,
  request: FastifyRequest,
  reply: FastifyReply,
): FastifyReply {
  const statusCode = resolveStatusCode(error, reply)

  if (statusCode < 500) {
    return reply.code(statusCode).send(error)
  }

  request.log.error({ err: error }, 'Unhandled error')

  const body: { statusCode: number; error: string; message: string; detail?: string } = {
    statusCode,
    error: STATUS_CODES[statusCode] ?? 'Internal Server Error',
    message: 'Internal error',
  }
  if (process.env.NODE_ENV === 'development' && typeof error.message === 'string') {
    body.detail = error.message
  }
  return reply.code(statusCode).send(body)
}

/**
 * Mesma regra do handler padrão do fastify: vale o status que a rota já pôs na
 * resposta; senão o `statusCode` (ou `status`) do erro, se for 4xx/5xx; senão 500.
 */
function resolveStatusCode(error: FastifyError | Record<string, unknown>, reply: FastifyReply): number {
  if (reply.statusCode >= 400 && reply.statusCode <= 599) return reply.statusCode
  for (const candidate of [error.statusCode, (error as { status?: unknown }).status]) {
    if (typeof candidate === 'number' && candidate >= 400 && candidate <= 599) return candidate
  }
  return 500
}
