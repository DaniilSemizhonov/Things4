import ICAL from "ical.js";
import { DateTime } from "luxon";
import type { DavObject } from "./caldav.ts";
import { wallTimeToMillis } from "./clock.ts";
import { intervalBetween, isDate, isTime, schedulePatch, type Patch } from "./model.ts";
import type { Scheduled } from "./series.ts";
import { timezoneComponent } from "./timezone-data.ts";

export type SyncEvent = { title: string; start: string; end: string };
export type RemoteEvent = { uid: string; object: DavObject; value?: SyncEvent; deleted?: boolean };

export async function syncId(value: string) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
}

export function eventFromSchedule(title: string, schedule: Scheduled, zone: string): SyncEvent {
  if (schedule.kind === "day") return { title, start: schedule.date, end: nextDay(schedule.date) };
  const start = wallTimeToMillis(schedule.date, schedule.start, zone);
  const end = wallTimeToMillis(schedule.endDate, schedule.end, zone);
  if (end <= start) throw new Error("davUnsupportedEvent");
  return { title, start: new Date(start).toISOString(), end: new Date(end).toISOString() };
}

export function scheduleFromEvent(event: SyncEvent, zone: string): Scheduled {
  if (isDate(event.start)) {
    if (event.end !== nextDay(event.start)) throw new Error("davUnsupportedEvent");
    return { kind: "day", date: event.start };
  }
  const start = dateAndTime(event.start, zone);
  const end = dateAndTime(event.end, zone);
  const schedule = intervalBetween(start.date, start.time, end.date, end.time);
  const original = eventFromSchedule(event.title, schedule, zone);
  if (original.start !== event.start || original.end !== event.end) throw new Error("davUnsupportedEvent");
  return schedule;
}

export function patchFromEvent(event: SyncEvent, zone: string): Patch {
  return { title: event.title, ...schedulePatch(scheduleFromEvent(event, zone)) };
}

export function readDavEvent(object: DavObject, zone: string): RemoteEvent {
  let root: ICAL.Component;
  try {
    root = readCalendar(object.content);
  } catch {
    throw new Error("invalidDavResponse");
  }
  const events = root.getAllSubcomponents("vevent");
  const uid = events[0]?.getFirstPropertyValue("uid");
  if (typeof uid !== "string" || !uid || events.some(event => event.getFirstPropertyValue("uid") !== uid)) {
    throw new Error("invalidDavResponse");
  }
  const remote: RemoteEvent = { uid, object };
  if (events.length !== 1) return remote;
  const component = events[0];
  if (component.getFirstPropertyValue("status") === "CANCELLED") return { ...remote, deleted: true };
  if (["rrule", "rdate", "recurrence-id", "exrule", "exdate", "organizer", "attendee"].some(key => component.hasProperty(key))) return remote;
  try {
    for (const key of ["dtstart", "dtend"]) {
      const tzid = component.getFirstProperty(key)?.getParameter("tzid");
      if (typeof tzid !== "string" || root.getTimeZoneByID(tzid)) continue;
      const zoneData = timezoneComponent(tzid);
      if (!zoneData) return remote;
      root.addSubcomponent(new ICAL.Component(ICAL.parse(zoneData)));
    }
    const event = new ICAL.Event(component);
    const title = event.summary?.trim();
    if (!title) return remote;
    const value = { title, start: valueOf(event.startDate, zone), end: valueOf(event.endDate, zone) };
    scheduleFromEvent(value, zone);
    return { ...remote, value };
  } catch {
    return remote;
  }
}

export function encodeDavEvent(uid: string, value: SyncEvent, existing?: DavObject, minutes?: number): string {
  const root = existing ? readCalendar(existing.content) : new ICAL.Component("vcalendar");
  if (!existing) {
    root.updatePropertyWithValue("version", "2.0");
    root.updatePropertyWithValue("prodid", "-//Things4//CalDAV//EN");
    root.addSubcomponent(new ICAL.Component("vevent"));
  }
  const event = new ICAL.Event(root.getFirstSubcomponent("vevent")!);
  event.uid = uid;
  event.summary = value.title;
  event.startDate = parseTime(value.start);
  event.endDate = parseTime(value.end);
  // ICAL.Event's setter can retain the original TZID when replacing a named value with UTC.
  for (const key of ["dtstart", "dtend"]) event.component.getFirstProperty(key)?.removeParameter("tzid");
  event.component.updatePropertyWithValue("dtstamp", ICAL.Time.fromJSDate(new Date(), true));
  if (minutes !== undefined) {
    const alarm = new ICAL.Component("valarm");
    alarm.updatePropertyWithValue("action", "DISPLAY");
    alarm.updatePropertyWithValue("description", value.title);
    const offset = (isDate(value.start) ? 540 : 0) - minutes;
    alarm.updatePropertyWithValue("trigger", ICAL.Duration.fromSeconds(offset * 60));
    event.component.addSubcomponent(alarm);
  }
  return `${root.toString()}\r\n`;
}

function readCalendar(content: string): ICAL.Component {
  const root = new ICAL.Component(ICAL.parse(content.trim()));
  if (root.name !== "vcalendar") throw new Error("invalidDavResponse");
  return root;
}

function valueOf(time: ICAL.Time, zone: string): string {
  if (time.isDate) return time.toString();
  if (time.zone !== ICAL.Timezone.localTimezone) return new Date(time.toUnixTime() * 1000).toISOString();
  const [date, clock] = time.toString().split("T");
  return new Date(wallTimeToMillis(date, clock, zone)).toISOString();
}

function dateAndTime(value: string, zone: string) {
  const time = DateTime.fromISO(value, { zone });
  const date = time.toISODate() ?? "";
  const clock = time.toFormat("HH:mm");
  if (!isDate(date) || !isTime(clock)) throw new Error("davUnsupportedEvent");
  return { date, time: clock };
}

function parseTime(value: string): ICAL.Time {
  return isDate(value) ? ICAL.Time.fromDateString(value) : ICAL.Time.fromJSDate(new Date(value), true);
}

function nextDay(date: string): string {
  return DateTime.fromISO(date, { zone: "UTC" }).plus({ days: 1 }).toISODate() ?? "";
}
