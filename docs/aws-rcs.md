# RCS with AWS End User Messaging

The `rcs` channel sends branded messages to the phone's native messaging app: verified name and logo, cards, buttons, and delivery and read receipts. When the phone cannot receive RCS, AWS sends an SMS instead.

RCS for Business is always sent by a brand, never by a person or a phone number. The sender is an **RCS agent**, and the person sees the agent's name and logo. A deployment that sends for several brands needs one agent per brand.

## 1. Create the RCS agent

Do this for each brand, in the [AWS End User Messaging console](https://console.aws.amazon.com/sms-voice/home) → **RCS agents**:

1. Create the agent and its **testing registration** (display name, logo, use case). It can send to registered test devices without carrier approval.
2. Add your phone as a test device and accept the invitation on it.
3. When the test works, submit a **country launch registration** for each country.

See [Getting started with RCS](https://docs.aws.amazon.com/sms-voice/latest/userguide/rcs-getting-started.html).

### Brazil

- The registration asks for the brand's CNPJ, a screenshot of the messages, the privacy policy and the terms of service.
- ABR Telecom, which represents Claro, TIM and Vivo, e-mails the brand contact from `rcs@abrtelecom.com.br`. The contact has to choose **CONFIRMO**. The agent is usually live within 48 business hours after that.
- The agent must belong to the brand that sends the messages. Generic agents shared by several brands are not allowed.

When you send for a client, the agent is registered with the client's data and the approval e-mail goes to the client. Let them know beforehand.

See [Launching RCS in Brazil](https://docs.aws.amazon.com/sms-voice/latest/userguide/rcs-country-launch-br.html).

## 2. SMS fallback

Fallback needs an SMS identity in the same AWS account and region that can send to the destination country: a phone number or a sender ID. Set it as the sender's `fallbackIdentity`, or put it in a pool with the agent and use the pool as `originationIdentity`.

Not every country offers every kind of number. Check [SMS support by country](https://docs.aws.amazon.com/sms-voice/latest/userguide/phone-numbers-sms-by-country.html), and confirm with AWS Support which identity they accept as RCS fallback for the destination. For Brazil, the table lists only short codes as supported, and international sending as best effort.

A sender without an SMS identity still works. Phones without RCS just do not get the message.

## 3. Permissions

The worker needs:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": "sms-voice:SendRcsMessage", "Resource": "*" }
  ]
}
```

To restrict `Resource`, list the ARNs of every agent, pool, phone number, sender ID and configuration set in use. The API needs no AWS permissions.

## 4. Delivery events

Without this step messages are sent, but their status stays `sent`.

1. Create a **standard** SNS topic, and let AWS End User Messaging publish to it with this statement in the topic's access policy:

   ```json
   {
     "Effect": "Allow",
     "Principal": { "Service": "sms-voice.amazonaws.com" },
     "Action": "sns:Publish",
     "Resource": "arn:aws:sns:us-east-1:123456789012:maritaca-rcs-events",
     "Condition": { "StringEquals": { "aws:SourceAccount": "123456789012" } }
   }
   ```

2. Use SHA-256 signatures (version 1 is accepted too, but uses SHA-1):

   ```bash
   aws sns set-topic-attributes --attribute-name SignatureVersion --attribute-value 2 \
     --topic-arn arn:aws:sns:us-east-1:123456789012:maritaca-rcs-events
   ```

3. Create a configuration set that publishes RCS and SMS events to the topic. `TEXT_ALL` covers the fallback:

   ```bash
   aws pinpoint-sms-voice-v2 create-configuration-set --configuration-set-name maritaca
   aws pinpoint-sms-voice-v2 create-event-destination \
     --configuration-set-name maritaca \
     --event-destination-name maritaca-webhook \
     --matching-event-types RCS_ALL TEXT_ALL \
     --sns-destination TopicArn=arn:aws:sns:us-east-1:123456789012:maritaca-rcs-events
   ```

4. Set the topic in the **API** and restart it:

   ```bash
   AWS_RCS_EVENTS_TOPIC_ARN=arn:aws:sns:us-east-1:123456789012:maritaca-rcs-events
   ```

5. Subscribe the webhook, with raw message delivery off (the default). Maritaca confirms the subscription by itself:

   ```bash
   aws sns subscribe --protocol https \
     --topic-arn arn:aws:sns:us-east-1:123456789012:maritaca-rcs-events \
     --notification-endpoint https://maritaca.example.com/webhooks/aws/rcs
   ```

Several topics can be listed, separated by commas. Events include the recipient's phone number, so keep the topic private.

## 5. Configure Maritaca

| Variable | Where | Description |
|----------|-------|-------------|
| `INTEGRATION_ENCRYPTION_KEY` | API and worker | Encrypts the senders. Must be the same in both |
| `ADMIN_API_KEY` | API | Registers senders |
| `AWS_RCS_REGION` | Worker | Region of the agents. Default: `AWS_REGION` |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | Worker | Omit when using an IAM role |
| `AWS_RCS_EVENTS_TOPIC_ARN` | API | Topics accepted by the webhook |

Register each agent in the project that may use it:

```bash
curl -X PUT https://maritaca.example.com/v1/admin/projects/tenant-acme/rcs/senders/notices \
  -H "Authorization: Bearer $ADMIN_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "provider": "aws",
    "originationIdentity": "rcs-a1b2c3d4",
    "fallbackIdentity": "+15551234567",
    "configurationSet": "maritaca"
  }'
```

Only the admin credential can do this. All projects share one AWS account, so a project that could register senders could send as another brand.

## 6. Send

```ts
await maritaca.messages.send({
  idempotencyKey: 'order-123-shipped',
  channels: ['rcs'],
  sender: { name: 'Acme' },
  recipient: { rcs: { phoneNumber: '+5511999999999' } },
  payload: { title: 'Order shipped', text: 'It arrives tomorrow.' },
  overrides: {
    rcs: {
      sender: 'notices',
      ttl: 3600,
      mediaUrl: 'https://example.com/box.png',
      suggestions: [{ type: 'openUrl', text: 'Track order', url: 'https://example.com/t/123' }],
      fallback: { text: 'Acme: your order shipped. https://example.com/t/123' },
    },
  },
})
```

- **Sender**: optional when the project has exactly one. An unknown name fails without retries. Maritaca never picks another sender, because that would show another brand.
- **Card or text**: with `mediaUrl` or `card` the message is a card. Otherwise it is text, with `payload.title` on top.
- **Fallback**: on by default when the sender has an SMS identity. The SMS is `title: text` plus the button URLs, unless you set `fallback.text`. Use `fallback: false` to turn it off.
- **Codes that expire**: set `ttl` to 30 to 60 seconds, so that the SMS goes out while the code is still valid.
- **Channels**: do not use `['rcs', 'sms']` as a fallback. Channels are sent in parallel, and the person would get both.
- **Orientation**: prefer `vertical`. iOS crops the image of horizontal cards.
- **Media**: URLs must be public and `https`.

## 7. Follow the delivery

`GET /v1/messages/:id` returns the current status in `providerStatus.rcs.aws.last_event`, and each event in `events` (type `attempt.status`). The values are listed in the [API specification](./MARITACA_API_SPEC.md#get-v1messagesid).

- Send one message per recipient when you need the status of each one. With several, `last_event` follows only the recipient in `externalId`.
- Some carriers only confirm that they accepted the SMS. The status then stays `fallback_sent`.

## Troubleshooting

| Error code | Cause |
|------------|-------|
| `RCS_SENDER_NOT_FOUND` | The project has no sender with that name, or no senders at all |
| `RCS_SENDER_REQUIRED` | The project has several senders and the message does not say which |
| `RCS_SENDER_INVALID` | The stored sender cannot be read. Register it again |
| `RCS_FALLBACK_UNAVAILABLE` | `fallback.text` was set, but the sender has no SMS identity |
| `RCS_INVALID_REQUEST` | AWS refused a field, or the fallback text is too long |
| `RCS_ACCESS_DENIED` | Missing `sms-voice:SendRcsMessage`, or wrong credentials |
| `RCS_RESOURCE_NOT_FOUND` | Agent, pool, number or configuration set not found. Check the region |
| `RCS_CONFLICT` | AWS refused the message in its current state, e.g. the number opted out or the agent is not live in that country |
| `RCS_QUOTA_EXCEEDED` | Spend limit or quota of the AWS account |
| `RCS_RATE_LIMITED`, `RCS_PROVIDER_ERROR` | Temporary. Maritaca retries |

If the status never leaves `sent`, check that the sender has a `configurationSet`, that the SNS subscription is confirmed, and the API logs for `AWS RCS webhook`.
