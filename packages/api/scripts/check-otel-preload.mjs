/**
 * Confere, no artefato buildado, que a instrumentação automática do
 * OpenTelemetry alcança os módulos da app. Roda no CI depois do build:
 *
 *   pnpm check:otel   # node --import ./dist/instrumentation.js scripts/check-otel-preload.mjs
 *
 * Importa os módulos como o dist/index.js importa (ESM, specifier puro). Se a
 * instrumentação não estiver pré-carregada, ou se o hook ESM não cobrir algum
 * módulo, o patch não acontece e o processo sai com erro.
 *
 * Existe por causa do #80: com a instrumentação importada de dentro do bundle,
 * nenhum desses patches acontecia, nenhum span automático saía, e nada no boot
 * indicava isso.
 */
import http from 'node:http'
import https from 'node:https'
import Redis from 'ioredis'
import { Queue, Worker } from 'bullmq'

const alvos = {
  'node:http request': http.request,
  'node:https request': https.request,
  'ioredis Redis.prototype.sendCommand': Redis.prototype.sendCommand,
  'bullmq Queue.prototype.add': Queue.prototype.add,
  'bullmq Worker.prototype.callProcessJob': Worker.prototype.callProcessJob,
}

const preloaded = globalThis[Symbol.for('maritaca.otel.preloaded')] === true
const semPatch = Object.entries(alvos)
  .filter(([, fn]) => !fn?.__wrapped)
  .map(([nome]) => nome)

if (!preloaded || semPatch.length > 0) {
  if (!preloaded) console.error('[check-otel-preload] instrumentação não foi pré-carregada')
  if (semPatch.length > 0) console.error(`[check-otel-preload] sem instrumentação: ${semPatch.join(', ')}`)
  process.exit(1)
}
console.log(`[check-otel-preload] ok: ${Object.keys(alvos).join(', ')}`)
// O SDK mantém timers e um handler de SIGTERM; sair explicitamente.
process.exit(0)
