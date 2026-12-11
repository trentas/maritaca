import type { Provider, Logger } from '@maritaca/core'
import { TeamsProvider } from './teams.js'

/**
 * Factory function to create a Microsoft Teams provider
 *
 * @param options - Options to pass to the provider
 * @returns The Teams provider instance
 */
export function createTeamsProvider(options?: { logger?: Logger }): Provider {
  return new TeamsProvider({
    logger: options?.logger,
  })
}

export { TeamsProvider } from './teams.js'
export type { TeamsProviderOptions } from './teams.js'
