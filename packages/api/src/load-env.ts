/**
 * Carrega o `../../.env` relativo ao bundle (dist/) e o .env do cwd, para PORT,
 * HOST, LOG_LEVEL, OTEL_* etc. valerem em desenvolvimento. Em produção as envs vêm do compose e
 * não há .env.
 *
 * Fica num módulo próprio porque é importado por dois pontos de entrada: o
 * `instrumentation.ts`, que o node carrega com --import antes da app e precisa
 * das OTEL_* do .env, e o `index.ts`. Carregar duas vezes é inofensivo.
 *
 * override: true para o .env ganhar das envs já definidas (ex.: LOG_LEVEL=debug
 * no .env sobrepõe o shell). quiet: true cala o banner do dotenv 17, que sujaria
 * os logs estruturados.
 */
import { config as loadEnv } from 'dotenv'
import { fileURLToPath } from 'url'
import path from 'path'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
loadEnv({ path: path.resolve(__dirname, '../../.env'), override: true, quiet: true })
loadEnv({ override: true, quiet: true }) // também o .env do cwd
