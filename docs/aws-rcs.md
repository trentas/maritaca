# RCS with AWS End User Messaging

The `rcs` channel sends branded messages to the phone's native messaging app: verified name and logo, cards, buttons, and delivery and read receipts. When the phone cannot receive RCS, AWS sends an SMS instead.

RCS for Business is always sent by a brand, never by a person or a phone number. The sender is an **RCS agent**, and the person sees the agent's name and logo. A deployment that sends for several brands needs at least one agent per brand.

## Keep RCS apart from your SMS

> **Warning:** adding an RCS agent is a change to **every SMS of the AWS account and region**, not only to the project that will use RCS. An active agent can take over SMS sent through SNS. AWS then delivers them as RCS, **under the agent's name and logo**, even for projects that only use the `sms` channel.

This happened to us in production: an SMS of one product arrived with the name and logo of another. The request was right and nothing in Maritaca showed an error, because AWS makes the swap after it accepts the message. We only found out because someone looked at the phone.

**Why it happens:** without a pool, the `sms` channel through AWS SNS does not say who sends the message, so AWS chooses, and it [tries an active RCS agent first](https://docs.aws.amazon.com/sms-voice/latest/userguide/rcs-send-message.html). Who is affected depends on the agent:

| Agent | Who gets SMS under the wrong brand |
|-------|------------------------------------|
| In testing | Its verified test devices. We saw this happen |
| Launched in a country | By the AWS documentation, any phone that the agent reaches there. AWS also [does not use shared SMS routes as RCS fallback](https://docs.aws.amazon.com/sms-voice/latest/userguide/rcs-sms-fallback.html), so without a dedicated number or sender ID some messages may not arrive at all |

**What to do:** send SMS through a pool that has no RCS agent, with `AWS_SMS_POOL_ID`. RCS and SMS then work side by side in the same account and region, even on the same phone. See [Sending through a pool](./aws-sns-sms.md#23-sending-through-a-pool).

| Alternative | What we know |
|-------------|--------------|
| Send SMS through Twilio (`SMS_PROVIDER=twilio`) | Works, because SMS no longer goes through AWS |
| Keep the agent in another AWS account | Works, but is not necessary. The worker uses the same credentials for SES, SNS and RCS, so it needs a second Maritaca instance |
| Create the agent in another region and set `AWS_RCS_REGION` | Not tested |
| Block RCS to the country with a protect configuration | **Does not work.** In our test the SMS still went out as RCS |
| Go back to an older version of Maritaca, or stop using the `rcs` channel | **Does not work.** The agent is in the AWS account, not in Maritaca |

### Before you add a test device or launch an agent

Anyone who sends SMS from the same account is affected, so check this even if your project does not use SMS:

- [ ] Every system that sends SMS from this account and region uses a pool, including the ones that do not use Maritaca.
- [ ] No pool used for SMS has an RCS agent in it.
- [ ] The worker logs `"route":"pool"` when it sends an SMS.
- [ ] `AWS_SMS_POOL_ID` is saved where your `.env` is generated from. Without it nothing fails, and the SMS go back to SNS.
- [ ] The [alarm](./aws-sns-sms.md#24-delivery-log-and-alarm) for SMS sent by an RCS agent is on.

Then **test on a phone that is a verified test device**, because it is the only one that shows the problem while the agent is in testing. Send one message on the `sms` channel, and one RCS message:

- The SMS must arrive without the name and logo.
- The RCS message must arrive with them.

A test on any other phone always looks fine, and proves nothing. Do not launch the agent in a country before this test passes.

### If SMS are already arriving under a brand

1. **Contain it.** If the agent is in testing, remove its test devices. In our case the next SMS already went out as a normal SMS:

   ```bash
   aws pinpoint-sms-voice-v2 describe-verified-destination-numbers \
     --query 'VerifiedDestinationNumbers[].[VerifiedDestinationNumberId,Status,RcsAgentId]' --output text
   aws pinpoint-sms-voice-v2 delete-verified-destination-number \
     --verified-destination-number-id vdn-a1b2c3d4
   ```

   If the agent is already launched, go straight to step 3.

2. **Confirm the cause.** In CloudWatch, this metric counts the SMS that went out through an agent. With `Value=SharedRoute` it counts the ones that used the normal route:

   ```bash
   aws cloudwatch get-metric-statistics --namespace AWS/SMSVoice \
     --metric-name NumberOfTextMessagePartsDelivered \
     --dimensions Name=OriginationIdentityType,Value=RcsAgent \
     --start-time 2026-01-31T00:00:00Z --end-time 2026-02-01T00:00:00Z \
     --period 300 --statistics Sum \
     --query 'sort_by(Datapoints,&Timestamp)[].[Timestamp,Sum]' --output text
   ```

3. **Fix it** by [sending through a pool](./aws-sns-sms.md#23-sending-through-a-pool). Give the permission first, or every SMS fails.
4. **Prove it.** Add the test device again and repeat the test above. Without the test device, the problem is only hidden.

The investigation, with the evidence, is in [#147](https://github.com/trentas/maritaca/issues/147).

## 1. Create the RCS agent

Repeat this section for each agent. It ends with a message sent by AWS alone, without Maritaca, so that a later problem is easier to place.

### Before you start

Decide how many agents you need. Each one belongs to one brand and has one **use case**, which limits what it may send:

| Use case | For | Not allowed |
|----------|-----|-------------|
| OTP | Login and confirmation codes | Updates, offers |
| Transactional | Alerts, confirmations, account and order updates | Offers, discounts |
| Promotional | Offers and marketing | Codes, urgent notices |
| Multi-use | Transactional and promotional together | Codes, password resets |

A brand that sends login codes and order updates needs two agents. In Maritaca they become two senders, such as `login` and `notices`. For Brazil, avoid Multi-use: Sinch, another RCS provider, [lists it as not accepted there](https://support.sinch.com/hc/en-us/articles/53318924500627-Sinch-RCS-Registration-Launch-Guide).

Have these ready, because some of them cannot be changed after you submit:

- **Display name** and a short **description** of the brand
- **Logo**: 224 × 224 pixels, PNG with transparency, under 50 KB
- **Banner**: 1440 × 448 pixels, PNG or JPEG, under 200 KB. Only Android shows it
- **Brand color**: hex code with a contrast of at least 4.5:1 against white. A lower contrast can get the agent refused
- A **phone with RCS on**: Android with RCS enabled in the messaging app, or iPhone with iOS 18 or later. The carrier must support RCS too

### Create the agent and its testing registration

1. Open the [AWS End User Messaging console](https://console.aws.amazon.com/sms-voice/home) and select the region you will use in `AWS_RCS_REGION`.
2. Go to **Configurations** → **RCS agents** → **Create RCS Agent**, read the introduction and choose **Next**.
3. On **Agent details**, fill in:
   - **Friendly name**: internal label, not shown to recipients
   - **Deletion protection**: turn it on. Deleting an agent cannot be undone and disables it in every country
   - **Brand information**: display name, description and use case
   - **Brand assets**: logo, banner and brand color
4. On **Compliance keywords**, review the keywords and automatic replies. AWS answers them by itself, and Maritaca does not receive replies.
5. On **Review**, choose **Validate and submit**.

The testing registration is usually approved within minutes. Copy the agent id (`rcs-…`), which is the `originationIdentity` in [section 5](#5-configure-maritaca).

### Add your phone as a test device

Until the agent is launched in a country, it only reaches test devices.

> **Stop here if this account also sends SMS.** From this step on, they can reach this phone under the agent's brand. Go through the [checklist](#before-you-add-a-test-device-or-launch-an-agent) first.

1. Open the agent and go to **Testing** → **RBM tester management** → **Add RBM tester**.
2. Enter the number in E.164 format (`+5511999999999`) and choose **Send verification code**.
3. Wait for an RCS message from **RBM Tester Management**. It can take up to 20 minutes.
4. Tap **Make me a tester**.

On an iPhone the invitation may be under **Filters** → **Unknown Senders**. If it does not arrive in 20 minutes, or the device stays in `PENDING`, check that RCS and mobile data are on, remove the device and add it again.

### Send a first message without Maritaca

In the console, go to **Testing** → **Outbound test messages**, choose the device, write a text and choose **Send test message**. Test messages are charged like any other.

Then send one with the AWS CLI (a recent version 2). It calls the same API as Maritaca, so use the credentials that the worker will use, with the permissions from [section 3](#3-permissions):

```bash
aws pinpoint-sms-voice-v2 send-rcs-message \
  --region us-east-1 \
  --destination-phone-number +5511999999999 \
  --origination-identity rcs-a1b2c3d4 \
  --rcs-message-content '{"Content":{"TextMessage":{"Body":"Hello from RCS"}}}'
```

If the message arrives, the agent, the phone and the permissions are fine, and a later failure to send is most likely in the Maritaca configuration.

| Problem | Check |
|---------|-------|
| `AccessDeniedException` | The IAM policy, and which credentials the CLI is using (`aws sts get-caller-identity`) |
| `ResourceNotFoundException` | The agent id and the region |
| Accepted, but nothing arrives | The phone accepted the invitation, RCS is on, and it has a data connection |

### Launch in each country

> **Do the [checklist](#before-you-add-a-test-device-or-launch-an-agent) first, with its test on a real phone.** After the launch, a mistake is no longer limited to test devices: it can put your brand on the SMS of other products, or theirs on yours.

When the test works, submit a **country launch registration** for each country. The form starts with the data of the testing registration, and asks for examples of the messages.

Each carrier approves the agent separately, and it can send to a carrier's customers as soon as that carrier approves. Follow the progress in the agent's **Country launch status** tab. AWS says to expect several months in general, so start early.

See [Launching RCS in countries](https://docs.aws.amazon.com/sms-voice/latest/userguide/rcs-country-launch.html) and [Getting started with RCS](https://docs.aws.amazon.com/sms-voice/latest/userguide/rcs-getting-started.html).

### Brazil

- The registration asks for the brand's CNPJ, a screenshot of the messages, the privacy policy and the terms of service.
- ABR Telecom, which represents Claro, TIM and Vivo, e-mails the brand contact from `rcs@abrtelecom.com.br`. The contact has to choose **CONFIRMO**. The agent is usually live within 48 business hours after that.
- The agent must belong to the brand that sends the messages. Generic agents shared by several brands are not allowed.

When you send for a client, the agent is registered with the client's data and the approval e-mail goes to the client. Let them know beforehand.

See [Launching RCS in Brazil](https://docs.aws.amazon.com/sms-voice/latest/userguide/rcs-country-launch-br.html).

## 2. SMS fallback

Fallback needs an SMS identity in the same AWS account and region that can send to the destination country: a phone number or a sender ID. Set it as the sender's `fallbackIdentity`, or put it in a pool with the agent and use the pool as `originationIdentity`. This must not be the pool in `AWS_SMS_POOL_ID`, or the agent takes over your SMS again.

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

> **SNS needs a public HTTPS address.** An instance without one does not receive the events, so the status of its messages stays `sent`. You can still see them outside Maritaca: add a second event destination to the configuration set, such as CloudWatch Logs.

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
| `AWS_RCS_REGION` | Worker | Region of the agents. Default: `AWS_REGION`, which [can affect your SMS](#keep-rcs-apart-from-your-sms) |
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
- **Codes that expire**: set `ttl` to 30 to 60 seconds, so that the SMS goes out while the code is still valid. Send `expiresAt` too: past it, neither RCS nor the SMS goes out. And send `sensitive: true`, so that the code is not stored.
- **Channels**: do not use `['rcs', 'sms']` as a fallback. Channels are sent in parallel, and the person would get both.
- **Orientation**: prefer `vertical`. iOS crops the image of horizontal cards.
- **Media**: URLs must be public and `https`.

## 7. Follow the delivery

`GET /v1/messages/:id` returns the current status in `providerStatus.rcs.aws.last_event`, and each event in `events` (type `attempt.status`). The values are listed in the [API specification](./MARITACA_API_SPEC.md#get-v1messagesid).

- Send one message per recipient when you need the status of each one. With several, `last_event` follows only the recipient in `externalId`.
- Some carriers only confirm that they accepted the SMS. The status then stays `fallback_sent`.

### What AWS sends

Captured in December 2026, with a testing agent and a phone in Brazil:

| What happened | Event | Maritaca status |
|---------------|-------|-----------------|
| The phone received the message | `RCS_DELIVERED`, a few seconds after the send | `delivered` |
| The person opened it | `RCS_READ` | `read` |
| The phone was offline until the `ttl` ended | `RCS_TTL_EXPIRED`, exactly when it ended | `failed` |

- The expired message did not reach the phone when it came back online.
- `RCS_DELIVERED` already has `isFinal: true`, and `RCS_READ` can come much later. Do not stop listening at the first final event.
- The AWS documentation describes an expired message as `TTL_EXPIRATION_REVOKED`. What came was `TTL_EXPIRED`. Maritaca treats both as `failed`.
- The SMS fallback was not tested: its events follow the AWS documentation.

## Troubleshooting

| Error code | Cause |
|------------|-------|
| `RCS_SENDER_NOT_FOUND` | The project has no sender with that name, or no senders at all |
| `RCS_SENDER_REQUIRED` | The project has several senders and the message does not say which |
| `RCS_SENDER_INVALID` | The stored sender cannot be read. Register it again |
| `RCS_FALLBACK_UNAVAILABLE` | `fallback.text` was set, but the sender has no SMS identity |
| `RCS_INVALID_REQUEST` | AWS refused a field, the fallback text is too long, or less than 25 seconds were left until `expiresAt` |
| `RCS_ACCESS_DENIED` | Missing `sms-voice:SendRcsMessage`, or wrong credentials |
| `RCS_RESOURCE_NOT_FOUND` | Agent, pool, number or configuration set not found. Check the region |
| `RCS_CONFLICT` | AWS refused the message in its current state, e.g. the number opted out, the agent is not live in that country, or a testing agent was used with a phone that is not a test device (`DESTINATION_PHONE_NUMBER_NOT_VERIFIED`) |
| `RCS_QUOTA_EXCEEDED` | Spend limit or quota of the AWS account |
| `RCS_RATE_LIMITED`, `RCS_PROVIDER_ERROR` | Temporary. Maritaca retries |

If the status never leaves `sent`, check that the sender has a `configurationSet`, that the SNS subscription is confirmed, and the API logs for `AWS RCS webhook`.

If messages of the `sms` channel arrive with the brand of an RCS agent, see [If SMS are already arriving under a brand](#if-sms-are-already-arriving-under-a-brand).
