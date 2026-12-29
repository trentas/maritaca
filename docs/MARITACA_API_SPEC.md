# Maritaca API Specification

Reference document for integrating applications with Maritaca as a messaging client.

## Overview

- **Base URL**: configurable (e.g. `http://localhost:7377` or your deployment URL)
- **Prefix**: `/v1` for all message endpoints
- **Content-Type**: `application/json`
- **Authentication**: Bearer token (API key)

## Authentication

All requests to `/v1/*` endpoints must send the header:

```
Authorization: Bearer <API_KEY>
```

- The API key is tied to a project in Maritaca.
- Missing or invalid header returns `401 Unauthorized`.
- Authentication error responses:
  - `Missing or invalid Authorization header`
  - `API key is required`
  - `Invalid API key`

## Endpoints

### POST /v1/messages

Creates and enqueues a message for delivery on one or more channels.

**Headers**

| Header             | Required | Description                    |
|--------------------|----------|-------------------------------|
| `Authorization`    | Yes      | `Bearer <API_KEY>`            |
| `Content-Type`     | Yes      | `application/json`            |

**Body (envelope)**

JSON object validated by the core schema (Zod). Main fields:

| Field             | Type                    | Required | Description |
|-------------------|-------------------------|----------|-------------|
| `idempotencyKey`  | string (min 1)          | Yes      | Idempotency key (per project). |
| `sender`          | object                  | Yes      | Sender (name, email). |
| `recipient`       | object \| object[]      | Yes      | Single recipient or array of recipients. |
| `channels`        | string[]                | Yes      | One or more of: `email`, `slack`, `push`, `web`, `sms`, `rcs`, `whatsapp`, `telegram`, `teams`. |
| `payload`         | object                  | Yes      | Content: `text` (required), `title`, `html` optional. |
| `metadata`        | object                  | No       | Optional metadata. |
| `overrides`       | object                  | No       | Per-channel overrides. |
| `scheduleAt`      | string (ISO 8601)       | No       | Scheduled send time. |
| `priority`        | string                  | No       | `low`, `normal`, `high`. |
| `sensitive`       | boolean                 | No       | Content must not outlive delivery, e.g. one-time codes. `sms` and `rcs` channels only. See below. |
| `expiresAt`       | string (ISO 8601 with timezone) | No | Absolute deadline. Past it, no provider is called and the message ends as `expired`. Must be after `scheduleAt`. |

**Sensitive messages and expiration**

With `sensitive: true`:

| Where | What is kept |
|-------|--------------|
| `messages`, `events` and `GET /v1/messages/:id` | `idempotencyKey`, `sender`, channels, SMS overrides, RCS sender and `ttl`, dates, masked phone number and `metadata.textLength`. `payload.text` becomes `[redacted]`; `title`, `html`, RCS cards, buttons, media and fallback text, the original `metadata` and other recipient fields are dropped. |
| Provider errors (attempts, events, logs, spans) | Only error codes. The provider's message is replaced by `[redacted]`. |
| Queue job (Redis) | Full content until the job finishes. It is removed on success, final failure or expiration. |

The content stays in Redis while the job waits, including when no worker is running: the deadline is checked when a worker picks the job. Restrict access to Redis and consider its persistence files and backups. The SMS or RCS provider keeps its own records. Do not put the content in `idempotencyKey` or `sender`.

What is kept stays until the operator's retention period, `SENSITIVE_RETENTION_DAYS` in the worker. After that, the message returns `404` and its `idempotencyKey` can be used again. Unset, the default, keeps it with no time limit.

The `201` response carries `sensitive: true` when the server honors the field. Servers older than this feature ignore it silently, so check the response.

`expiresAt` works with or without `sensitive`, on every channel. It is checked before the first dispatch and before each retry. A request already handed to the provider is not recalled. If another channel had already delivered, the message ends as `partially_delivered`, with a `message.expired` event for the channel that expired.

On `rcs`, the deadline also limits what AWS does after accepting the message:

- `overrides.rcs.ttl` is shortened to the time left, so AWS stops trying at `expiresAt`, or after 28 hours if that comes first.
- With less than 25 seconds left, the message fails with `RCS_INVALID_REQUEST`: AWS does not accept a shorter `ttl`.
- AWS sends the SMS fallback when the `ttl` ends. To keep an expired SMS from going out, the fallback is used only when `ttl` is set and ends before `expiresAt`. For a code valid for 5 minutes, `ttl: 60` leaves 4 minutes for the SMS.
- `overrides.rcs.fallback` as an object requires `ttl` when `expiresAt` is set. On a late retry with less time left than `ttl`, only the RCS is sent.

**Sender**

```json
{
  "name": "string (optional)",
  "email": "string email (optional)"
}
```

**Recipient** (depends on channel; at least one identifier per channel used)

- **Email**: `recipient.email` (string, email).
- **Slack**: `recipient.slack` — at least one of: `userId`, `channelId`, `channelName`, `email`.
- **SMS**: `recipient.sms.phoneNumber` (E.164, e.g. `+5511999999999`).
- **RCS**: `recipient.rcs.phoneNumber` (E.164).
- **WhatsApp**: `recipient.whatsapp.phoneNumber` (E.164).
- **Telegram**: `recipient.telegram.chatId` (string or number); `username` optional.
- **Microsoft Teams**: `recipient.teams.webhook` — name of a webhook registered with `PUT /v1/integrations/teams/webhooks/:name` (`a-z`, `0-9`, `_`, `-`, up to 64 characters). Any other field, such as a URL, is rejected: webhook URLs are never accepted in the envelope.
- **Push (mobile)**: `recipient.push` — either `endpointArn` or `deviceToken` + `platform` (`APNS`, `APNS_SANDBOX`, `GCM`).
- **Web Push**: `recipient.web` — `endpoint`, `keys.p256dh`, `keys.auth`; `expirationTime` optional. `endpoint` is the subscription URL from the browser's push service: it must be `https:` on a domain name (e.g. `https://fcm.googleapis.com/...`); `http:`, `localhost` and IP addresses are rejected.

**Payload**

```json
{
  "title": "string (optional)",
  "text": "string (required)",
  "html": "string (optional)"
}
```

**Channel overrides** (all optional)

- **email**: `subject`, `provider` (`resend` \| `ses` \| `mock`).
- **slack**: `blocks` (array).
- **sms**: `provider` (`sns` \| `twilio`), `messageType` (`Transactional` \| `Promotional`), `senderId` (max 11 characters; ignored when the worker sends through a [pool](./aws-sns-sms.md#23-sending-through-a-pool)).
- **rcs** (unknown fields are rejected):
  - `sender`: name of a sender registered for the project (`a-z`, `0-9`, `_`, `-`, up to 64 characters). Optional when the project has exactly one.
  - `ttl`: seconds AWS tries to deliver over RCS, 25 to 100800 (28 hours). When it expires, the SMS fallback is sent.
  - `fallback`: `false` turns SMS fallback off; `{ "text": "..." }` sets the SMS text (at most 1600 characters). By default the SMS is `title: text` plus the URLs of the buttons, when the sender has an SMS identity.
  - `mediaUrl`: `https` URL of an image or video. The message is sent as a card.
  - `card`: `title` (default `payload.title`), `description` (default `payload.text`), `orientation` (`vertical` \| `horizontal`; default `vertical`). The message is sent as a card.
  - `suggestions`: buttons, `{ "type": "openUrl", "text", "url" }` (`https` only) or `{ "type": "dial", "text", "phoneNumber" }`. `text` has at most 25 characters. Up to 11 buttons, or 4 on a card.
- **whatsapp**: `contentSid`, `contentVariables`, `mediaUrl`.
- **push**: `badge`, `sound`, `data`, `ttl`.
- **web**: `icon`, `badge`, `image`, `tag`, `renotify`, `requireInteraction`, `vibrate`, `actions`, `data`, `ttl`, `urgency` (`very-low` \| `low` \| `normal` \| `high`).
- **telegram**: `parseMode` (`HTML` \| `MarkdownV2`), `disableNotification`, `replyToMessageId`.
- **teams**: `card` (a full Adaptive Card object with `type: "AdaptiveCard"`, at most 28 KB; replaces the card generated from the payload), `cardVersion` (version of the generated card, e.g. `1.5`; default `1.4`).

URL fields (`slack.iconUrl`, `whatsapp.mediaUrl`, `web.icon`, `web.badge`, `web.image`) must be absolute `http:` or `https:` URLs; other schemes (`javascript:`, `data:`, `mailto:`…) are rejected.

**Success response**: `201 Created`

```json
{
  "messageId": "string (CUID2)",
  "status": "string (e.g. pending)",
  "channels": ["string"]
}
```

**Errors**

- `400`: invalid body — `error: "Validation Error"`, `message: "Invalid envelope format"`, `details`: one entry per problem, `{ "path": ["recipient", "email"], "code": "invalid_format", "message": "Invalid email address" }`. Only `path`, `code` and `message` are part of the contract; `code` and `message` come from the validator and may change wording between releases, so match on `path`.
- `401`: not authenticated or project not identified.
- `429`: rate limit exceeded (see Rate limiting).
- `500`: internal error — `error: "Internal Server Error"`, `message: "Failed to create message"`. In development, the response may include a `detail` field with the underlying error (e.g. database or Redis connection failure). Check API logs and ensure PostgreSQL and Redis are running and reachable (`DATABASE_URL`, `REDIS_URL`); you can use `GET /health` to verify connectivity.

**Idempotency**: The pair `(projectId, idempotencyKey)` is unique. Resubmitting with the same key returns the same `messageId` and status of the existing record (201 with existing record data).

---

### GET /v1/messages/:id

Returns a message, its events, attempts, and provider status (e.g. Resend delivery status).

**Headers**

| Header          | Required | Description             |
|-----------------|----------|-------------------------|
| `Authorization` | Yes      | `Bearer <API_KEY>`      |

**Path parameters**

| Name | Type   | Description      |
|------|--------|------------------|
| `id` | string | Message ID (CUID2). |

**Success response**: `200 OK`

```json
{
  "id": "string",
  "status": "string",
  "envelope": { },
  "events": [
    {
      "id": "string",
      "type": "string (e.g. message.accepted, message.queued, message.delivered)",
      "channel": "string (optional)",
      "provider": "string (optional)",
      "payload": "object (optional)",
      "createdAt": "string ISO 8601"
    }
  ],
  "attempts": [
    {
      "id": "string",
      "channel": "string",
      "provider": "string",
      "status": "string",
      "externalId": "string (optional)",
      "providerLastEvent": "string (optional, e.g. delivered, bounced)"
    }
  ],
  "providerStatus": {
    "email": {
      "resend": { "last_event": "string (e.g. delivered, bounced, delivery_delayed)" }
    },
    "rcs": {
      "aws": { "last_event": "string (e.g. delivered, read, fallback_delivered)" }
    }
  }
}
```

- **attempts**: Per-channel delivery attempts; `externalId` is the provider's id (e.g. Resend email id); `providerLastEvent` is updated via webhooks or on-demand fetch. For SMS, a delivered attempt means that the provider accepted the message. What the carrier answered is in the provider's own log, under the same id ([AWS](./aws-sns-sms.md#24-delivery-log-and-alarm)).
- **providerStatus**: Aggregated provider delivery status. When email is sent via Resend and status is known (webhook or on-demand), `providerStatus.email.resend.last_event` is set (e.g. `delivered`, `bounced`, `delivery_delayed`, `sent`, `failed`). When RCS is sent via AWS, `providerStatus.rcs.aws.last_event` is one of the values below; it needs the [webhook](#post-webhooksawsrcs), otherwise it stays `sent`.

On `rcs`, the message's own `status: delivered` means that AWS **accepted** it, not that the phone received it. It does not change when the events arrive. To know whether the person got the message, read `providerStatus.rcs.aws.last_event`. If it is still `sent`, the delivery is unknown.

| RCS status | Meaning |
|------------|---------|
| `sent` | Accepted by AWS or by the carrier |
| `failed` | Not delivered over RCS |
| `fallback_sent` | Sent as SMS. Final when the carrier does not confirm delivery |
| `fallback_failed` | Not delivered over RCS nor SMS |
| `fallback_delivered` | Delivered as SMS |
| `delivered` | Delivered over RCS |
| `read` | Read over RCS |

The status only moves down this table, so late or repeated events do not undo it. Every event is also listed in `events` as `attempt.status`, with `payload.status`, `payload.via` (`rcs` or `sms`) and what AWS reported (`awsStatus`, `eventType`, `description`). With several recipients in one message, `last_event` follows only the recipient in `externalId`; send one message per recipient to track each one.

Event order: `message.accepted` (persisted) is emitted first; `message.queued` (enqueued for delivery) is emitted only when the message is newly created, not on idempotency hit.

**Errors**

- `401`: not authenticated.
- `404`: message not found or belongs to another project — `error: "Not Found"`, `message: "Message not found"`.
- `500`: internal error.

---

### GET /health

Health check (no authentication). Used for readiness/liveness.

**Success response**: `200` when healthy, `503` when degraded.

```json
{
  "status": "ok | degraded",
  "timestamp": "string ISO 8601",
  "checks": {
    "database": { "status": "ok | error", "latencyMs": number, "error": "string (optional)" },
    "redis": { "status": "ok | error", "latencyMs": number, "error": "string (optional)" }
  }
}
```

## Microsoft Teams webhooks

Per-project registry of Workflows webhook URLs, used by the `teams` channel.
Authenticated with the project API key, like `/v1/messages`. URLs are stored
encrypted and are never returned; responses carry only the name and the host.

- `500 Configuration Error` on every route when `INTEGRATION_ENCRYPTION_KEY` is not configured.
- `400 Invalid Webhook Name` when `:name` is not `a-z`, `0-9`, `_`, `-` (up to 64 characters).

### PUT /v1/integrations/teams/webhooks/:name

Create or replace the URL for `name`. Body: `{ "url": "https://..." }`.

The URL must use `https` on the default port, without credentials, on a host
listed in `TEAMS_WEBHOOK_ALLOWED_HOSTS` (default:
`environment.api.powerplatform.com` and its subdomains). Otherwise:
`400 Invalid Webhook URL`.

**Response**: `201 Created` (new name) or `200 OK` (URL replaced)

```json
{
  "name": "alerts",
  "host": "default1234.ab.environment.api.powerplatform.com",
  "createdAt": "2026-12-11T12:00:00.000Z",
  "updatedAt": "2026-12-11T12:00:00.000Z",
  "created": true
}
```

### GET /v1/integrations/teams/webhooks

```json
{
  "webhooks": [
    {
      "name": "alerts",
      "host": "default1234.ab.environment.api.powerplatform.com",
      "createdAt": "2026-12-11T12:00:00.000Z",
      "updatedAt": "2026-12-11T12:00:00.000Z"
    }
  ]
}
```

### DELETE /v1/integrations/teams/webhooks/:name

Remove one webhook; the others are kept. `200 OK` with
`{ "name": "alerts", "status": "deleted" }`, or `404 Not Found`.

### POST /v1/integrations/teams/webhooks/:name/test

Post a test card to the webhook now and report what Workflows answered.
Workflows does not confirm delivery of regular messages, so this is how a caller
checks a webhook when registering it. A refusal by Workflows still returns
`200 OK`, with `ok: false`:

```json
{ "name": "alerts", "host": "…", "ok": false, "status": 403, "error": "Forbidden: …" }
```

- `404 Not Found` when the name is not registered.
- `400 Invalid Webhook URL` when the stored URL is no longer allowed by `TEAMS_WEBHOOK_ALLOWED_HOSTS`.

## RCS senders

An RCS sender is a name for an RCS agent in AWS End User Messaging, plus the number used for SMS fallback. Senders are registered per project with the [admin credential](#admin-api): all projects share one AWS account, so a project that could register its own sender could send as another project's brand. See [aws-rcs.md](./aws-rcs.md).

### PUT /v1/admin/projects/:projectId/rcs/senders/:name

Create or replace a sender. `name` uses `a-z`, `0-9`, `_` and `-` (up to 64 characters).

**Body**

| Field | Required | Description |
|-------|----------|-------------|
| `provider` | Yes | `aws` |
| `originationIdentity` | Yes | RCS agent (`rcs-…`) or pool (`pool-…`), as an id or ARN |
| `fallbackIdentity` | No | Phone number, sender ID or its id/ARN, for SMS fallback. Without it only a pool can fall back |
| `configurationSet` | No | Configuration set that publishes delivery events |

**Success response**: `201` when created, `200` when replaced

```json
{
  "projectId": "tenant-acme",
  "name": "notices",
  "provider": "aws",
  "originationIdentity": "rcs-a1b2c3d4",
  "fallbackIdentity": "+15551234567",
  "configurationSet": "maritaca",
  "created": true
}
```

- `400` when the name or the body is invalid (`message` says why). The identities are not checked against AWS.
- `500` when `INTEGRATION_ENCRYPTION_KEY` is not configured.

### GET /v1/admin/projects/:projectId/rcs/senders

List a project's senders: `{ "projectId", "senders": [ … ] }`, each one with `name` and the fields above.

### DELETE /v1/admin/projects/:projectId/rcs/senders/:name

Remove one sender: `{ "projectId", "name", "status": "deleted" }`. `404` when the name is not registered.

### GET /v1/integrations/rcs/senders

With a project API key, list the project's own senders, without AWS identities:

```json
{ "senders": [{ "name": "notices", "provider": "aws", "fallback": true }] }
```

`fallback` tells whether messages from this sender can fall back to SMS.

## Admin API

Provisioning endpoints to mint project-scoped API keys at runtime — the HTTP
equivalent of the `create-api-key` CLI. Intended for multi-tenant consumers that
create **one Maritaca project / API key per downstream tenant** at onboarding.

Gated behind a dedicated `ADMIN_API_KEY` bearer credential, **distinct from
project API keys**, so a normal project key cannot create or revoke keys:

```
Authorization: Bearer <ADMIN_API_KEY>
```

- `503 Service Unavailable` when `ADMIN_API_KEY` is not configured.
- `401 Unauthorized` when the Authorization header is missing or malformed.
- `403 Forbidden` when a bearer token is present but is not the admin key
  (e.g. a project API key).

### POST /v1/admin/api-keys

Create an API key bound to a project. The plaintext key is returned **exactly
once** and is never retrievable again (only a bcrypt hash + lookup prefix are stored).

**Body**

```json
{ "projectId": "tenant-acme" }
```

**Success response**: `201`

```json
{
  "id": "string",
  "projectId": "string",
  "apiKey": "maritaca_…",
  "keyPrefix": "string (16 hex chars)",
  "createdAt": "string ISO 8601"
}
```

- `400 Bad Request` when `projectId` is missing or empty.

### GET /v1/admin/api-keys?projectId=…

List a project's API keys (metadata only — the secret is never returned).

**Success response**: `200`

```json
{
  "projectId": "string",
  "apiKeys": [
    { "id": "string", "projectId": "string", "keyPrefix": "string", "createdAt": "string ISO 8601" }
  ]
}
```

- `400 Bad Request` when the `projectId` query parameter is missing.

### DELETE /v1/admin/api-keys/:id

Revoke (delete) an API key by id.

**Success response**: `200`

```json
{ "status": "revoked", "id": "string" }
```

- `404 Not Found` when no key matches the id.

## Internal errors

Any unhandled error answers with its `5xx` status and a fixed body, without the underlying error:

```json
{ "statusCode": 500, "error": "Internal Server Error", "message": "Internal error" }
```

The full error goes to the API logs. With `NODE_ENV=development` the body also carries a `detail` field with the original message. `4xx` responses are unchanged.

## Rate limiting

- Applied by `projectId` (authenticated requests) or by IP (when not authenticated).
- Configurable on the server (e.g. 100 requests per minute).
- Response headers: `x-ratelimit-limit`, `x-ratelimit-remaining`, `x-ratelimit-reset`, `retry-after`.
- When exceeded: `429 Too Many Requests`:
  - `error: "Too Many Requests"`
  - `message`: indicates when to retry
  - `retryAfter`: seconds

The `/health` endpoint is not rate limited.

## Webhooks

### POST /webhooks/resend

Receives Resend delivery events (e.g. `email.delivered`, `email.bounced`) to update provider status. No authentication; requests are verified using Svix signatures.

**Configuration**

1. Set `RESEND_WEBHOOK_SECRET` (format `whsec_...`) from Resend Dashboard > Webhooks > [your webhook] > Signing secret.
2. In Resend Dashboard, create a webhook and set the URL to your API base + `/webhooks/resend` (e.g. `https://api.example.com/webhooks/resend`).

**Headers** (sent by Resend)

| Header            | Description                    |
|-------------------|--------------------------------|
| `svix-id`         | Unique message identifier      |
| `svix-timestamp`  | Unix timestamp of the attempt  |
| `svix-signature`  | Base64-encoded signature       |

**Body**: JSON with `type` (e.g. `email.delivered`, `email.bounced`) and `data.email_id` (Resend email id). The API verifies the signature with the raw body and updates `attempts.provider_last_event` for the attempt whose `external_id` matches `data.email_id`. GET /v1/messages/:id then returns this status in `providerStatus.email.resend.last_event`.

**Responses**

- `200`: Event received (and processed if a matching attempt was found).
- `400`: Missing or invalid Svix headers, or invalid signature.
- `503`: `RESEND_WEBHOOK_SECRET` not configured.

### POST /webhooks/aws/rcs

Receives RCS and fallback SMS events that AWS End User Messaging publishes to an SNS topic. No API key: a request is accepted when its topic is listed in `AWS_RCS_EVENTS_TOPIC_ARN` **and** its SNS signature (version 1 or 2) is valid. Subscriptions of listed topics are confirmed automatically. Keep raw message delivery off, because it removes the signature. Setup: [aws-rcs.md](./aws-rcs.md).

**Responses**

- `200`: received (also when the event is not about a message of this deployment).
- `400`: not an SNS message.
- `403`: topic not listed, or invalid signature.
- `503`: `AWS_RCS_EVENTS_TOPIC_ARN` not configured, or SNS could not be reached to verify or confirm. SNS retries.

## Supported channels

| Channel        | Value in `channels` array |
|----------------|---------------------------|
| Email          | `email`                   |
| Slack          | `slack`                   |
| SMS            | `sms`                     |
| RCS            | `rcs`                     |
| WhatsApp       | `whatsapp`                |
| Telegram       | `telegram`                |
| Microsoft Teams | `teams`                  |
| Push (mobile)  | `push`                    |
| Web Push       | `web`                     |

## SDK usage (optional)

For Node/TypeScript projects, you can use the `@maritaca/sdk` package:

```ts
import { Maritaca } from '@maritaca/sdk'

const client = new Maritaca({
  apiKey: process.env.MARITACA_API_KEY!,
  baseUrl: 'https://your-maritaca-api.example.com'
})

// Send message
const { messageId, status, channels } = await client.messages.send({
  idempotencyKey: 'uniq-key-123',
  channels: ['email'],
  sender: { name: 'App', email: 'noreply@example.com' },
  recipient: { email: 'user@example.com' },
  payload: { title: 'Hello', text: 'Plain text content' }
})

// Get message
const message = await client.messages.get(messageId)
```

SDK errors: `MaritacaAPIError` (4xx/5xx responses), `MaritacaNetworkError` (network failure), `MaritacaError` (base).

## Minimal example (cURL)

```bash
curl -X POST "${MARITACA_BASE_URL}/v1/messages" \
  -H "Authorization: Bearer ${MARITACA_API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{
    "idempotencyKey": "minimal-1",
    "channels": ["email"],
    "sender": { "name": "App", "email": "noreply@example.com" },
    "recipient": { "email": "user@example.com" },
    "payload": { "text": "Minimal message" }
  }'
```

---

*Specification derived from the Maritaca repository (Fastify API, core validation, and SDK).*
