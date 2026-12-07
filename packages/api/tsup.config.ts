import { defineConfig } from 'tsup'

export default defineConfig({
  // A instrumentação sai num arquivo próprio para o node carregá-la com
  // --import antes da app (ver src/instrumentation.ts).
  entry: ['src/index.ts', 'src/instrumentation.ts'],
  format: ['esm'],
  dts: false,
  splitting: false,
  sourcemap: true,
  clean: true,
  treeshake: true,
  external: [
    '@maritaca/core',
    'fastify',
    '@fastify/env',
    'bullmq',
    'ioredis',
    'bcrypt',
    'drizzle-orm',
    '@paralleldrive/cuid2',
    'postgres',
  ],
})
