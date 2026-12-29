# Configuring AWS SNS for SMS with Maritaca

This guide explains how to send SMS from **Maritaca** through **AWS**, both on the AWS side (IAM, permissions, access keys, pool, delivery log) and on the Maritaca side (environment variables and API usage).

---

## Overview

Maritaca can send SMS via **AWS** (`SMS_PROVIDER=sns`, the default) or **Twilio**. With AWS there are two ways to send, and the difference is **who chooses the sender**:

| | Who can send your SMS | When to use it |
|---|---|---|
| **Pool** (`AWS_SMS_POOL_ID`) | Only what you put in the pool | Recommended in production. **Required before the account gets an RCS agent** |
| **`sns:Publish`** (no pool) | Whatever AWS chooses from the whole account | Trying it out, or an account where nothing else sends messages |

> **Warning:** without a pool, anything added to the AWS account later can change who your SMS come from. We learned it the hard way: a team added an RCS agent for one product, and the SMS of another product started to arrive **under the wrong brand**. Maritaca showed nothing unusual, because AWS makes the swap after it accepts the message. Details in [Keep RCS apart from your SMS](./aws-rcs.md#keep-rcs-apart-from-your-sms).

You need:

- An **IAM user** (or role) with minimal permissions and, outside AWS, its **access keys** ([Part 1](#part-1-aws-configuration)).
- **AWS_REGION** in the worker ([2.1](#21-environment-variables-worker)).
- For production, a [pool](#23-sending-through-a-pool) and a [delivery log](#24-delivery-log-and-alarm).

---

## Part 1: AWS configuration

### 1.1. IAM policy (minimal permissions)

Create an IAM policy that allows only what Maritaca needs for SNS SMS.

**Option A – Publish + health check (recommended)**

This allows sending SMS and running the provider health check (`GetSMSAttributes`):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "SnsSmsPublish",
      "Effect": "Allow",
      "Action": [
        "sns:Publish"
      ],
      "Resource": "*"
    },
    {
      "Sid": "SnsGetSmsAttributes",
      "Effect": "Allow",
      "Action": [
        "sns:GetSMSAttributes",
        "sns:SetSMSAttributes"
      ],
      "Resource": "*"
    }
  ]
}
```

**Option B – Publish only (minimum)**

If you do not need the SNS health check to succeed, you can use only:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "sns:Publish"
      ],
      "Resource": "*"
    }
  ]
}
```

**Optional – Restrict by region**

To limit the key to a single region (e.g. `us-east-1`), add a condition:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "sns:Publish",
        "sns:GetSMSAttributes"
      ],
      "Resource": "*",
      "Condition": {
        "StringEquals": {
          "aws:RequestedRegion": "us-east-1"
        }
      }
    }
  ]
}
```

Use the same region in Maritaca’s `AWS_REGION` (see below).

**With a pool**

The pool uses another API, so `sns:Publish` is not enough. Add this statement, and keep `sns:Publish` if you want to be able to [go back](#going-back):

```json
{
  "Sid": "SmsThroughPool",
  "Effect": "Allow",
  "Action": "sms-voice:SendTextMessage",
  "Resource": "*"
}
```

### 1.2. Create the IAM user and attach the policy

1. In the **AWS Console**, go to **IAM** → **Users** → **Create user**.
2. Set a name (e.g. `maritaca-sns-sms`) and choose **Next**.
3. Under **Permissions**:
   - Choose **Attach policies directly**.
   - Click **Create policy** (opens in a new tab), switch to the **JSON** tab, paste one of the policy documents above, then **Next**.
   - Name the policy (e.g. `MaritacaSnsSmsOnly`) and **Create policy**.
4. Return to the user creation tab, refresh the policy list, select `MaritacaSnsSmsOnly`, then **Next** → **Create user**.

### 1.3. Create access keys

1. Open the user you created (e.g. `maritaca-sns-sms`).
2. Go to the **Security credentials** tab.
3. Under **Access keys**, click **Create access key**.
4. Choose **Application running outside AWS** (or another use case that allows creating access keys) → **Next** → **Create access key**.
5. Copy the **Access key ID** and **Secret access key** immediately (the secret is shown only once).  
   These become `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` in Maritaca.

### 1.4. AWS account and SNS SMS settings

SMS is available in SNS by default in [regions that support SMS](https://docs.aws.amazon.com/general/latest/gr/end-user-messaging.html). There is no separate “activate SMS” switch; you configure preferences and, if your account is in the SMS sandbox, request production access to send to any number (see [1.5](#15-leaving-the-sms-sandbox-sending-to-any-number)).

**Where to configure SMS in the console**

1. Sign in to the [Amazon SNS console](https://console.aws.amazon.com/sns/home).
2. Select a **region** that supports SMS (e.g. `us-east-1`).
3. In the left navigation, go to **Mobile** → **Text messaging (SMS)** (or **Text messaging (SMS)** directly, depending on the console layout).
4. On the **Mobile text messaging (SMS)** page, find the **Text messaging preferences** section and choose **Edit**.
5. On **Edit text messaging preferences**, set:
   - **Default message type**: `Transactional` (higher reliability) or `Promotional` (lower cost).
   - **Account spend limit** (optional): monthly SMS spend limit in USD (default is often 1.00 USD; you can [request a quota increase](https://console.aws.amazon.com/support/home#/case/create?issueType=service-limit-increase&limitType=service-code-sns) if needed).
   - **Default sender ID** (optional): brand or identifier shown as sender (support varies by country).
6. Choose **Save changes**.

If your account is in the **SMS sandbox**, you can only send to verified destination phone numbers. Add and verify them in the **Sandbox destination phone numbers** section on the same **Text messaging (SMS)** page before testing. To send to any number, you must leave the sandbox (see next section).

See [AWS SNS SMS documentation](https://docs.aws.amazon.com/sns/latest/dg/sms_publish-to-phone.html) and [Setting SMS messaging preferences](https://docs.aws.amazon.com/sns/latest/dg/sms_preferences.html) for details.

### 1.5. Leaving the SMS sandbox (sending to any number)

New AWS SNS SMS accounts start in the **SMS sandbox**. In the sandbox you can only send SMS to **verified destination phone numbers** (up to 10). To send to **any phone number**, you must request **production access** so your account can leave the sandbox.

**Option A – From the SNS console**

1. In the [Amazon SNS console](https://console.aws.amazon.com/sns/home), select a region that supports SMS.
2. Go to **Text messaging (SMS)** (under **Mobile** or in the left navigation).
3. On the **Text messaging (SMS)** page, look for a section related to **Sandbox** (e.g. “SMS sandbox”, “Sandbox destination phone numbers”, or “Account status”).
4. Use the **Request production access** (or similar) link or button, if available in your region/console version.
5. Fill in the form (use case, expected volume, destination countries) and submit. AWS will review and, if approved, your account will be able to send SMS to any recipient (subject to country-specific rules).

**Option B – Via AWS Support (service limit increase)**

If you do not see a “Request production access” option in the console:

1. Open [AWS Support Center](https://console.aws.amazon.com/support/home) → **Create case**.
2. Choose **Service limit increase**.
3. For **Limit type**, select **SNS** (or **SNS Text Messaging** / **SMS**, if listed).
4. In the request, state that you need **SMS production access** (leave the SMS sandbox) to send SMS to any phone number.
5. Provide use case (e.g. transactional notifications, 2FA, alerts), expected volume, and destination countries.
6. Submit the case and wait for AWS to respond (often a few business days).

**Country-specific requirements**

Some countries require additional steps before or after production access:

- **Company registration**: You may need to register your company with AWS End User Messaging (e.g. for certain sender IDs or origination numbers). See [Supported countries and regions for SMS](https://docs.aws.amazon.com/sms-voice/latest/userguide/phone-numbers-sms-by-country.html) in the *AWS End User Messaging SMS User Guide*.
- **Origination identity**: For some regions (e.g. US), you may need a dedicated origination number (10DLC, toll-free, etc.) or sender ID. See [Origination identities for Amazon SNS SMS messages](https://docs.aws.amazon.com/sns/latest/dg/channels-sms-originating-identities.html).

For more on the sandbox and first steps, see [Using the Amazon SNS SMS sandbox](https://docs.aws.amazon.com/sns/latest/dg/sns-sms-sandbox.html).

---

## Part 2: Maritaca configuration

### 2.1. Environment variables (worker)

Set these in the **worker** environment (e.g. `.env` or your deployment config):

| Variable | Required | Description |
|----------|----------|-------------|
| `AWS_REGION` | Yes (for SNS) | AWS region for SNS (e.g. `us-east-1`). |
| `AWS_ACCESS_KEY_ID` | No* | IAM access key ID. Omit when using IAM roles (e.g. EC2/ECS). |
| `AWS_SECRET_ACCESS_KEY` | No* | IAM secret access key. Omit when using IAM roles. |
| `SMS_PROVIDER` | No | `sns` (default) or `twilio`. Set to `sns` to use SNS explicitly. |
| `AWS_SMS_POOL_ID` | With an RCS agent in the account | Sends through this pool instead of `sns:Publish`. Recommended in production. See [2.3](#23-sending-through-a-pool). |
| `AWS_SMS_CONFIGURATION_SET` | No | Configuration set that records the delivery of the SMS sent through the pool. See [2.4](#24-delivery-log-and-alarm). |

\* Required when the worker is not running with an IAM role that grants the SNS permissions above.

**Example `.env` (worker):**

```bash
# SMS via AWS SNS
SMS_PROVIDER=sns
AWS_REGION=us-east-1
AWS_ACCESS_KEY_ID=AKIA...
AWS_SECRET_ACCESS_KEY=...
AWS_SMS_POOL_ID=pool-a1b2c3d4
AWS_SMS_CONFIGURATION_SET=maritaca-sms
```

If you omit `SMS_PROVIDER`, Maritaca defaults to `sns` for SMS. If `AWS_REGION` is not set, the worker still starts, but sending SMS via SNS will fail with a clear error until you set it.

### 2.2. Sending SMS via the API

Send a notification with SMS by including the `sms` channel and a recipient phone number (E.164).

**Example request:**

```bash
curl -X POST http://localhost:7377/v1/messages \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "sender": { "name": "My App" },
    "recipient": { "sms": { "phoneNumber": "+5511999999999" } },
    "channels": ["sms"],
    "payload": {
      "title": "Alert",
      "text": "Your code is 123456."
    }
  }'
```

**SMS-specific overrides** (optional) in the message payload:

- `overrides.sms.messageType`: `Transactional` (default for time-sensitive) or `Promotional`.
- `overrides.sms.senderId`: Sender ID string, ignored when the worker uses a pool (subject to AWS/operator limits; see [SNS SMS attributes](https://docs.aws.amazon.com/sns/latest/dg/sms_attributes.html)).

Example with overrides:

```json
{
  "sender": { "name": "My App" },
  "recipient": { "sms": { "phoneNumber": "+5511999999999" } },
  "channels": ["sms"],
  "payload": { "title": "Hi", "text": "Hello world" },
  "overrides": {
    "sms": {
      "messageType": "Transactional",
      "senderId": "MyBrand"
    }
  }
}
```

Phone numbers must be in **E.164** format (e.g. `+5511999999999`).

### 2.3. Sending through a pool

A pool is a list of senders. When a message names a pool, AWS only considers what is in it, so nothing else in the account can take the message over.

The commands use the AWS CLI (a recent version 2). Run them in the region of `AWS_REGION`: pools are regional.

**1. See what the account already has**

```bash
aws pinpoint-sms-voice-v2 describe-rcs-agents --query 'RcsAgents[].[RcsAgentId,Status]' --output text
aws pinpoint-sms-voice-v2 describe-pools --query 'Pools[].[PoolId,MessageType,SharedRoutesEnabled]' --output text
```

If the first command lists an agent, your SMS are already at risk. Do not wait to finish this section.

**2. Create the pool**

It needs one origination identity to exist. If you have a phone number or sender ID, use it. Otherwise a sender ID of a country that does not require registration is free, and is only used for that country:

```bash
aws pinpoint-sms-voice-v2 request-sender-id \
  --sender-id MYBRAND --iso-country-code PT --message-types TRANSACTIONAL
aws pinpoint-sms-voice-v2 create-pool \
  --origination-identity MYBRAND --iso-country-code PT --message-type TRANSACTIONAL
```

Then turn on shared routes, so that the pool also reaches countries where you have no identity of your own, as SNS does. Deletion protection keeps someone from deleting the pool by mistake, which would stop every SMS:

```bash
aws pinpoint-sms-voice-v2 update-pool --pool-id pool-a1b2c3d4 \
  --shared-routes-enabled --deletion-protection-enabled
```

**3. Give the permission, and test it before you turn the pool on**

Add `sms-voice:SendTextMessage` to the identity of the worker ([1.1](#11-iam-policy-minimal-permissions)). There is no fallback to SNS: if the permission is missing when the pool goes on, **every SMS fails**.

A dry run checks the permission, the pool and the message type without sending anything. Run it **with the worker's credentials**, not with yours. It must return a `MessageId`:

```bash
aws pinpoint-sms-voice-v2 send-text-message --dry-run \
  --origination-identity pool-a1b2c3d4 --message-type TRANSACTIONAL \
  --destination-phone-number +5511999999999 --message-body test
```

**4. Turn it on in the worker**

```bash
AWS_SMS_POOL_ID=pool-a1b2c3d4
```

With Docker Compose, apply it with `docker compose up -d worker`. `docker compose restart` keeps the old variables.

Save the variable wherever your `.env` is generated from, such as a secrets manager. If it gets lost, **nothing fails**: the SMS silently go back to SNS.

**5. Check the route**

Send an SMS. The worker logs which way it went, in the `route` field:

```
"route":"pool","msg":"📱 [SNS SMS] Sending SMS"
```

`"route":"account"` means that the worker did not get the variable. If the account has an RCS agent, also do the [test with a test device](./aws-rcs.md#before-you-add-a-test-device-or-launch-an-agent).

#### What changes with a pool

- **Never add an RCS agent to this pool.** AWS would try it first, for every SMS. If you need a pool for RCS with SMS fallback, create another one.
- **One message type per pool.** AWS refuses a `Promotional` message in a `TRANSACTIONAL` pool.
- **`overrides.sms.senderId` is ignored**, with a warning in the log. Add the sender ID to the pool instead.
- **No fallback to SNS.** If the pool refuses a message, it fails. A fallback would bring back the problem that the pool solves.
- **The SNS delivery status logs do not cover these messages.** Set up the [delivery log](#24-delivery-log-and-alarm).

#### Going back

Remove `AWS_SMS_POOL_ID` and run `docker compose up -d worker`. SMS go through `sns:Publish` again. If the account has an RCS agent, the wrong brand can come back too.

### 2.4. Delivery log and alarm

For Maritaca, an SMS is `delivered` when AWS accepts it. What the carrier answered, and who the SMS was sent as, is only known by AWS. Without this section, that information is lost for SMS sent through a pool.

**1. Create the log group and the role that writes to it**

Replace the account id, and the region if yours is different. `trust.json` lets only this configuration set use the role:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "Service": "sms-voice.amazonaws.com" },
      "Action": "sts:AssumeRole",
      "Condition": {
        "StringEquals": { "aws:SourceAccount": "123456789012" },
        "ArnLike": { "aws:SourceArn": "arn:aws:sms-voice:us-east-1:123456789012:configuration-set/maritaca-sms" }
      }
    }
  ]
}
```

`logs.json`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["logs:CreateLogStream", "logs:DescribeLogStreams", "logs:PutLogEvents"],
      "Resource": "arn:aws:logs:us-east-1:123456789012:log-group:maritaca-sms-events:*"
    }
  ]
}
```

```bash
aws logs create-log-group --log-group-name maritaca-sms-events
aws logs put-retention-policy --log-group-name maritaca-sms-events --retention-in-days 30
aws iam create-role --role-name maritaca-sms-events --assume-role-policy-document file://trust.json
aws iam put-role-policy --role-name maritaca-sms-events --policy-name write-logs --policy-document file://logs.json
```

The events have the **full phone number** of the recipient, but not the text of the message. Set a retention, because by default CloudWatch keeps logs forever, and limit who can read the group.

**2. Create the configuration set**

```bash
aws pinpoint-sms-voice-v2 create-configuration-set --configuration-set-name maritaca-sms
aws pinpoint-sms-voice-v2 create-event-destination \
  --configuration-set-name maritaca-sms \
  --event-destination-name cloudwatch \
  --matching-event-types TEXT_ALL \
  --cloud-watch-logs-destination IamRoleArn=arn:aws:iam::123456789012:role/maritaca-sms-events,LogGroupArn=arn:aws:logs:us-east-1:123456789012:log-group:maritaca-sms-events
```

If the second command says that the role cannot be used, wait a few seconds and repeat: a new role takes a while to be available.

**3. Test it without sending to anyone**

AWS has [simulator numbers](https://docs.aws.amazon.com/sms-voice/latest/userguide/test-phone-numbers.html) that generate real events and never reach a carrier. The one for Brazil works with a pool that has shared routes:

```bash
aws pinpoint-sms-voice-v2 send-text-message \
  --origination-identity pool-a1b2c3d4 --configuration-set-name maritaca-sms \
  --message-type TRANSACTIONAL --destination-phone-number +5511950105030 --message-body test
aws logs tail maritaca-sms-events --since 10m
```

The event arrives in a few seconds:

```json
{
  "eventType": "TEXT_SUCCESSFUL",
  "isFinal": true,
  "originationPhoneNumber": "NOTICE",
  "destinationPhoneNumber": "+5511950105030",
  "messageId": "18e99e3d-efc8-428c-89fd-81ebd5e06f80",
  "messageStatus": "SUCCESSFUL",
  "messageStatusDescription": "Message has been accepted by phone carrier"
}
```

**4. Turn it on in the worker** with `AWS_SMS_CONFIGURATION_SET=maritaca-sms` and `docker compose up -d worker`. If the name is wrong, AWS refuses the messages, so repeat the dry run of [2.3](#23-sending-through-a-pool) with `--configuration-set-name maritaca-sms` first.

**Reading the log**

| Field | What it tells |
|-------|---------------|
| `messageId` | The same as `externalId` in the `attempts` of `GET /v1/messages/:id` |
| `messageStatusDescription` | What happened, in words |
| `isFinal` | `false` means that another event may come. Carriers can take up to 72 hours |
| `originationPhoneNumber` | **Who the message was sent as.** If it starts with `rcs-`, an RCS agent sent it, under its brand |

To find one message:

```bash
aws logs filter-log-events --log-group-name maritaca-sms-events \
  --filter-pattern '{ $.messageId = "18e99e3d-efc8-428c-89fd-81ebd5e06f80" }' \
  --query 'events[].message' --output text
```

**Alarm for SMS sent by an RCS agent**

AWS counts these in CloudWatch, even without a delivery log. In our incident, this metric counted every SMS that arrived under the wrong brand, and none of the messages that were meant to be RCS. Any value above zero is a problem:

```bash
aws cloudwatch put-metric-alarm --alarm-name sms-sent-by-rcs-agent \
  --namespace AWS/SMSVoice --metric-name NumberOfTextMessagePartsDelivered \
  --dimensions Name=OriginationIdentityType,Value=RcsAgent \
  --statistic Sum --period 300 --evaluation-periods 1 \
  --threshold 0 --comparison-operator GreaterThanThreshold \
  --treat-missing-data notBreaching \
  --alarm-actions arn:aws:sns:us-east-1:123456789012:alerts
```

### 2.5. Using Twilio instead of AWS

If you use **Twilio** for SMS instead of AWS, set:

```bash
SMS_PROVIDER=twilio
TWILIO_ACCOUNT_SID=...
TWILIO_AUTH_TOKEN=...
```

and configure the Twilio provider as per your project docs. The API payload (recipient, channels, payload) stays the same; only the provider and env vars change.

---

## Troubleshooting

| Problem | Check |
|---------|-------|
| The SMS arrives with the name and logo of a brand | An RCS agent took it over. Follow [If SMS are already arriving under a brand](./aws-rcs.md#if-sms-are-already-arriving-under-a-brand) |
| Every SMS fails after the pool goes on | `AccessDeniedException`: the worker has no `sms-voice:SendTextMessage`. `ResourceNotFoundException`: the pool or the configuration set does not exist in `AWS_REGION` |
| `AWS_SMS_POOL_ID must be the id or ARN of a pool` | The variable has something else, such as a phone number, a sender ID or an RCS agent |
| Only promotional SMS fail | The pool is `TRANSACTIONAL`. See [what changes with a pool](#what-changes-with-a-pool) |
| The worker logs `"route":"account"` | It did not get `AWS_SMS_POOL_ID`. Recreate it with `docker compose up -d worker` |
| `delivered` in Maritaca, but the SMS did not arrive | Look for the `externalId` in the [delivery log](#24-delivery-log-and-alarm) |
| Nothing in the delivery log | The worker has no `AWS_SMS_CONFIGURATION_SET`, or the trust policy of the role has another account, region or configuration set |

---

## Summary

| Side | What to do |
|------|------------|
| **AWS** | Create an IAM policy with `sns:Publish` (and optionally `sns:GetSMSAttributes`), plus `sms-voice:SendTextMessage` for the pool. Attach it to an IAM user and create access keys. Configure SMS preferences in **SNS** → **Text messaging (SMS)** → **Text messaging preferences** → **Edit**. To send to any number, request production access to leave the SMS sandbox (console or AWS Support). For production, create a pool, a delivery log and the alarm. |
| **Maritaca** | Set `AWS_REGION` and, if not using an IAM role, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. Optionally set `SMS_PROVIDER=sns`. For production, set `AWS_SMS_POOL_ID` and `AWS_SMS_CONFIGURATION_SET`. Send SMS via the API with `channels: ["sms"]` and `recipient.sms.phoneNumber` in E.164. |

---

## References

- [AWS SNS – Publishing to a phone number (SMS)](https://docs.aws.amazon.com/sns/latest/dg/sms_publish-to-phone.html)
- [AWS SNS SMS attributes](https://docs.aws.amazon.com/sns/latest/dg/sms_attributes.html)
- [Setting SMS messaging preferences in Amazon SNS](https://docs.aws.amazon.com/sns/latest/dg/sms_preferences.html)
- [Using the Amazon SNS SMS sandbox](https://docs.aws.amazon.com/sns/latest/dg/sns-sms-sandbox.html)
- [Adding and verifying phone numbers in the SMS sandbox](https://docs.aws.amazon.com/sns/latest/dg/sns-sms-sandbox-verifying-phone-numbers.html)
- [Origination identities for Amazon SNS SMS messages](https://docs.aws.amazon.com/sns/latest/dg/channels-sms-originating-identities.html)
- [Supported countries and regions for SMS (AWS End User Messaging)](https://docs.aws.amazon.com/sms-voice/latest/userguide/phone-numbers-sms-by-country.html)
- [Phone pools (AWS End User Messaging)](https://docs.aws.amazon.com/sms-voice/latest/userguide/phone-pool.html)
- [Event types](https://docs.aws.amazon.com/sms-voice/latest/userguide/configuration-sets-event-types.html) and [event format](https://docs.aws.amazon.com/sms-voice/latest/userguide/configuration-sets-event-format.html)
- [Maritaca API spec](./MARITACA_API_SPEC.md) – message format and channels
