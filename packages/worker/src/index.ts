import { startWorker } from './worker.js'
import { createLogger } from '@maritaca/core'
import { isOtelPreloaded } from './otel-diag.js'

const logger = await createLogger({
  serviceName: 'maritaca-worker',
  level: process.env.LOG_LEVEL || 'info',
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

const databaseUrl = process.env.DATABASE_URL || ''
const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379'

if (!databaseUrl) {
  logger.error('DATABASE_URL environment variable is required')
  process.exit(1)
}

await startWorker({
  databaseUrl,
  redisUrl,
  logger,
})
