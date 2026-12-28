import { apiRequest } from './request.js'

export interface RcsSenderInfo {
  /** Name to use in `overrides.rcs.sender` */
  name: string
  provider: string
  /** Whether messages from this sender can fall back to SMS */
  fallback: boolean
}

export interface ListRcsSendersResponse {
  senders: RcsSenderInfo[]
}

/**
 * RCS senders registered for the project.
 *
 * Read-only: each sender is tied to a brand, so registration is done by the
 * Maritaca administrator.
 */
export class RcsSendersAPI {
  constructor(
    private baseUrl: string,
    private apiKey: string,
  ) {}

  /** List the project's senders */
  async list(): Promise<ListRcsSendersResponse> {
    return apiRequest(
      this.baseUrl,
      this.apiKey,
      '/v1/integrations/rcs/senders',
      { method: 'GET' },
      'Failed to list RCS senders',
    )
  }
}

/**
 * RCS integration API client.
 */
export class RcsAPI {
  public senders: RcsSendersAPI

  constructor(baseUrl: string, apiKey: string) {
    this.senders = new RcsSendersAPI(baseUrl, apiKey)
  }
}
