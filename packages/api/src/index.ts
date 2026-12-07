// Primeiro import: o .env precisa estar carregado antes de qualquer leitura de env.
import './load-env.js'
import { startServer } from './server.js'
import { createLogger } from '@maritaca/core'
import { isOtelPreloaded } from './otel-diag.js'

const logger = await createLogger({
  serviceName: 'maritaca-api',
  level: (process.env.LOG_LEVEL || 'info').toLowerCase(),
})

// A instrumentação entra por `node --import` (ver instrumentation.ts). Sem ela o
// processo roda normalmente, mas sem nenhum span automático, e isso não aparece
// em lugar nenhum. Daí o aviso.
if (!isOtelPreloaded()) {
  logger.warn(
    'OpenTelemetry instrumentation was not preloaded: no automatic spans for http, ioredis or bullmq. ' +
      'Start with: node --import ./dist/instrumentation.js dist/index.js',
  )
}

const port = parseInt(process.env.PORT || '7377', 10)
const host = process.env.HOST || '0.0.0.0'
const databaseUrl = process.env.DATABASE_URL || ''
const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379'

if (!databaseUrl) {
  logger.error('DATABASE_URL environment variable is required')
  process.exit(1)
}

startServer({
  port,
  host,
  databaseUrl,
  redisUrl,
  logger,
  logLevel: (process.env.LOG_LEVEL || 'info').toLowerCase(),
}).catch((err) => {
  logger.error({ err }, 'Failed to start server')
  process.exit(1)
})
