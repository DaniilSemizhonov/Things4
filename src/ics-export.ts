import { wallTimeToMillis, zoneName } from "./clock.ts";
import { isCompleted, isDate, text } from "./model.ts";
import { isSeriesDate, type Scheduled } from "./series.ts";
import type { TaskEntry } from "./store.ts";

type ExportOptions = {
  timeZone: string;
  timezoneComponent: (name: string) => string | undefined;
  deadlineLabel: string;
  now?: number;
};

const DATE_ONLY_HOUR = 9;
const encoder = new TextEncoder();

export async function exportCalendar(entries: readonly TaskEntry[], options: ExportOptions) {
  const { deadlineLabel, now = Date.now() } = options;
  const name = zoneName(options.timeZone);
  const stamp = utcTime(now);
  let usedTimezone: string | undefined;
  const eventTime = (property: string, date: string, time?: string, repeat = false): string => {
    if (!time) return `${property};VALUE=DATE:${compactDate(date)}`;
    if (repeat && name !== "UTC") {
      usedTimezone ??= options.timezoneComponent(name);
      if (!usedTimezone) throw new Error("icsZoneUnsupported");
      return `${property};TZID=${name}:${compactDate(date)}T${time.replace(":", "")}00`;
    }
    return `${property}:${utcTime(wallTimeToMillis(date, time, options.timeZone))}`;
  };
  const uidCounts = new Map<string, number>();
  const active = entries.filter(entry => !isCompleted(entry.task));
  for (const { fields } of active) {
    const id = text(fields.id).trim();
    if (id) uidCounts.set(id, (uidCounts.get(id) ?? 0) + 1);
  }
  const lines: string[] = [];
  for (const { entry, uid } of await Promise.all(active.map(async entry => {
    const id = text(entry.fields.id).trim();
    const identity = id && uidCounts.get(id) === 1 ? `id:${id}` : `path:${entry.file.path}`;
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(identity)));
    const uid = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
    return { entry, uid };
  }))) {
    const { task, series, reminders: { offsets } } = entry;
    const { schedule } = task;
    const event = (suffix: string, title: string, properties: string[], lead: number | undefined) => {
      lines.push("BEGIN:VEVENT", `UID:${uid}${suffix}@things4`, `DTSTAMP:${stamp}`, `SUMMARY:${icsText(title)}`, ...properties);
      if (lead !== undefined) lines.push("BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${icsText(title)}`,
        `TRIGGER:${alarmDuration(lead)}`, "END:VALARM");
      lines.push("END:VEVENT");
    };
    const scheduleLines = (value: Scheduled, repeat: boolean) => value.kind === "day"
      ? [eventTime("DTSTART", value.date)]
      : [eventTime("DTSTART", value.date, value.start, repeat), eventTime("DTEND", value.endDate, value.end, repeat)];
    const scheduledLead = (value: Scheduled) => offsets.scheduled === undefined ? undefined
      : (value.kind === "day" ? DATE_ONLY_HOUR * 60 : 0) - offsets.scheduled;

    if (schedule.kind !== "backlog") {
      const { rule } = series;
      const properties = scheduleLines(schedule, Boolean(rule));
      const repeatId = (property: string, date: string) => schedule.kind === "day"
        ? eventTime(property, date)
        : eventTime(property, date, schedule.start, true);
      const moved: Array<[string, Scheduled]> = [];
      if (rule) {
        const until = !rule.until ? "" : schedule.kind === "day"
          ? compactDate(rule.until)
          : utcTime(wallTimeToMillis(rule.until, schedule.start, options.timeZone));
        properties.push(`RRULE:FREQ=${rule.frequency.toUpperCase()}${until ? `;UNTIL=${until}` : ""}`);
        for (const [date, exception] of series.exceptions) {
          if (!isSeriesDate(rule, date)) continue;
          if (exception.skip || exception.done) properties.push(repeatId("EXDATE", date));
          else if (exception.schedule) moved.push([date, exception.schedule]);
        }
      }
      event("", task.title, properties, scheduledLead(schedule));
      for (const [date, replacement] of moved) {
        event("", task.title, [repeatId("RECURRENCE-ID", date), ...scheduleLines(replacement, schedule.kind === "timed")],
          scheduledLead(replacement));
      }
    }
    if (offsets.due !== undefined && isDate(task.due)) {
      const start = wallTimeToMillis(task.due, `${String(DATE_ONLY_HOUR).padStart(2, "0")}:00`, options.timeZone);
      event("-due", `${deadlineLabel}: ${task.title}`,
        [`DTSTART:${utcTime(start)}`, `DTEND:${utcTime(start + 60_000)}`, "TRANSP:TRANSPARENT"], -offsets.due);
    }
  }
  const components = usedTimezone?.trim().split(/\r?\n/) ?? [];
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Things4//Calendar//EN", "CALSCALE:GREGORIAN", "X-WR-CALNAME:Things4",
    ...components, ...lines, "END:VCALENDAR", ""].map(foldLine).join("\r\n");
}

function compactDate(date: string): string {
  return date.replace(/-/g, "");
}

function utcTime(timestamp: number): string {
  return new Date(timestamp).toISOString().replace(/[-:]|\.\d{3}/g, "");
}

function icsText(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\r\n|\r|\n/g, "\\n").replace(/[;,]/g, "\\$&")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}

function alarmDuration(minutes: number): string {
  return `${minutes < 0 ? "-" : ""}PT${Math.abs(minutes)}M`;
}

function foldLine(line: string): string {
  if (encoder.encode(line).length <= 75) return line;
  let output = "";
  let length = 0;
  for (const character of line) {
    const bytes = encoder.encode(character).length;
    if (length + bytes > 75) {
      output += "\r\n ";
      length = 1;
    }
    output += character;
    length += bytes;
  }
  return output;
}
