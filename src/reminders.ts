import { asFields } from "./series.ts";

export const REMINDER_ANCHORS = ["scheduled", "due"] as const;
export const MAX_LEAD_MINUTES = 7 * 24 * 60;

export type ReminderAnchor = typeof REMINDER_ANCHORS[number];
export type ReminderOffsets = Partial<Record<ReminderAnchor, number>>;

export function isReminderOffset(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_LEAD_MINUTES;
}

export function readReminders(value: unknown) {
  const fields = asFields(value);
  const offsets: ReminderOffsets = {};
  let invalid = value != null && !fields;
  for (const anchor of REMINDER_ANCHORS) {
    const offset = fields?.[anchor];
    if (isReminderOffset(offset)) offsets[anchor] = offset;
    else if (offset !== undefined) invalid = true;
  }
  return { offsets, invalid };
}
