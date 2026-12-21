// Main client
export { Maritaca, createClient, type MaritacaOptions } from './client.js'

// API classes
export { MessagesAPI } from './api/messages.js'
export type {
  SendMessageResponse,
  GetMessageResponse,
} from './api/messages.js'
export { SlackAPI } from './api/slack.js'
export { TeamsAPI, TeamsWebhooksAPI } from './api/teams.js'
export type {
  TeamsWebhook,
  SetTeamsWebhookResponse,
  ListTeamsWebhooksResponse,
  DeleteTeamsWebhookResponse,
  TestTeamsWebhookResponse,
} from './api/teams.js'
export { RcsAPI, RcsSendersAPI } from './api/rcs.js'
export type { RcsSenderInfo, ListRcsSendersResponse } from './api/rcs.js'
export type {
  ResolveChannelResponse,
  JoinChannelResponse,
} from './api/slack.js'

// Errors
export {
  MaritacaError,
  MaritacaAPIError,
  MaritacaValidationError,
  MaritacaNetworkError,
} from './errors.js'

// Types
export * from './types.js'
