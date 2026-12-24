import type { Provider, Logger } from '@maritaca/core'
import { AwsRcsProvider } from './aws.js'

/**
 * Factory function to create the RCS provider
 *
 * @param options - Options to pass to the provider
 * @returns The RCS provider instance
 */
export function createRcsProvider(options?: { logger?: Logger }): Provider {
  return new AwsRcsProvider({ logger: options?.logger })
}

export { AwsRcsProvider } from './aws.js'
export type { AwsRcsProviderOptions } from './aws.js'
