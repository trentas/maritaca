# RCS with AWS End User Messaging

The `rcs` channel sends branded messages to the phone's native messaging app: verified name and logo, cards, buttons, and delivery and read receipts. When the phone cannot receive RCS, AWS sends an SMS instead.

RCS for Business is always sent by a brand, never by a person or a phone number. The sender is an **RCS agent**, and the person sees the agent's name and logo. A deployment that sends for several brands needs at least one agent per brand.

## Keep RCS apart from your SMS

> **Warning:** an active RCS agent can take over the SMS of its AWS account and region. AWS then delivers them as RCS, **under the agent's name and logo**, even for projects that only use the `sms` channel.

Without a pool, the `sms` channel through AWS SNS does not set an origination identity, so AWS chooses one, and it [tries an active RCS agent first](https://docs.aws.amazon.com/sms-voice/latest/userguide/rcs-send-message.html). Who is affected depends on the agent:

- **In testing**: its verified test devices. We saw this happen.
- **Launched in a country**: by the AWS documentation, any phone that the agent reaches there. AWS also [does not use shared SMS routes as RCS fallback](https://docs.aws.amazon.com/sms-voice/latest/userguide/rcs-sms-fallback.html), so without a dedicated number or sender ID some messages may not arrive at all.

If anything in the account sends SMS through SNS, separate the two **before** you add a test device or launch the agent:

| Option | Status |
|--------|--------|
| Send SMS through a pool that has no RCS agent (`AWS_SMS_POOL_ID`) | Recommended. Tested: it stays SMS, even to a test device, with everything in one account and region. See [Sending through a pool](./aws-sns-sms.md#23-sending-through-a-pool) |
| Send SMS through Twilio (`SMS_PROVIDER=twilio`) | SMS no longer goes through AWS |
| Keep the agent in another AWS account | The worker uses the same credentials for SES, SNS and RCS, so this needs a second Maritaca instance |
| Create the agent in another region and set `AWS_RCS_REGION` | Not tested. Check it as below before you rely on it |

A protect configuration that blocks RCS to the country did not help in our test: the message still went out as RCS.

To check, send a message on the `sms` channel to a verified test device. It must arrive without the brand. In CloudWatch, namespace `AWS/SMSVoice`, the metric `NumberOfTextMessagePartsDelivered` with `OriginationIdentityType=RcsAgent` counts the SMS that went out through an agent.

If it is already happening, remove the test devices from the agent. Progress is in [#147](https://github.com/trentas/maritaca/issues/147).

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

Until the agent is launched in a country, it only reaches test devices. From here on, SMS from the same account and region can reach this phone under the agent's brand: see [Keep RCS apart from your SMS](#keep-rcs-apart-from-your-sms).

1. Open the agent and go to **Testing** → **RBM tester management** → **Add RBM tester**.
2. Enter the number in E.164 format (`+5511999999999`) and choose **Send verification code**.
3. Wait for an RCS message from **RBM Tester Management**. It can take up to 20 minutes.
4. Tap **Make me a tester**.

On an iPhone the invitation may be under **Filters** → **Unknown Senders**. If it does not arrive in 20 minutes, check that RCS and mobile data are on, remove the device and add it again.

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

First make sure that [RCS is apart from your SMS](#keep-rcs-apart-from-your-sms). After the launch, the problem is no longer limited to test devices.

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

If messages of the `sms` channel arrive with the brand of an RCS agent, see [Keep RCS apart from your SMS](#keep-rcs-apart-from-your-sms).
