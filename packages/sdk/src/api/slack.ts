import { apiRequest } from './request.js'

export interface ResolveChannelResponse {
  channelId: string
  channelName: string
  isPrivate: boolean
  isMember: boolean
}

export interface JoinChannelResponse {
  channelId: string
  channelName?: string
  joined: boolean
  alreadyMember: boolean
}

/**
 * Slack integration API client.
 *
 * Resolve channel names to rename-proof IDs and have the bot join public
 * channels — the recommended setup flow before delivering by `channelId`.
 */
export class SlackAPI {
  constructor(
    private baseUrl: string,
    private apiKey: string,
  ) {}

  private request<T>(path: string, init: RequestInit, fallbackMessage: string): Promise<T> {
    return apiRequest<T>(this.baseUrl, this.apiKey, path, init, fallbackMessage)
  }

  /**
   * Resolve a Slack channel name to its canonical channel ID.
   * Throws MaritacaAPIError with status 404 when the channel is not found.
   */
  async resolveChannel(channelName: string): Promise<ResolveChannelResponse> {
    return this.request<ResolveChannelResponse>(
      '/v1/integrations/slack/channels/resolve',
      { method: 'POST', body: JSON.stringify({ channelName }) },
      'Failed to resolve Slack channel',
    )
  }

  /**
   * Ask the bot to join a public channel (idempotent).
   * Throws MaritacaAPIError with status 403 for private channels.
   */
  async joinChannel(channelId: string): Promise<JoinChannelResponse> {
    return this.request<JoinChannelResponse>(
      `/v1/integrations/slack/channels/${encodeURIComponent(channelId)}/join`,
      { method: 'POST' },
      'Failed to join Slack channel',
    )
  }
}
