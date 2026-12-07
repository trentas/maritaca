import type { RateLimitPluginOptions } from '@fastify/rate-limit'
import type Redis from 'ioredis'

export interface RateLimitConfig {
  max: number
  timeWindow: number
}

/**
 * Opções do @fastify/rate-limit da api. Ficam fora do `createServer` para dar
 * para testar o plugin de verdade (com store em memória) sem Redis nem banco.
 *
 * `redis` é opcional só por causa do teste: em produção o `createServer` sempre
 * passa uma instância ioredis, para o limite valer entre réplicas.
 */
export function buildRateLimitOptions(config: RateLimitConfig, redis?: Redis): RateLimitPluginOptions {
  return {
    max: config.max,
    timeWindow: config.timeWindow,
    ...(redis ? { redis } : {}),
    // Use projectId as the key for rate limiting (after auth middleware runs)
    keyGenerator: (request) => {
      // Use projectId if available (authenticated requests)
      // Fall back to IP for unauthenticated requests (e.g., before auth fails)
      return request.projectId || request.ip
    },
    // Skip rate limiting for health check and Resend webhook
    allowList: (request) => {
      return request.url === '/health' || request.url === '/version' || request.url === '/webhooks/resend' || request.url.startsWith('/v1/integrations/slack/callback')
    },
    // O plugin LANÇA o que esta função devolve, e o fastify tira o status da
    // resposta do `statusCode` do objeto lançado. Sem ele a resposta sai 500,
    // não 429, e foi assim até a 1.5.1. O 403 é o do `ban` do plugin (que a
    // gente não liga hoje); o @fastify/rate-limit 10+ já entrega isso pronto em
    // `context.statusCode`, mas os tipos da 9 não o declaram.
    errorResponseBuilder: (_request, context) => {
      return {
        statusCode: context.ban ? 403 : 429,
        error: 'Too Many Requests',
        message: `Rate limit exceeded. Try again in ${Math.ceil(context.ttl / 1000)} seconds.`,
        retryAfter: Math.ceil(context.ttl / 1000),
      }
    },
    // Add rate limit headers to responses
    addHeadersOnExceeding: {
      'x-ratelimit-limit': true,
      'x-ratelimit-remaining': true,
      'x-ratelimit-reset': true,
    },
    addHeaders: {
      'x-ratelimit-limit': true,
      'x-ratelimit-remaining': true,
      'x-ratelimit-reset': true,
      'retry-after': true,
    },
  }
}
