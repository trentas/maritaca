/**
 * RCS message limits in AWS End User Messaging
 *
 * @see https://docs.aws.amazon.com/sms-voice/latest/userguide/rcs-rich-messaging.html
 */
export const RCS_LIMITS = {
  /** Text message body */
  text: 3072,
  cardTitle: 200,
  cardDescription: 2000,
  /** Buttons on a text message */
  suggestions: 11,
  /** Buttons on a card */
  cardSuggestions: 4,
  suggestionText: 25,
  /** Media and button URLs */
  url: 2000,
  /** Body of the SMS sent as fallback */
  fallbackText: 1600,
  /**
   * Time to live, in seconds (25 seconds to 28 hours). Measured against AWS in
   * December 2026: the documentation says 1 to 172800, but SendRcsMessage refuses
   * the whole message outside this range.
   */
  ttlMin: 25,
  ttl: 100_800,
} as const
