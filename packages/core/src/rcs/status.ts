/**
 * RCS delivery status, as stored in `attempts.provider_last_event`.
 *
 * From least to most advanced. Events can arrive late, repeated or out of
 * order, so a status only replaces the ones before it in this list. The
 * `fallback_*` values refer to the SMS sent when RCS did not deliver.
 */
export const RCS_DELIVERY_STATUSES = [
  'sent',
  'failed',
  'fallback_sent',
  'fallback_failed',
  'fallback_delivered',
  'delivered',
  'read',
] as const

export type RcsDeliveryStatus = (typeof RCS_DELIVERY_STATUSES)[number]

/** Statuses that `status` may replace */
export function rcsStatusesBefore(status: RcsDeliveryStatus): RcsDeliveryStatus[] {
  return RCS_DELIVERY_STATUSES.slice(0, RCS_DELIVERY_STATUSES.indexOf(status))
}
