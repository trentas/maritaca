// O import-in-the-middle publica `register-hooks.d.ts`, mas o import é de
// `register-hooks.mjs`, e para esse o TypeScript procura `register-hooks.d.mts`.
// Espelha a declaração publicada na 3.3.
declare module 'import-in-the-middle/register-hooks.mjs' {
  export type RegisterHooksOptions = {
    include?: Array<string | RegExp>
    exclude?: Array<string | RegExp>
  }
  export function register(options?: RegisterHooksOptions): void
  export function supportsSyncHooks(): boolean
}
