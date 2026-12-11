import { apiRequest } from './request.js'

export interface TeamsWebhook {
  name: string
  /** Host da URL (a URL inteira nunca volta da API) */
  host: string
  createdAt: string
  updatedAt: string
}

export interface SetTeamsWebhookResponse extends TeamsWebhook {
  /** `true` quando o nome foi criado agora, `false` quando a URL foi trocada */
  created: boolean
}

export interface ListTeamsWebhooksResponse {
  webhooks: TeamsWebhook[]
}

export interface DeleteTeamsWebhookResponse {
  name: string
  status: 'deleted'
}

export interface TestTeamsWebhookResponse {
  name: string
  host: string
  /** `true` quando o Workflows aceitou o card de teste */
  ok: boolean
  /** Código HTTP devolvido pelo Workflows (ausente em falha de rede) */
  status?: number
  error?: string
}

/**
 * Webhooks do Workflows cadastrados no projeto.
 *
 * A URL do webhook carrega a assinatura que autoriza postar no canal: ela é
 * cadastrada aqui uma vez e as mensagens a referenciam pelo nome
 * (`recipient.teams.webhook`).
 */
export class TeamsWebhooksAPI {
  constructor(
    private baseUrl: string,
    private apiKey: string,
  ) {}

  private path(name: string): string {
    return `/v1/integrations/teams/webhooks/${encodeURIComponent(name)}`
  }

  /** Cria ou troca a URL do webhook com esse nome */
  async set(name: string, url: string): Promise<SetTeamsWebhookResponse> {
    return apiRequest(
      this.baseUrl,
      this.apiKey,
      this.path(name),
      { method: 'PUT', body: JSON.stringify({ url }) },
      'Failed to save Teams webhook',
    )
  }

  /** Lista os webhooks do projeto (sem as URLs) */
  async list(): Promise<ListTeamsWebhooksResponse> {
    return apiRequest(
      this.baseUrl,
      this.apiKey,
      '/v1/integrations/teams/webhooks',
      { method: 'GET' },
      'Failed to list Teams webhooks',
    )
  }

  /** Remove o webhook. Lança MaritacaAPIError com status 404 se não existir */
  async remove(name: string): Promise<DeleteTeamsWebhookResponse> {
    return apiRequest(
      this.baseUrl,
      this.apiKey,
      this.path(name),
      { method: 'DELETE' },
      'Failed to delete Teams webhook',
    )
  }

  /**
   * Publica um card de teste no webhook. A falha do Workflows volta em
   * `ok: false`, não como exceção.
   */
  async test(name: string): Promise<TestTeamsWebhookResponse> {
    return apiRequest(
      this.baseUrl,
      this.apiKey,
      `${this.path(name)}/test`,
      { method: 'POST' },
      'Failed to test Teams webhook',
    )
  }
}

/**
 * Microsoft Teams integration API client.
 */
export class TeamsAPI {
  public webhooks: TeamsWebhooksAPI

  constructor(baseUrl: string, apiKey: string) {
    this.webhooks = new TeamsWebhooksAPI(baseUrl, apiKey)
  }
}
