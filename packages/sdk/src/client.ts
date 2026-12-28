import { MessagesAPI } from './api/messages.js'
import { SlackAPI } from './api/slack.js'
import { TeamsAPI } from './api/teams.js'
import { RcsAPI } from './api/rcs.js'

export interface MaritacaOptions {
  /** API key for authentication */
  apiKey: string
  /** Base URL of the Maritaca API */
  baseUrl: string
}

/**
 * Maritaca SDK client
 */
export class Maritaca {
  public messages: MessagesAPI
  public slack: SlackAPI
  public teams: TeamsAPI
  public rcs: RcsAPI

  constructor(options: MaritacaOptions) {
    if (!options.apiKey) {
      throw new Error('API key is required')
    }

    if (!options.baseUrl) {
      throw new Error('Base URL is required')
    }

    // Remove trailing slash from base URL
    const baseUrl = options.baseUrl.replace(/\/$/, '')

    this.messages = new MessagesAPI(baseUrl, options.apiKey)
    this.slack = new SlackAPI(baseUrl, options.apiKey)
    this.teams = new TeamsAPI(baseUrl, options.apiKey)
    this.rcs = new RcsAPI(baseUrl, options.apiKey)
  }
}

/**
 * Create a new Maritaca client instance
 */
export function createClient(options: MaritacaOptions): Maritaca {
  return new Maritaca(options)
}
