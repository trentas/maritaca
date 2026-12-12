# Microsoft Teams via Workflows webhooks

The `teams` channel posts an [Adaptive Card](https://adaptivecards.io/) to a Teams channel or chat through a **Workflows webhook**. Workflows (Power Automate in Teams) is Microsoft's replacement for the Office 365 "Incoming Webhook" connector, which was retired in May 2026.

Each workflow gives you a URL bound to one channel or chat. That URL carries the signature that authorizes posting (`sig=` in the query string): anyone who has it can post there. Treat it as a secret. Maritaca never accepts it in the message envelope. You register it once per project, it is stored encrypted, and messages reference it by name.

## Prerequisites

- A running Maritaca instance (API + Worker + Postgres) with `INTEGRATION_ENCRYPTION_KEY` set on **both** the API and the worker. Without it, the webhook routes answer `500` and the worker cannot load the project's webhooks.
- A project API key.
- A Microsoft 365 account that can use the Workflows app in Teams. Some organizations restrict Power Automate or its connectors by policy. If the Workflows app is missing or the template cannot be saved, ask your Teams admin.

## 1. Create the workflow in Teams

1. In Teams, open the channel (or chat) that should receive the messages.
2. Open **Workflows** (from the channel's `…` menu, or the Workflows app) and pick the template **Send webhook alerts to a channel**. For a group chat, use **Post to a chat when a webhook request is received**.
3. Follow the steps, choosing the team and channel, and save.
4. Copy the URL that Workflows shows at the end. Today these URLs live under `*.environment.api.powerplatform.com`.
5. **Add a co-owner to the flow** (in the Workflows app or the Power Automate portal). A flow belongs to the person who created it; if that person leaves the organization, the flow is orphaned and stops posting.

Private and shared channels are supported. Configure them in the Workflows app or in the Power Automate portal.

## 2. Register the webhook in Maritaca

Pick a name (`a-z`, `0-9`, `_`, `-`, up to 64 characters) and register the URL with the project's API key:

```bash
curl -X PUT https://<your-api>/v1/integrations/teams/webhooks/alerts \
  -H "Authorization: Bearer <api-key>" \
  -H "Content-Type: application/json" \
  -d '{"url": "https://....environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/.../invoke?...&sig=..."}'
```

The answer has the name and the host only, never the URL. `PUT` on an existing name replaces its URL and keeps the others.

Only `https` URLs on the default port, without credentials, on an allowed host are accepted. The allowed hosts come from `TEAMS_WEBHOOK_ALLOWED_HOSTS` (comma-separated; each entry also covers its subdomains). The default is `environment.api.powerplatform.com`. This list keeps Maritaca from being used to send requests to arbitrary addresses. The worker checks it again before every send.

## 3. Check it

Workflows runs the flow asynchronously and does not report whether the message reached the channel. Check the webhook right after registering it:

```bash
curl -X POST https://<your-api>/v1/integrations/teams/webhooks/alerts/test \
  -H "Authorization: Bearer <api-key>"
```

`ok: true` means Workflows accepted the call; look for the test card in the channel. `ok: false` comes with the HTTP status and Workflows' error message.

## 4. Send messages

```json
{
  "idempotencyKey": "order-123-paid",
  "channels": ["teams"],
  "sender": { "name": "Orders" },
  "recipient": { "teams": { "webhook": "alerts" } },
  "payload": { "title": "Order 123 paid", "text": "R$ 150,00 via **Pix**" }
}
```

The generated card shows `title` in bold and then `text`. Teams renders basic Markdown in the text; HTML shows as plain text, and `payload.html` is ignored. To send your own card, pass the full Adaptive Card object (the attachment's `content`) in `overrides.teams.card`:

```json
"overrides": {
  "teams": {
    "card": {
      "type": "AdaptiveCard",
      "version": "1.4",
      "body": [{ "type": "TextBlock", "text": "Custom card", "wrap": true }],
      "actions": [{ "type": "Action.OpenUrl", "title": "Open", "url": "https://example.com" }]
    }
  }
}
```

To send the same message to several channels, use one recipient per webhook: `"recipient": [{ "teams": { "webhook": "alerts" } }, { "teams": { "webhook": "ops" } }]`.

## Managing webhooks

| Route | Description |
|-------|-------------|
| `GET /v1/integrations/teams/webhooks` | List names, hosts and dates |
| `PUT /v1/integrations/teams/webhooks/:name` | Create or replace one URL |
| `DELETE /v1/integrations/teams/webhooks/:name` | Remove one webhook |
| `POST /v1/integrations/teams/webhooks/:name/test` | Post a test card |

The SDK exposes the same calls: `maritaca.teams.webhooks.set(name, url)`, `list()`, `remove(name)` and `test(name)`.

## Multi-tenant consumers

If you run a SaaS whose customers each want messages in their own Microsoft 365 tenant, give each customer its own Maritaca project, as with [Slack OAuth](./slack-oauth.md):

1. **Onboarding.** Create a project and key for the customer with the admin API: `POST /v1/admin/api-keys` with `{"projectId": "<customer-id>"}` (see the [README](../README.md#admin-api--provisioning-api-keys)). Store the key with the customer's record.
2. **In the customer's Teams.** Someone at the customer creates the workflow (step 1, co-owner included) and pastes the URL into your product.
3. **Registration.** Your backend registers the URL with that customer's key (`PUT /v1/integrations/teams/webhooks/alerts`), calls the test route and shows the result. You do not need to keep the URL: Maritaca stores it encrypted.
4. **Sending.** Messages for the customer go out with the customer's key and `"recipient": { "teams": { "webhook": "alerts" } }`. Every customer can use the same names, since each project has its own set.

Nothing is installed in the customer's tenant: no app registration in Azure, no admin consent. Workflow URLs from any tenant are subdomains of `environment.api.powerplatform.com`, so the default allowed-host list covers them all. A customer on a Microsoft government cloud may get URLs on another domain; add it to `TEAMS_WEBHOOK_ALLOWED_HOSTS`, which applies to the whole instance.

Why one project per customer instead of one shared project with prefixed names (`acme-alerts`, `globex-alerts`):

- **Isolation.** With a shared key, a bug that picks the wrong name posts one customer's message in another customer's channel. A customer's key cannot reach other projects' webhooks.
- **Rate limit.** The API rate limit is per project, so a busy customer does not throttle the others.
- **Offboarding.** Delete the customer's webhooks, then revoke its key. Events and audit logs stay separated by project.
- **Storage.** A project's webhooks live in one encrypted record that is rewritten on every change. That suits a few channels per customer, not hundreds of customers in one project.

Since Maritaca does not learn when a flow breaks after accepting a call (see below), a "test" button in your product that calls the test route helps customers check their setup on their own.

## Behavior and limits

- **Delivery status.** An attempt succeeds when Workflows accepts the call (any `2xx`), so `GET /v1/messages/:id` shows the message as delivered at that point. If the flow fails later (the channel was deleted, the owner left, a policy blocks it), Maritaca does not find out. Use the test route when in doubt.
- **Identity.** Messages appear as posted by the "Flow bot" of the workflow's owner; there is no custom name or icon.
- **Size.** 28 KB per request. Larger messages fail without being sent and are not retried.
- **Rate limit.** About 4 requests per second per webhook. On a `429` with a `Retry-After` of up to 10 seconds, the worker waits and tries once more; otherwise the job goes back to the queue's retry.
- **Errors.** `400`, `401`, `403`, `404`, `410` and `422` are not retried. `5xx`, timeouts and network errors are retried by the queue. A name that is not registered, or a URL whose host is no longer allowed, fails without retry.
- **Several webhooks in one message.** The attempt succeeds if at least one webhook accepted it; the result lists each webhook with its status.

## Not supported

- Direct messages to people (by email or user ID). That needs a Teams bot (Azure Bot and the Microsoft 365 Agents SDK), with an app installed for each user. It is not part of this channel.
- Interactive buttons that call back (`Action.Submit`, `Action.Execute`) and replies from users. `Action.OpenUrl` works.
- The retired Office 365 connectors and the `MessageCard` format.

## References

- [Create incoming webhooks with Workflows (Microsoft Learn)](https://learn.microsoft.com/en-us/microsoftteams/platform/webhooks-and-connectors/how-to/add-incoming-webhook)
- [Retirement of Office 365 connectors within Microsoft Teams](https://devblogs.microsoft.com/microsoft365dev/retirement-of-office-365-connectors-within-microsoft-teams/)
- [Adaptive Cards](https://adaptivecards.io/)
