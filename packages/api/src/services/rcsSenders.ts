import { IntegrationService } from '@maritaca/core/integrations'
import {
  RCS_INTEGRATION_PROVIDER,
  canRcsSenderFallBack,
  parseRcsSender,
  serializeRcsSender,
  type DbClient,
  type RcsSender,
} from '@maritaca/core'

export interface RcsSenderEntry {
  name: string
  config: RcsSender
  /** Whether messages from this sender can fall back to SMS */
  fallback: boolean
}

/**
 * Registry of a project's RCS senders (one `integrations` row per project)
 */
export class RcsSenderRegistry {
  private integrations: IntegrationService

  constructor(db: DbClient, encryptionKey: string) {
    this.integrations = new IntegrationService(db, encryptionKey)
  }

  async list(projectId: string): Promise<RcsSenderEntry[]> {
    const credentials = await this.integrations.getCredentials(projectId, 'rcs')
    return Object.entries(credentials ?? {})
      .flatMap(([name, value]) => {
        const config = parseRcsSender(value)
        return config ? [{ name, config, fallback: canRcsSenderFallBack(config) }] : []
      })
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  /** Create or replace a sender. Returns whether the name is new */
  async set(projectId: string, name: string, sender: RcsSender): Promise<boolean> {
    let created = false
    await this.integrations.updateCredentials(
      projectId,
      'rcs',
      RCS_INTEGRATION_PROVIDER,
      ({ credentials, metadata }) => {
        created = !Object.hasOwn(credentials, name)
        return { credentials: { ...credentials, [name]: serializeRcsSender(sender) }, metadata }
      },
      'admin',
    )
    return created
  }

  /** Remove a sender. Returns false when it does not exist */
  async remove(projectId: string, name: string): Promise<boolean> {
    let found = false
    await this.integrations.updateCredentials(
      projectId,
      'rcs',
      RCS_INTEGRATION_PROVIDER,
      ({ credentials, metadata }) => {
        found = Object.hasOwn(credentials, name)
        const { [name]: _removed, ...rest } = credentials
        return { credentials: rest, metadata }
      },
    )
    return found
  }
}
