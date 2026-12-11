import { eq, and } from 'drizzle-orm'
import type { DbClient } from '../db/client.js'
import { integrations, type Integration } from '../db/schema.js'
import { encryptCredentials, decryptCredentials } from './encryption.js'
import type { EncryptedData } from '../audit/encryption.js'

export interface IntegrationMetadata {
  teamId?: string
  teamName?: string
  botUserId?: string
  appId?: string
  scope?: string
  [key: string]: unknown
}

/** Credenciais e metadados de uma integração, como `updateCredentials` os lê e grava */
export interface CredentialsUpdate {
  credentials: Record<string, string>
  metadata: IntegrationMetadata
}

export class IntegrationService {
  constructor(
    private db: DbClient,
    private encryptionKey: string,
  ) {}

  /**
   * Upsert an integration (insert or update on conflict)
   * Called after a successful OAuth callback
   */
  async upsert(
    projectId: string,
    channel: string,
    provider: string,
    rawCredentials: Record<string, string>,
    metadata?: IntegrationMetadata,
    installedBy?: string,
  ): Promise<Integration> {
    const encrypted = encryptCredentials(rawCredentials, this.encryptionKey)

    const existing = await this.db
      .select()
      .from(integrations)
      .where(
        and(
          eq(integrations.projectId, projectId),
          eq(integrations.channel, channel),
          eq(integrations.provider, provider),
        ),
      )
      .limit(1)

    if (existing.length > 0) {
      const [updated] = await this.db
        .update(integrations)
        .set({
          credentials: encrypted,
          metadata: metadata ?? existing[0].metadata,
          status: 'active',
          installedAt: new Date(),
          installedBy: installedBy ?? existing[0].installedBy,
          updatedAt: new Date(),
        })
        .where(eq(integrations.id, existing[0].id))
        .returning()
      return updated
    }

    const [created] = await this.db
      .insert(integrations)
      .values({
        projectId,
        channel,
        provider,
        credentials: encrypted,
        metadata,
        status: 'active',
        installedAt: new Date(),
        installedBy,
      })
      .returning()
    return created
  }

  /**
   * Altera parte das credenciais de uma integração sem perder o resto.
   *
   * `upsert` reescreve todas as credenciais; aqui a linha é lida, alterada por
   * `mutate` e gravada numa transação, com a linha travada (`FOR UPDATE`), para
   * que duas alterações simultâneas não apaguem uma à outra. Usado para os
   * webhooks do Teams, um mapa `nome → url` em que cada chamada mexe num nome.
   *
   * Credenciais e metadados de uma integração revogada não são reaproveitados:
   * `mutate` recebe tudo vazio. Se as credenciais resultantes ficarem vazias, a
   * integração é revogada.
   */
  async updateCredentials(
    projectId: string,
    channel: string,
    provider: string,
    mutate: (current: CredentialsUpdate) => CredentialsUpdate,
    installedBy?: string,
  ): Promise<CredentialsUpdate> {
    return this.db.transaction(async (tx) => {
      // Garante que a linha existe, para que o FOR UPDATE abaixo sempre trave
      // alguma coisa. Em corrida, o índice único faz o segundo insert não fazer nada.
      await tx
        .insert(integrations)
        .values({
          projectId,
          channel,
          provider,
          credentials: encryptCredentials({}, this.encryptionKey),
          status: 'revoked',
          installedBy,
        })
        .onConflictDoNothing({
          target: [integrations.projectId, integrations.channel, integrations.provider],
        })

      const [row] = await tx
        .select()
        .from(integrations)
        .where(
          and(
            eq(integrations.projectId, projectId),
            eq(integrations.channel, channel),
            eq(integrations.provider, provider),
          ),
        )
        .for('update')
        .limit(1)

      if (!row) {
        throw new Error(`Integration row for ${channel}/${provider} not found after insert`)
      }

      const wasActive = row.status === 'active'
      const current: CredentialsUpdate = {
        credentials: wasActive
          ? decryptCredentials(row.credentials as EncryptedData, this.encryptionKey)
          : {},
        metadata: wasActive ? { ...((row.metadata as IntegrationMetadata | null) ?? {}) } : {},
      }
      const next = mutate(current)
      const active = Object.keys(next.credentials).length > 0

      await tx
        .update(integrations)
        .set({
          credentials: encryptCredentials(next.credentials, this.encryptionKey),
          metadata: next.metadata,
          status: active ? 'active' : 'revoked',
          installedAt: row.installedAt ?? (active ? new Date() : null),
          installedBy: installedBy ?? row.installedBy,
          updatedAt: new Date(),
        })
        .where(eq(integrations.id, row.id))

      return next
    })
  }

  /**
   * Get the active integration for a project/channel
   */
  async getActive(projectId: string, channel: string): Promise<Integration | null> {
    const [row] = await this.db
      .select()
      .from(integrations)
      .where(
        and(
          eq(integrations.projectId, projectId),
          eq(integrations.channel, channel),
          eq(integrations.status, 'active'),
        ),
      )
      .limit(1)
    return row ?? null
  }

  /**
   * Decrypt and return credentials for a project/channel
   * Returns null if no active integration exists
   */
  async getCredentials(projectId: string, channel: string): Promise<Record<string, string> | null> {
    const integration = await this.getActive(projectId, channel)
    if (!integration) return null
    return decryptCredentials(integration.credentials as EncryptedData, this.encryptionKey)
  }

  /**
   * Revoke an integration (soft delete — sets status to 'revoked')
   */
  async revoke(projectId: string, channel: string): Promise<void> {
    await this.db
      .update(integrations)
      .set({ status: 'revoked', updatedAt: new Date() })
      .where(
        and(
          eq(integrations.projectId, projectId),
          eq(integrations.channel, channel),
          eq(integrations.status, 'active'),
        ),
      )
  }

  /**
   * Get integration status for a project/channel
   */
  async getStatus(projectId: string, channel: string): Promise<{
    active: boolean
    metadata?: IntegrationMetadata
    installedAt?: Date | null
  }> {
    const integration = await this.getActive(projectId, channel)
    if (!integration) {
      return { active: false }
    }
    return {
      active: true,
      metadata: integration.metadata as IntegrationMetadata | undefined,
      installedAt: integration.installedAt,
    }
  }
}
