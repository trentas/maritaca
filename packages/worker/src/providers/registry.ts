import type { Provider, Channel, Logger, EmailProviderType, SmsProviderType } from '@maritaca/core'
import { SlackProvider } from './slack.js'
import { createEmailProvider } from './email/index.js'
import { createSmsProvider } from './sms/index.js'
import { createPushProvider } from './push/index.js'
import { createWebProvider } from './web/index.js'
import { createTwilioWhatsAppProvider } from './twilio/index.js'
import { createTelegramProvider } from './telegram/index.js'
import { createTeamsProvider } from './teams/index.js'
import { createRcsProvider } from './rcs/index.js'

/**
 * Provider registry - singleton instances of providers
 * Avoids creating new provider instances for each job
 */
class ProviderRegistry {
  private providers: Map<string, Provider> = new Map()
  private logger?: Logger

  /**
   * Initialize the registry with a logger
   */
  initialize(logger?: Logger): void {
    this.logger = logger
  }

  /**
   * Get provider instance for a channel
   * Creates singleton instance on first access
   * 
   * @param channel - The channel to get provider for
   * @param options - Optional provider overrides
   */
  getProvider(
    channel: Channel, 
    options?: { emailProvider?: EmailProviderType; smsProvider?: SmsProviderType }
  ): Provider | null {
    // Build cache key - include provider type for channels that support multiple providers
    let cacheKey: string = channel
    if (channel === 'email' && options?.emailProvider) {
      cacheKey = `email:${options.emailProvider}`
    } else if (channel === 'sms' && options?.smsProvider) {
      cacheKey = `sms:${options.smsProvider}`
    }

    // Return cached provider if exists
    if (this.providers.has(cacheKey)) {
      return this.providers.get(cacheKey)!
    }

    // Create provider based on channel
    let provider: Provider | null = null

    switch (channel) {
      case 'slack':
        provider = new SlackProvider()
        break
      case 'email':
        provider = createEmailProvider(options?.emailProvider, { logger: this.logger })
        break
      case 'sms':
        provider = createSmsProvider(options?.smsProvider, { logger: this.logger })
        break
      case 'push':
        provider = createPushProvider(null, { logger: this.logger })
        break
      case 'web':
        provider = createWebProvider(null, { logger: this.logger })
        break
      case 'whatsapp':
        provider = createTwilioWhatsAppProvider({ logger: this.logger })
        break
      case 'telegram':
        provider = createTelegramProvider({ logger: this.logger })
        break
      case 'teams':
        provider = createTeamsProvider({ logger: this.logger })
        break
      case 'rcs':
        provider = createRcsProvider({ logger: this.logger })
        break
      default:
        provider = null
    }

    // Cache the provider if created
    if (provider) {
      this.providers.set(cacheKey, provider)
    }

    return provider
  }

  /**
   * Clear all cached providers (useful for testing)
   */
  clear(): void {
    this.providers.clear()
  }
}

// Export singleton instance
export const providerRegistry = new ProviderRegistry()
