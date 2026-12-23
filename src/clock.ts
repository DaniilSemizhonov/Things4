import { DateTime } from "luxon";

export const DEVICE_ZONE = "device";

export function readTimeZone(value: unknown): string {
  if (typeof value !== "string" || value === DEVICE_ZONE) return DEVICE_ZONE;
  const zone = value.trim();
  if (!/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(zone)) return DEVICE_ZONE;
  try {
    return new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return DEVICE_ZONE;
  }
}

export function calendarZone(zone: string): string {
  return zone === DEVICE_ZONE ? "local" : zone;
}

export function zoneName(zone: string): string {
  return zone === DEVICE_ZONE ? Intl.DateTimeFormat().resolvedOptions().timeZone : zone;
}

export function zoneOptions(current: string): string[] {
  const fallback = ["America/New_York", "Europe/London", "Europe/Moscow", "Asia/Tokyo", "Asia/Kolkata", "Australia/Sydney"];
  const listed = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : fallback;
  const zones = new Set([...listed, zoneName(DEVICE_ZONE), current]);
  zones.delete(DEVICE_ZONE);
  zones.delete("UTC");
  return [DEVICE_ZONE, "UTC", ...[...zones].sort()];
}

export function dateInZone(timestamp: number, zone: string, days = 0): string {
  return DateTime.fromMillis(timestamp, { zone: calendarZone(zone) }).plus({ days }).toISODate() ?? "";
}

export function offsetLabel(timestamp: number, zone: string): string {
  const time = DateTime.fromMillis(timestamp, { zone: calendarZone(zone) });
  return time.offset ? `UTC${time.toFormat("ZZ")}` : "UTC";
}

export function wallTimeToMillis(date: string, time: string, zone: string): number {
  const wallTime = DateTime.fromISO(`${date}T${time}`, { zone: calendarZone(zone) });
  // When clocks repeat an hour, use its first occurrence. Luxon moves missing times forward by the gap.
  return Math.min(...wallTime.getPossibleOffsets().map(option => option.toMillis()));
}
