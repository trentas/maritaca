/**
 * RCS events captured from AWS End User Messaging in December 2026, sent by a
 * testing agent in Brazil. Ids, phone number and agent were replaced; every other
 * field is as AWS sent it.
 *
 * They differ from the AWS documentation: `agentIsoCountryCode` is missing, and an
 * expired message comes as TTL_EXPIRED, not as TTL_EXPIRATION_REVOKED.
 */
export const CAPTURED_RCS_EVENTS = {
  /** The phone received the message */
  RCS_DELIVERED: {
    eventType: 'RCS_DELIVERED',
    eventVersion: '1.0',
    eventTimestamp: 1798513066552,
    isFinal: true,
    originationPhoneNumber: 'rcs-a1b2c3d4',
    destinationPhoneNumber: '+5511999999999',
    isoCountryCode: 'BR',
    isInternationalSend: false,
    messageId: '00000000-0000-4000-8000-000000000001',
    messageRequestTimestamp: 1798513059983,
    messageEncoding: 'UNICODE',
    messageType: 'TRANSACTIONAL',
    messageStatus: 'DELIVERED',
    messageStatusDescription: 'Message has been accepted by phone',
    context: {
      maritacaMessageId: 'msg-delivered',
    },
    totalMessageParts: 1,
    totalMessagePrice: 0.03,
    totalCarrierFee: 0.0,
    rcsMetadata: {
      billingEventType: 'BASIC',
    },
    rcsBusinessId: 'acme_a1b2c3d4_agent',
  },
  /** The person opened it. Comes after RCS_DELIVERED, which already had isFinal: true */
  RCS_READ: {
    eventType: 'RCS_READ',
    eventVersion: '1.0',
    eventTimestamp: 1798513892320,
    isFinal: true,
    originationPhoneNumber: 'rcs-a1b2c3d4',
    destinationPhoneNumber: '+5511999999999',
    isoCountryCode: 'BR',
    isInternationalSend: false,
    messageId: '00000000-0000-4000-8000-000000000001',
    messageRequestTimestamp: 1798513059983,
    messageEncoding: 'UNICODE',
    messageType: 'TRANSACTIONAL',
    messageStatus: 'READ',
    messageStatusDescription: 'Message has been read by recipient',
    context: {
      maritacaMessageId: 'msg-delivered',
    },
    totalMessageParts: 1,
    totalMessagePrice: 0.0,
    totalCarrierFee: 0.0,
    rcsBusinessId: 'acme_a1b2c3d4_agent',
  },
  /** Sent with a TTL of 60 seconds to a phone that was offline */
  RCS_TTL_EXPIRED: {
    eventType: 'RCS_TTL_EXPIRED',
    eventVersion: '1.0',
    eventTimestamp: 1798513993574,
    isFinal: true,
    originationPhoneNumber: 'rcs-a1b2c3d4',
    destinationPhoneNumber: '+5511999999999',
    isoCountryCode: 'BR',
    isInternationalSend: false,
    messageId: '00000000-0000-4000-8000-000000000002',
    messageRequestTimestamp: 1798513933358,
    messageEncoding: 'UNICODE',
    messageType: 'TRANSACTIONAL',
    messageStatus: 'TTL_EXPIRED',
    messageStatusDescription: 'The delivery TTL has expired',
    context: {
      maritacaMessageId: 'msg-expired',
    },
    totalMessageParts: 1,
    totalMessagePrice: 0.03,
    totalCarrierFee: 0.0,
    rcsMetadata: {
      billingEventType: 'BASIC',
    },
    rcsBusinessId: 'acme_a1b2c3d4_agent',
  },
}
