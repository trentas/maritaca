/**
 * RCS senders, shared by the API (registration) and the worker (`rcs` channel).
 *
 * An RCS agent belongs to one brand, so senders are registered per project, by
 * name, and the envelope references them by that name (`overrides.rcs.sender`).
 * They live in a single `integrations` row per project, as a map of name to
 * JSON configuration. The provider is part of each sender, so a project can mix
 * providers without one row hiding the other.
 */

/** `provider` of the `integrations` row holding a project's RCS senders */
export const RCS_INTEGRATION_PROVIDER = 'senders'

/** Sender name: lowercase letters, digits, `_` and `-`, up to 64 characters */
export const RCS_SENDER_NAME_PATTERN = /^[a-z0-9_-]{1,64}$/

/** Providers able to send RCS */
export type RcsProviderType = 'aws'

/**
 * AWS End User Messaging sender
 */
export interface AwsRcsSender {
  provider: 'aws'
  /** RCS agent or pool that sends the message (id or ARN) */
  originationIdentity: string
  /** Phone number or sender ID used for the SMS fallback (value, id or ARN) */
  fallbackIdentity?: string
  /** Configuration set whose event destination feeds the status webhook */
  configurationSet?: string
}

export type RcsSender = AwsRcsSender

export type RcsSenderCheck = { ok: true; sender: RcsSender } | { ok: false; reason: string }

const MAX_FIELD_LENGTH = 256
const AWS_ARN = /^arn:aws[a-z-]*:sms-voice:[a-z0-9-]+:\d{12}:([a-z-]+)\/\S+$/
const SENDER_FIELDS = ['provider', 'originationIdentity', 'fallbackIdentity', 'configurationSet']

/** Resource type of an End User Messaging id or ARN (`rcs`, `pool`), if recognized */
function awsIdentityKind(identity: string): 'rcs' | 'pool' | undefined {
  const resource = AWS_ARN.exec(identity)?.[1]
  if (resource) {
    if (resource === 'pool') return 'pool'
    return resource.startsWith('rcs') ? 'rcs' : undefined
  }
  if (/^rcs-[\w-]+$/.test(identity)) return 'rcs'
  if (/^pool-[\w-]+$/.test(identity)) return 'pool'
  return undefined
}

/**
 * Validate a sender configuration received from outside
 */
export function checkRcsSender(input: unknown): RcsSenderCheck {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, reason: 'Sender configuration must be an object' }
  }
  const data = input as Record<string, unknown>

  const unknownField = Object.keys(data).find((key) => !SENDER_FIELDS.includes(key))
  if (unknownField) return { ok: false, reason: `Unknown field: ${unknownField}` }

  if (data.provider !== 'aws') return { ok: false, reason: 'provider must be "aws"' }

  for (const field of ['originationIdentity', 'fallbackIdentity', 'configurationSet']) {
    const value = data[field]
    if (value === undefined && field !== 'originationIdentity') continue
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_FIELD_LENGTH || /\s/.test(value)) {
      return { ok: false, reason: `${field} must be a non-empty string without spaces, up to ${MAX_FIELD_LENGTH} characters` }
    }
  }

  const sender: AwsRcsSender = {
    provider: 'aws',
    originationIdentity: data.originationIdentity as string,
    ...(data.fallbackIdentity !== undefined ? { fallbackIdentity: data.fallbackIdentity as string } : {}),
    ...(data.configurationSet !== undefined ? { configurationSet: data.configurationSet as string } : {}),
  }

  if (!awsIdentityKind(sender.originationIdentity)) {
    return { ok: false, reason: 'originationIdentity must be the id or ARN of an RCS agent (rcs-…) or a pool (pool-…)' }
  }
  if (sender.fallbackIdentity && awsIdentityKind(sender.fallbackIdentity)) {
    return { ok: false, reason: 'fallbackIdentity must be a phone number or sender ID, not an RCS agent or pool' }
  }

  return { ok: true, sender }
}

/** Whether the sender can fall back to SMS: its own identity, or a number from its pool */
export function canRcsSenderFallBack(sender: RcsSender): boolean {
  return Boolean(sender.fallbackIdentity) || awsIdentityKind(sender.originationIdentity) === 'pool'
}

/** Serialize a sender to be stored in `integrations.credentials` */
export function serializeRcsSender(sender: RcsSender): string {
  return JSON.stringify(sender)
}

/** Read a stored sender. Returns null when the value is missing or not valid */
export function parseRcsSender(value: string | undefined): RcsSender | null {
  if (!value) return null
  try {
    const check = checkRcsSender(JSON.parse(value))
    return check.ok ? check.sender : null
  } catch {
    return null
  }
}

export type RcsSenderResolution =
  | { ok: true; name: string; sender: RcsSender }
  | { ok: false; code: 'RCS_SENDER_NOT_FOUND' | 'RCS_SENDER_REQUIRED' | 'RCS_SENDER_INVALID'; message: string }

/**
 * Pick the sender for a message from the project's registered senders.
 *
 * The name is optional only when there is exactly one sender. There is no
 * default beyond that: guessing would deliver one brand's message under another
 * brand's name.
 */
export function resolveRcsSender(
  credentials: Record<string, string> | null | undefined,
  name: string | undefined,
): RcsSenderResolution {
  const names = Object.keys(credentials ?? {})

  if (names.length === 0) {
    return { ok: false, code: 'RCS_SENDER_NOT_FOUND', message: 'No RCS sender is registered for this project' }
  }
  if (name === undefined && names.length > 1) {
    return {
      ok: false,
      code: 'RCS_SENDER_REQUIRED',
      message: 'This project has more than one RCS sender; set overrides.rcs.sender',
    }
  }

  const chosen = name ?? names[0]
  if (!names.includes(chosen)) {
    return {
      ok: false,
      code: 'RCS_SENDER_NOT_FOUND',
      message: `RCS sender "${chosen}" is not registered for this project`,
    }
  }

  const sender = parseRcsSender(credentials![chosen])
  if (!sender) {
    return { ok: false, code: 'RCS_SENDER_INVALID', message: `RCS sender "${chosen}" has an invalid configuration` }
  }
  return { ok: true, name: chosen, sender }
}
