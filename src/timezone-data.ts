import { tzlib_get_ical_block, tzlib_get_timezones } from "timezones-ical-library";

const supportedZones = new Set(tzlib_get_timezones(false) as string[]);

export function timezoneComponent(name: string): string | undefined {
  if (!supportedZones.has(name)) return;
  const result = tzlib_get_ical_block(name);
  if (!Array.isArray(result) || !result[0]?.startsWith("BEGIN:VTIMEZONE")) return;
  return result[0].replace(/^TZID:[^\r\n]*/m, `TZID:${name}`).replace(/^TZURL:.*\r?\n/gm, "");
}
