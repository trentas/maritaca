/**
 * OpenTelemetry instrumentation for maritaca-api.
 * Carregada pelo node antes da app: `node --import ./dist/instrumentation.js dist/index.js`
 * (Dockerfile e script `start`). Não importe este arquivo do index.ts: no bundle,
 * os módulos da app já estariam carregados quando o SDK subisse (#80).
 *
 * Sampling Configuration:
 * - OTEL_TRACES_SAMPLER: Sampler type (always_on, always_off, traceidratio, parentbased_always_on, parentbased_always_off, parentbased_traceidratio)
 * - OTEL_TRACES_SAMPLER_ARG: Sampler argument (e.g., 0.1 for 10% sampling with traceidratio)
 *
 * @see https://opentelemetry.io/docs/languages/sdk-configuration/general/
 */
// Primeiro import: as OTEL_* do .env (dev) precisam valer antes do SDK ler env.
import './load-env.js'
import { NodeSDK } from '@opentelemetry/sdk-node'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http'
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics'
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http'
import { IORedisInstrumentation } from '@opentelemetry/instrumentation-ioredis'
import { BullMQInstrumentation } from '@appsignal/opentelemetry-instrumentation-bullmq'
import { RuntimeNodeInstrumentation } from '@opentelemetry/instrumentation-runtime-node'
import FastifyOtel from '@fastify/otel'
import { register as registerEsmHooks } from 'import-in-the-middle/register-hooks.mjs'
import { setupOtelDiagLogging, metricExportIntervalMillis, markOtelPreloaded } from './otel-diag.js'

const serviceName = process.env.OTEL_SERVICE_NAME || 'maritaca-api'

// Antes de qualquer coisa: sem isto, falha de export é engolida em silêncio.
setupOtelDiagLogging(serviceName)

/**
 * Módulos que as instrumentações abaixo alteram.
 *
 * A app é ESM, e um `import` ESM não passa pelo hook de `require` que as
 * instrumentações usam: sem o hook do import-in-the-middle, `import Redis from
 * 'ioredis'` recebe o módulo sem patch, mesmo com o SDK já de pé. A lista limita
 * a interceptação a esses módulos, e o resto do grafo carrega sem passar pelo
 * hook. Instrumentação nova significa módulo novo aqui e no
 * `scripts/check-otel-preload.mjs`, que roda no CI sobre o artefato buildado.
 */
const INSTRUMENTED_MODULES = ['http', 'https', 'ioredis', 'bullmq']

// Síncrono, na thread da app (module.registerHooks). O `module.register()`
// assíncrono está deprecado no Node 26 (DEP0205).
registerEsmHooks({ include: INSTRUMENTED_MODULES })

const resource = resourceFromAttributes({
  'service.name': serviceName,
  'deployment.environment': process.env.NODE_ENV || 'development',
})

const otelEndpoint = (process.env.OTEL_EXPORTER_OTLP_ENDPOINT || '').trim()
const traceExporter = otelEndpoint ? new OTLPTraceExporter() : undefined
const metricReaders = otelEndpoint
  ? [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter(),
        exportIntervalMillis: metricExportIntervalMillis(),
      }),
    ]
  : []

// Healthcheck não vira trace: nem os spans do fastify nem o span SERVER do http.
const isHealthCheck = (url: string | undefined) => (url ? url.startsWith('/health') : false)

const fastifyOtel = new FastifyOtel({
  registerOnInitialization: true,
  ignorePaths: (opts) => isHealthCheck(opts.url),
})

const sdk = new NodeSDK({
  resource,
  traceExporter,
  metricReaders,
  // Sampling is configured via environment variables:
  // - OTEL_TRACES_SAMPLER (e.g., "parentbased_traceidratio")
  // - OTEL_TRACES_SAMPLER_ARG (e.g., "0.1" for 10% sampling)
  // The NodeSDK reads these automatically from the environment.
  instrumentations: [
    fastifyOtel as any,
    new HttpInstrumentation({
      ignoreIncomingRequestHook: (req) => isHealthCheck(req.url),
    }),
    // Só o nome do comando. O padrão grava os argumentos, e nos scripts do BullMQ
    // eles incluem o job inteiro: texto e destinatário iriam para o span.
    new IORedisInstrumentation({ dbStatementSerializer: (command) => command }),
    new BullMQInstrumentation({
      useProducerSpanAsConsumerParent: true,
    }),
    // Sem instrumentação de banco: o driver é o postgres.js, que não tem
    // instrumentação oficial. A PgInstrumentation que estava aqui cobria o `pg`,
    // que o projeto nem instala.
    // Event loop lag, GC e heap do V8. CPU/memória/rede do container já vêm do
    // docker_stats do otelcol do host; isto aqui é o que só o processo sabe.
    new RuntimeNodeInstrumentation(),
  ],
})

async function start() {
  await sdk.start()
  // Reafirma o logger: com OTEL_LOG_LEVEL definida o NodeSDK instala o
  // DiagConsoleLogger dele por cima durante o start.
  setupOtelDiagLogging(serviceName)
}

function shutdown() {
  sdk.shutdown().catch((err) => console.error('OTel SDK shutdown error', err))
}

process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

await start()
markOtelPreloaded()
