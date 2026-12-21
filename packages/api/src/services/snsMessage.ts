/**
 * Verification of messages that Amazon SNS posts to HTTP endpoints.
 *
 * The signature proves that a message came from SNS, not from whom: any AWS
 * account can create a topic and point it at our endpoint. Callers must also
 * check `TopicArn` against the topics they expect.
 *
 * @see https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html
 */
import { createVerify } from 'crypto'

export interface SnsMessage {
  Type: 'Notification' | 'SubscriptionConfirmation' | 'UnsubscribeConfirmation'
  MessageId: string
  TopicArn: string
  Message: string
  Timestamp: string
  Subject?: string
  Token?: string
  SubscribeURL?: string
  SignatureVersion: string
  Signature: string
  SigningCertURL: string
}

const REQUEST_TIMEOUT_MS = 5000
const MAX_CACHED_CERTS = 20

const NOTIFICATION_FIELDS = ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'] as const
const CONFIRMATION_FIELDS = [
  'Message',
  'MessageId',
  'SubscribeURL',
  'Timestamp',
  'Token',
  'TopicArn',
  'Type',
] as const
const REQUIRED_FIELDS = [
  'MessageId',
  'TopicArn',
  'Message',
  'Timestamp',
  'SignatureVersion',
  'Signature',
  'SigningCertURL',
] as const
const SIGNATURE_ALGORITHMS: Record<string, string> = { '1': 'RSA-SHA1', '2': 'RSA-SHA256' }

/**
 * Parse the body of an SNS request. Returns null when it is not an SNS message.
 */
export function parseSnsMessage(body: unknown): SnsMessage | null {
  let data = body
  if (typeof body === 'string') {
    try {
      data = JSON.parse(body)
    } catch {
      return null
    }
  }
  if (!data || typeof data !== 'object') return null
  const message = data as Record<string, unknown>

  const confirmation = message.Type === 'SubscriptionConfirmation' || message.Type === 'UnsubscribeConfirmation'
  if (!confirmation && message.Type !== 'Notification') return null
  if (REQUIRED_FIELDS.some((field) => typeof message[field] !== 'string')) return null
  if (confirmation && (typeof message.Token !== 'string' || typeof message.SubscribeURL !== 'string')) return null
  if (message.Subject != null && typeof message.Subject !== 'string') return null

  return message as unknown as SnsMessage
}

/** Whether a URL is served by SNS itself, over https on the default port */
export function isSnsUrl(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  return (
    url.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    /^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/.test(url.hostname)
  )
}

/** Text that SNS signs: the type's fields, in this order, one per line */
export function snsStringToSign(message: SnsMessage): string {
  const fields = message.Type === 'Notification' ? NOTIFICATION_FIELDS : CONFIRMATION_FIELDS
  return fields
    .filter((field) => message[field] != null)
    .map((field) => `${field}\n${message[field]}\n`)
    .join('')
}

/**
 * Verifies SNS signatures, keeping the signing certificates in memory
 */
export class SnsVerifier {
  private certs = new Map<string, string>()

  constructor(private fetchImpl: typeof fetch = fetch) {}

  /**
   * Whether the signature is valid. Throws when the certificate cannot be
   * downloaded, since the message may still be legitimate.
   */
  async verify(message: SnsMessage): Promise<boolean> {
    const algorithm = SIGNATURE_ALGORITHMS[message.SignatureVersion]
    if (!algorithm || !isSnsUrl(message.SigningCertURL)) return false
    if (!new URL(message.SigningCertURL).pathname.endsWith('.pem')) return false

    const cert = await this.certificate(message.SigningCertURL)
    try {
      return createVerify(algorithm)
        .update(snsStringToSign(message), 'utf8')
        .verify(cert, message.Signature, 'base64')
    } catch {
      return false
    }
  }

  /** Confirm a subscription by visiting its `SubscribeURL` */
  async confirmSubscription(message: SnsMessage): Promise<void> {
    if (!message.SubscribeURL || !isSnsUrl(message.SubscribeURL)) {
      throw new Error('SubscribeURL is not an SNS URL')
    }
    await this.get(message.SubscribeURL)
  }

  private async certificate(url: string): Promise<string> {
    const cached = this.certs.get(url)
    if (cached) return cached
    const cert = await this.get(url)
    if (this.certs.size >= MAX_CACHED_CERTS) this.certs.clear()
    this.certs.set(url, cert)
    return cert
  }

  private async get(url: string): Promise<string> {
    const response = await this.fetchImpl(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`SNS answered ${response.status}`)
    return response.text()
  }
}
