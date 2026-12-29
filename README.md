<p align="center">
  <img src="assets/favicon.svg" alt="Maritaca" width="200">
</p>

# Maritaca

A self-hosted, event-oriented notification API for multi-channel notifications with a focus on developer experience.

Maritaca is to notifications what Resend is to email: simple, predictable, well-typed, easy to debug, and extensible through providers.

## Supported Channels

| Channel | Providers | Use Case |
|---------|-----------|----------|
| **email** | Resend, AWS SES | Transactional emails, marketing |
| **slack** | Slack API | Team notifications, alerts |
| **sms** | AWS SNS, Twilio | OTP codes, urgent alerts |
| **rcs** | AWS End User Messaging | Branded messages with cards and buttons, SMS fallback |
| **whatsapp** | Twilio | Customer messaging, support |
| **telegram** | Telegram Bot API | Bots, groups, channels |
| **teams** | Microsoft Teams (Workflows webhooks) | Channel and chat alerts |
| **push** | AWS SNS | Mobile apps (iOS/Android) |
| **web** | Web Push | Browser notifications |

## Features

- **Multi-channel**: Email, Slack, SMS, RCS, WhatsApp, Telegram, Microsoft Teams, Push (mobile & web)
- **Event-first architecture**: Every notification generates explicit, queryable events
- **Provider-agnostic**: Swap providers without changing application code
- **GDPR/LGPD compliant**: Audit logs with encrypted PII, data retention policies
- **Self-hosted**: No mandatory external SaaS dependencies
- **Idempotent by design**: Safe retries, no duplicate notifications
- **Observable**: OpenTelemetry traces, metrics, and logs built-in
- **Type-safe**: Full TypeScript support with Zod validation
- **Production-ready**: Health checks, rate limiting, LRU caching

## Architecture

Maritaca is built as a monorepo with 4 packages:

| Package | Description |
|---------|-------------|
| **@maritaca/core** | Types, validation, database schema, audit service |
| **@maritaca/api** | Fastify HTTP API server |
| **@maritaca/worker** | BullMQ workers for notifications and maintenance |
| **@maritaca/sdk** | TypeScript client library |

```
┌─────────────┐     ┌─────────────┐     ┌─────────────┐
│   Client    │────▶│  API Server │────▶│    Redis    │
│  (SDK/HTTP) │     │  (Fastify)  │     │  (BullMQ)   │
└─────────────┘     └─────────────┘     └──────┬──────┘
                           │                   │
                           ▼                   ▼
                    ┌─────────────┐     ┌─────────────┐
                    │  PostgreSQL │◀────│   Worker    │
                    │  (messages) │     │ (providers) │
                    └─────────────┘     └─────────────┘
```

## Quick Start

### Prerequisites

- Node.js 26 LTS
- pnpm 11+
- Docker and Docker Compose
- PostgreSQL 15+
- Redis 7+

### Installation

```bash
# Clone and install
git clone https://github.com/trentas/maritaca.git
cd maritaca
pnpm install

# Configure environment
cp .env.example .env
# Edit .env with your settings (see .env.example for all options)

# Start services
docker-compose up -d

# Apply schema to database (from repo root)
pnpm db:push

# Create API key
pnpm create-api-key
```

**Troubleshooting "Failed to create message"**: If the API returns this error, the API server logs the underlying cause. Common causes: PostgreSQL or Redis not running or unreachable. Ensure `docker-compose up -d` is running and `DATABASE_URL` / `REDIS_URL` in `.env` match. Check connectivity with `GET http://localhost:7377/health`; if `database` or `redis` show `"status":"error"`, fix those services first. In development, the API may include a `detail` field in the error response with the underlying error message.

### Send your first notification

```typescript
import { Maritaca } from '@maritaca/sdk'

const maritaca = new Maritaca({
  apiKey: process.env.MARITACA_API_KEY,
  baseUrl: 'http://localhost:7377'
})

// Email
await maritaca.messages.send({
  idempotencyKey: 'welcome-user-456',
  channels: ['email'],
  sender: { name: 'Acme', email: 'hello@acme.com' },
  recipient: { email: 'customer@example.com' },
  payload: {
    title: 'Welcome!',
    text: 'Thanks for signing up.',
    html: '<h1>Welcome!</h1>'
  }
})

// Slack
await maritaca.messages.send({
  idempotencyKey: 'order-confirmed',
  channels: ['slack'],
  sender: { name: 'Order Bot' },
  recipient: { slack: { channelName: 'orders' } },
  payload: { text: 'Order #123 confirmed!' }
})

// SMS
await maritaca.messages.send({
  idempotencyKey: 'otp-789',
  channels: ['sms'],
  sender: { name: 'Acme' },
  recipient: { sms: { phoneNumber: '+5511999999999' } },
  payload: { text: 'Your code is 123456' }
})

// WhatsApp
await maritaca.messages.send({
  idempotencyKey: 'whatsapp-order',
  channels: ['whatsapp'],
  sender: { name: 'Acme' },
  recipient: { whatsapp: { phoneNumber: '+5511999999999' } },
  payload: { title: 'Order Update', text: 'Your order shipped!' },
  overrides: {
    whatsapp: { contentSid: 'HX1234...' } // Template for initiation
  }
})

// Web Push (Browser)
await maritaca.messages.send({
  idempotencyKey: 'web-push-alert',
  channels: ['web'],
  sender: { name: 'Acme' },
  recipient: {
    web: {
      endpoint: 'https://fcm.googleapis.com/fcm/send/...',
      keys: { p256dh: '...', auth: '...' }
    }
  },
  payload: { title: 'New Message', text: 'You have a notification' }
})

// Mobile Push (iOS/Android)
await maritaca.messages.send({
  idempotencyKey: 'mobile-push',
  channels: ['push'],
  sender: { name: 'Acme' },
  recipient: {
    push: { deviceToken: 'abc123...', platform: 'APNS' }
  },
  payload: { title: 'New Order', text: 'Order #456 received' },
  overrides: { push: { badge: 1, sound: 'default' } }
})

// Telegram
await maritaca.messages.send({
  idempotencyKey: 'telegram-alert',
  channels: ['telegram'],
  sender: { name: 'Alert Bot' },
  recipient: { telegram: { chatId: 123456789 } },
  payload: { title: 'Server Alert', text: 'CPU usage above 90%' },
  overrides: { telegram: { parseMode: 'HTML', disableNotification: false } }
})

// RCS (senders are registered by the admin; falls back to SMS)
await maritaca.messages.send({
  idempotencyKey: 'order-shipped',
  channels: ['rcs'],
  sender: { name: 'Acme' },
  recipient: { rcs: { phoneNumber: '+5511999999999' } },
  payload: { title: 'Order shipped', text: 'It arrives tomorrow.' },
  overrides: {
    rcs: {
      sender: 'notices',
      mediaUrl: 'https://example.com/box.png',
      suggestions: [{ type: 'openUrl', text: 'Track order', url: 'https://example.com/t/123' }]
    }
  }
})

// Microsoft Teams (register the webhook once, then send by name)
await maritaca.teams.webhooks.set('alerts', process.env.TEAMS_ALERTS_WEBHOOK_URL!)
await maritaca.messages.send({
  idempotencyKey: 'teams-alert',
  channels: ['teams'],
  sender: { name: 'Alerts' },
  recipient: { teams: { webhook: 'alerts' } },
  payload: { title: 'Server Alert', text: 'CPU usage above **90%**' }
})

// Multi-channel (same message, multiple channels)
await maritaca.messages.send({
  idempotencyKey: 'urgent-alert',
  channels: ['email', 'sms', 'slack'],
  sender: { name: 'Alerts', email: 'alerts@acme.com' },
  recipient: {
    email: 'admin@acme.com',
    sms: { phoneNumber: '+5511999999999' },
    slack: { channelName: 'alerts' }
  },
  payload: { title: 'Server Down', text: 'Production is unreachable!' }
})
```

### Using cURL

```bash
# Email
curl -X POST http://localhost:7377/v1/messages \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "idempotencyKey": "email-123",
    "channels": ["email"],
    "sender": { "name": "Acme", "email": "noreply@acme.com" },
    "recipient": { "email": "user@example.com" },
    "payload": { "title": "Welcome!", "text": "Thanks for joining." }
  }'

# SMS via Twilio
curl -X POST http://localhost:7377/v1/messages \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "idempotencyKey": "sms-456",
    "channels": ["sms"],
    "sender": { "name": "Acme" },
    "recipient": { "sms": { "phoneNumber": "+5511999999999" } },
    "payload": { "text": "Your code: 123456" },
    "overrides": { "sms": { "provider": "twilio" } }
  }'

# WhatsApp
curl -X POST http://localhost:7377/v1/messages \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "idempotencyKey": "whatsapp-789",
    "channels": ["whatsapp"],
    "sender": { "name": "Acme" },
    "recipient": { "whatsapp": { "phoneNumber": "+5511999999999" } },
    "payload": { "text": "Your order has shipped!" }
  }'
```

## Providers

### Email

| Provider | Description | Required Config |
|----------|-------------|-----------------|
| **mock** | Logs emails (development) | None |
| **resend** | [Resend](https://resend.com) API | `RESEND_API_KEY` |
| **ses** | AWS Simple Email Service | `AWS_REGION`, AWS credentials |

Set `EMAIL_PROVIDER` environment variable (default: `mock`).

### Slack

Send messages to users or channels with multiple recipient options:

| Recipient Type | Example | Description |
|----------------|---------|-------------|
| `userId` | `U01ABC123` | Direct message to user |
| `channelId` | `C01XYZ789` | Post to channel by ID |
| `channelName` | `general` | Post to channel by name |
| `email` | `user@company.com` | Lookup user by email, send DM |

Features: LRU cache for email lookups, automatic retry with backoff, Slack blocks support, transparent auto-join of public channels on `not_in_channel`.

Required: `SLACK_BOT_TOKEN` with scopes `chat:write`, `users:read.email` (single-tenant), or per-project OAuth (multi-tenant — see [docs/slack-oauth.md](./docs/slack-oauth.md)).

**Channel setup endpoints** (resolve a name to a rename-proof ID, then join):

```bash
# Resolve channel name → ID
POST /v1/integrations/slack/channels/resolve   { "channelName": "alerts" }
# → { "channelId": "C08…", "channelName": "alerts", "isPrivate": false, "isMember": true }

# Join a public channel (idempotent)
POST /v1/integrations/slack/channels/:channelId/join
# → { "channelId": "C08…", "joined": true, "alreadyMember": false }
```

Persist the `channelId` and deliver by ID to stay immune to channel renames. Requires the `channels:read`, `groups:read` and `channels:join` scopes. See [docs/slack-oauth.md](./docs/slack-oauth.md#resolving-and-joining-channels-recommended-setup-flow).

### SMS

| Provider | Description | Required Config |
|----------|-------------|-----------------|
| **sns** | AWS SNS (default) | `AWS_REGION`, AWS credentials |
| **twilio** | Twilio Programmable SMS | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_SMS_FROM` |

Set `SMS_PROVIDER` or override per-message via `overrides.sms.provider`.

In production with AWS, set `AWS_SMS_POOL_ID` too. Without a pool, AWS chooses who sends each SMS from everything in the account, and an RCS agent added later can put **its brand on your SMS**. Setup, delivery log and alarm: [docs/aws-sns-sms.md](./docs/aws-sns-sms.md).

### WhatsApp

Uses Twilio WhatsApp Business API.

| Feature | Description |
|---------|-------------|
| Template messages | Required for initiating conversations (`contentSid`) |
| Session messages | Free-form within 24h window |
| Media attachments | Images, documents via `mediaUrl` |

Required: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_WHATSAPP_FROM`

### Telegram

Send messages via Telegram Bot API using [grammy](https://grammy.dev/):

| Recipient Type | Example | Description |
|----------------|---------|-------------|
| `chatId` (numeric) | `123456789` | User or group chat ID |
| `chatId` (string) | `@channelname` | Public channel username |

Features:
- HTML and MarkdownV2 formatting
- Silent notifications (`disableNotification`)
- Reply to specific messages (`replyToMessageId`)
- Automatic retry with exponential backoff for rate limits

Rate Limits (Telegram):
- 30 messages/second for private chats
- 1 message/second for groups (20 messages/minute)

Required: `TELEGRAM_BOT_TOKEN`

### RCS

Branded messages in the phone's native messaging app (verified name and logo, cards, buttons, read receipts) through **AWS End User Messaging**, with SMS fallback done by AWS. Full setup: [docs/aws-rcs.md](./docs/aws-rcs.md).

> **Before you create an RCS agent**, move the SMS of the AWS account to a pool. An active agent can take over SMS sent through SNS and deliver them under its own brand, even for projects that do not use RCS. See [Keep RCS apart from your SMS](./docs/aws-rcs.md#keep-rcs-apart-from-your-sms).

Each brand sends as its own RCS agent. An admin registers the agents of a project under a name, and the project picks one with `overrides.rcs.sender` (optional when it has only one). An unknown name fails: a message never goes out under another brand.

| Route | Credential | Description |
|-------|------------|-------------|
| `PUT /v1/admin/projects/:projectId/rcs/senders/:name` | Admin | Create or replace a sender |
| `GET /v1/admin/projects/:projectId/rcs/senders` | Admin | List senders with their AWS identities |
| `DELETE /v1/admin/projects/:projectId/rcs/senders/:name` | Admin | Remove one sender |
| `GET /v1/integrations/rcs/senders` | Project | List the project's sender names |
| `POST /webhooks/aws/rcs` | SNS signature | Receive delivery events |

| Override | Description |
|----------|-------------|
| `sender` | Name of a registered sender |
| `ttl` | Seconds to try RCS before falling back (25 to 100800) |
| `fallback` | `false` to turn SMS fallback off, or `{ "text": "..." }` to write the SMS yourself |
| `mediaUrl` | `https` image or video; sends a card |
| `card` | `title`, `description`, `orientation` (`vertical` or `horizontal`); sends a card |
| `suggestions` | Buttons: `openUrl` or `dial`. Up to 11, or 4 on a card |

Do not list `sms` next to `rcs` in `channels` as a fallback: channels are sent in parallel, so the person would get both.

Required: `INTEGRATION_ENCRYPTION_KEY`, `ADMIN_API_KEY`, AWS credentials and region

### Microsoft Teams

Posts an [Adaptive Card](https://adaptivecards.io/) to a Teams channel or chat through a **Workflows webhook** (the replacement for the retired Office 365 "Incoming Webhook" connector). Full setup: [docs/teams-workflows.md](./docs/teams-workflows.md).

The webhook URL carries the signature that authorizes posting, so it never goes in the envelope. Register it per project, then reference it by name:

| Route | Description |
|-------|-------------|
| `PUT /v1/integrations/teams/webhooks/:name` | Create or replace the URL for `name` (body: `{ "url": "https://..." }`) |
| `GET /v1/integrations/teams/webhooks` | List names, hosts and dates (never the URL) |
| `DELETE /v1/integrations/teams/webhooks/:name` | Remove one webhook |
| `POST /v1/integrations/teams/webhooks/:name/test` | Post a test card now and return what Workflows answered |

| Recipient | Example | Description |
|-----------|---------|-------------|
| `webhook` | `alerts` | Name of a registered webhook (`a-z`, `0-9`, `_`, `-`) |

The card is built from `payload.title` (bold) and `payload.text` (basic Markdown; HTML shows as plain text). Send your own card with `overrides.teams.card`, or pick the generated card's version with `overrides.teams.cardVersion` (default `1.4`).

Limits (Workflows):
- Delivery is not confirmed: Workflows accepts the call and runs the flow asynchronously, so a successful attempt means "accepted by Workflows". Use the test route to check a webhook when you register it.
- Messages appear as posted by the "Flow bot" (no custom name or icon).
- 28 KB per message; about 4 requests per second per webhook. A `429` with a short `Retry-After` is retried once; `4xx` errors are not retried.

Required: `INTEGRATION_ENCRYPTION_KEY`

### Push (Mobile)

AWS SNS for iOS (APNs) and Android (FCM/GCM):

| Platform | Config |
|----------|--------|
| iOS Production | `SNS_APNS_PLATFORM_ARN` |
| iOS Sandbox | `SNS_APNS_SANDBOX_PLATFORM_ARN` |
| Android | `SNS_GCM_PLATFORM_ARN` |

Supports: badge, sound, TTL, custom data payload.

### Web Push (Browser)

Uses Web Push Protocol with VAPID authentication:

```bash
# Generate VAPID keys
npx web-push generate-vapid-keys
```

Required: `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`

Supports: icon, badge, image, actions, vibrate, urgency, TTL.

## API Endpoints

### POST /v1/messages

Create and send a notification.

```json
{
  "idempotencyKey": "unique-key",
  "channels": ["email", "slack", "sms", "rcs", "whatsapp", "telegram", "teams", "push", "web"],
  "sender": { 
    "name": "Acme",
    "email": "noreply@acme.com"
  },
  "recipient": { 
    "email": "user@example.com",
    "slack": { "userId": "U01ABC" },
    "sms": { "phoneNumber": "+5511999999999" },
    "rcs": { "phoneNumber": "+5511999999999" },
    "whatsapp": { "phoneNumber": "+5511999999999" },
    "telegram": { "chatId": 123456789 },
    "teams": { "webhook": "alerts" },
    "push": { "deviceToken": "...", "platform": "APNS" },
    "web": { "endpoint": "...", "keys": { "p256dh": "...", "auth": "..." } }
  },
  "payload": {
    "title": "Order Shipped",
    "text": "Your order is on the way!",
    "html": "<p>Your order is on the way!</p>"
  },
  "overrides": {
    "email": { "subject": "Custom Subject", "provider": "resend" },
    "slack": { "blocks": [] },
    "sms": { "provider": "twilio", "messageType": "Transactional" },
    "rcs": { "sender": "notices", "ttl": 60 },
    "whatsapp": { "contentSid": "HX...", "mediaUrl": "https://..." },
    "telegram": { "parseMode": "HTML", "disableNotification": false },
    "push": { "badge": 1, "sound": "default", "ttl": 3600 },
    "web": { "icon": "https://example.com/icon.png", "urgency": "high", "actions": [] }
  },
  "priority": "high",
  "scheduleAt": "2024-01-15T10:00:00Z"
}
```

### GET /v1/messages/:id

Get message status and delivery events.

### GET /health

Health check endpoint for load balancers.

### Admin API — provisioning API keys

Admin-only endpoints to mint project-scoped API keys at runtime (the automatable
equivalent of `pnpm create-api-key`). Useful for multi-tenant consumers that
provision **one Maritaca project / API key per downstream tenant** at onboarding
— the architecturally-aligned way to isolate per-tenant integrations such as
Slack (see [docs/slack-oauth.md](./docs/slack-oauth.md)).

Gated behind a dedicated `ADMIN_API_KEY` bearer credential, distinct from
project API keys, so a normal project key cannot create or revoke keys. When
`ADMIN_API_KEY` is unset, every `/v1/admin/*` request is rejected with `503`.

```bash
# Create a key bound to a project — returns the plaintext key exactly once
curl -X POST http://localhost:7377/v1/admin/api-keys \
  -H "Authorization: Bearer $ADMIN_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{ "projectId": "tenant-acme" }'
# → 201 { "id", "projectId", "apiKey", "keyPrefix", "createdAt" }

# List keys for a project (metadata only, never the secret)
curl "http://localhost:7377/v1/admin/api-keys?projectId=tenant-acme" \
  -H "Authorization: Bearer $ADMIN_API_KEY"

# Revoke a key by id
curl -X DELETE http://localhost:7377/v1/admin/api-keys/<id> \
  -H "Authorization: Bearer $ADMIN_API_KEY"
```

| Endpoint | Description |
|----------|-------------|
| `POST /v1/admin/api-keys` | Create a key for `projectId`; returns the plaintext key once |
| `GET /v1/admin/api-keys?projectId=…` | List a project's keys (no secret) |
| `DELETE /v1/admin/api-keys/:id` | Revoke a key |
| `/v1/admin/projects/:projectId/rcs/senders` | Manage a project's RCS senders (see [RCS](#rcs)) |

Requests without the admin credential get `401` (missing/invalid header) or
`403` (a non-admin bearer token, e.g. a project key).

## Compliance (GDPR/LGPD)

Maritaca includes built-in compliance features:

### Audit Logs

- **Separate audit trail**: All notifications logged with full context
- **Encrypted PII**: Recipient data encrypted at rest (AES-256-GCM)
- **Partitioned storage**: Monthly partitions for efficient data management
- **DSAR support**: Query logs by subject ID for data access requests

### PII Handling

| Log Type | PII Treatment | Destination |
|----------|---------------|-------------|
| System logs | Masked (`u***@example.com`) | stdout/OTLP |
| Audit logs | Encrypted | PostgreSQL |

### Data Retention

Automatic partition maintenance via BullMQ:
- Creates future partitions (default: 3 months ahead)
- Drops old partitions (default: after 12 months)
- Configurable via `AUDIT_RETENTION_MONTHS`

Messages sent with `sensitive: true` are deleted after `SENSITIVE_RETENTION_DAYS`, with their attempts and events. Unset, the default, keeps them. Audit logs are not affected.

### Configuration

```bash
# Generate encryption key
openssl rand -base64 32

# Add to .env
AUDIT_ENCRYPTION_KEY=your-generated-key
AUDIT_RETENTION_MONTHS=12
```

## Observability

Built-in OpenTelemetry support for traces, metrics, and logs.

```bash
# Enable by setting OTLP endpoint
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
```

Traces include:
- Message processing lifecycle
- Provider send operations
- Email lookups and cache hits
- Database operations

See [docs/observability.md](./docs/observability.md) for detailed setup.

## Environment Variables

All configuration is done via environment variables. See [.env.example](./.env.example) for the complete list with documentation.

### Core

| Variable | Required | Description |
|----------|----------|-------------|
| `DATABASE_URL` | Yes | PostgreSQL connection string |
| `REDIS_URL` | Yes | Redis connection string |
| `AUDIT_ENCRYPTION_KEY` | Production | PII encryption key (AES-256) |
| `ADMIN_API_KEY` | For admin API | Bearer credential for `/v1/admin/*` provisioning routes |

### Email

| Variable | Required | Description |
|----------|----------|-------------|
| `EMAIL_PROVIDER` | No | `mock`, `resend`, or `ses` (default: `mock`) |
| `RESEND_API_KEY` | For Resend | Resend API key |
| `AWS_REGION` | For SES/SNS | AWS region |

### Slack

| Variable | Required | Description |
|----------|----------|-------------|
| `SLACK_BOT_TOKEN` | For Slack | Bot token with `chat:write`, `users:read.email` |

### SMS

| Variable | Required | Description |
|----------|----------|-------------|
| `SMS_PROVIDER` | No | `sns` or `twilio` (default: `sns`) |
| `AWS_SMS_POOL_ID` | With an RCS agent in the account | Pool that sends the SMS of the `sns` provider. Recommended in production. See [docs/aws-sns-sms.md](docs/aws-sns-sms.md#23-sending-through-a-pool) |
| `AWS_SMS_CONFIGURATION_SET` | No | Configuration set that records the delivery of the SMS sent through the pool. See [docs/aws-sns-sms.md](docs/aws-sns-sms.md#24-delivery-log-and-alarm) |
| `TWILIO_ACCOUNT_SID` | For Twilio | Twilio account SID |
| `TWILIO_AUTH_TOKEN` | For Twilio | Twilio auth token |
| `TWILIO_SMS_FROM` | For Twilio | Sender phone number (E.164) |

### RCS

| Variable | Required | Description |
|----------|----------|-------------|
| `INTEGRATION_ENCRYPTION_KEY` | For RCS | Encrypts the per-project senders (API and worker) |
| `ADMIN_API_KEY` | For RCS | Registers senders (API) |
| `AWS_RCS_REGION` | No | Region of the RCS agents (worker; default: `AWS_REGION`) |
| `AWS_RCS_EVENTS_TOPIC_ARN` | For delivery status | SNS topics allowed to post events, comma-separated (API) |

### WhatsApp

| Variable | Required | Description |
|----------|----------|-------------|
| `TWILIO_WHATSAPP_FROM` | For WhatsApp | WhatsApp-enabled number (E.164) |

### Telegram

| Variable | Required | Description |
|----------|----------|-------------|
| `TELEGRAM_BOT_TOKEN` | For Telegram | Bot token from [@BotFather](https://t.me/botfather) |

### Microsoft Teams

| Variable | Required | Description |
|----------|----------|-------------|
| `INTEGRATION_ENCRYPTION_KEY` | For Teams | Encrypts the per-project webhook URLs |
| `TEAMS_WEBHOOK_ALLOWED_HOSTS` | No | Hosts accepted for webhook URLs, comma-separated (default: `environment.api.powerplatform.com`) |

### Push (Mobile)

| Variable | Required | Description |
|----------|----------|-------------|
| `SNS_APNS_PLATFORM_ARN` | For iOS | APNs platform application ARN |
| `SNS_GCM_PLATFORM_ARN` | For Android | FCM platform application ARN |

### Web Push

| Variable | Required | Description |
|----------|----------|-------------|
| `VAPID_PUBLIC_KEY` | For Web Push | VAPID public key |
| `VAPID_PRIVATE_KEY` | For Web Push | VAPID private key |
| `VAPID_SUBJECT` | For Web Push | `mailto:` or `https:` URL |

## Development

```bash
# Build all packages
pnpm build

# Run tests
pnpm test

# Run with coverage (80% threshold)
pnpm test:coverage

# Start API in dev mode
cd packages/api && pnpm dev

# Start worker in dev mode
cd packages/worker && pnpm dev
```

## Project Structure

```
maritaca/
├── packages/
│   ├── core/           # Shared types, validation, database
│   │   ├── src/
│   │   │   ├── audit/      # Audit service, encryption, partitions
│   │   │   ├── db/         # Schema, migrations, client
│   │   │   ├── logger/     # Pino logger, PII masking
│   │   │   ├── types/      # TypeScript types
│   │   │   └── validation/ # Zod schemas
│   │   └── ...
│   ├── api/            # Fastify HTTP server
│   ├── worker/         # BullMQ notification workers
│   │   ├── src/
│   │   │   ├── processors/ # Message, maintenance processors
│   │   │   ├── providers/
│   │   │   │   ├── email/    # Resend, SES, Mock
│   │   │   │   ├── slack/    # Slack API
│   │   │   │   ├── sms/      # AWS SNS
│   │   │   │   ├── rcs/      # AWS End User Messaging
│   │   │   │   ├── push/     # AWS SNS (mobile)
│   │   │   │   ├── web/      # Web Push
│   │   │   │   ├── telegram/ # Telegram Bot API
│   │   │   │   ├── teams/    # Microsoft Teams (Workflows webhooks)
│   │   │   │   └── twilio/   # SMS, WhatsApp
│   │   │   └── queues/     # Queue definitions
│   │   └── ...
│   └── sdk/            # TypeScript client
├── docs/               # Documentation
├── scripts/            # Utility scripts
└── docker-compose.yml  # Local development setup
```

## License

MIT

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for guidelines.

## Changelog

See [CHANGELOG.md](./CHANGELOG.md) for version history.
