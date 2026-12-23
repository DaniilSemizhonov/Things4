import ICAL from "ical.js";
import { dateInZone, wallTimeToMillis } from "./clock.ts";
import type { ProjectColor } from "./appearance.ts";
import { text } from "./model.ts";

export const MAX_ICS_BYTES = 2 * 1024 * 1024;
const MAX_COMPONENTS = 10_000;
const MAX_ITERATIONS = 50_000;
const SUPPORTED_RULES = new Set(["DAILY", "WEEKLY", "MONTHLY", "YEARLY"]);

export interface CalendarEvent {
  id: string;
  title: string;
  start: string;
  end?: string;
  allDay: boolean;
  location: string;
}

export interface ImportedCalendar {
  id: string;
  name: string;
  content: string;
  enabled: boolean;
  color?: ProjectColor;
  url?: string;
  fetchedAt?: number;
  parsed: IcsCalendar;
}

function isCancelled(component: ICAL.Component) {
  return text(component.getFirstPropertyValue("status")).toUpperCase() === "CANCELLED";
}

function timeProperties(component: ICAL.Component) {
  return ["dtstart", "dtend", "rdate", "exdate", "recurrence-id"].flatMap(key => component.getAllProperties(key));
}

function utcKey(time: ICAL.Time): string {
  return time.zone === ICAL.Timezone.localTimezone || time.isDate ? time.toString()
    : time.convertToZone(ICAL.Timezone.utcTimezone).toString();
}

function timeString(time: ICAL.Time): string {
  return time.isDate || time.zone === ICAL.Timezone.localTimezone ? time.toString()
    : new Date(time.toUnixTime() * 1000).toISOString();
}

function timeValue(time: ICAL.Time, zone: string): number {
  if (time.isDate) return wallTimeToMillis(time.toString(), "00:00", zone);
  if (time.zone !== ICAL.Timezone.localTimezone) return time.toUnixTime() * 1000;
  const [date, clock] = time.toString().split("T");
  return wallTimeToMillis(date, clock, zone);
}

function createEvent(uid: string, entry: ICAL.Event, start: ICAL.Time, end: ICAL.Time | null, id = ""): CalendarEvent {
  return {
    id: `${uid}:${id}`, title: text(entry.summary), location: text(entry.location),
    start: timeString(start), end: end ? timeString(end) : undefined, allDay: start.isDate,
  };
}

export class IcsCalendar {
  readonly count: number;
  readonly skipped: number;
  readonly title: string;
  private readonly groups = new Map<string, ICAL.Component[]>();

  constructor(content: string, timezoneComponent: (name: string) => string | undefined) {
    if (new TextEncoder().encode(content).length > MAX_ICS_BYTES) throw new Error("icsTooLarge");
    const root = new ICAL.Component(ICAL.parse(content.replace(/^\uFEFF/, "").trim()));
    if (root.name !== "vcalendar") throw new Error("invalidIcs");
    this.title = text(root.getFirstPropertyValue("name") ?? root.getFirstPropertyValue("x-wr-calname")).trim();
    const components = root.getAllSubcomponents("vevent");
    if (components.length > MAX_COMPONENTS) throw new Error("icsTooLarge");
    const resolved = new Map<string, boolean>();
    const resolveZone = (id: string) => {
      if (resolved.has(id)) return resolved.get(id);
      let exists = Boolean(root.getTimeZoneByID(id));
      if (!exists) {
        const zone = timezoneComponent(id);
        if (zone) {
          root.addSubcomponent(new ICAL.Component(ICAL.parse(zone)));
          exists = true;
        }
      }
      resolved.set(id, exists);
      return exists;
    };
    const selected = new Map<string, Map<string, ICAL.Component>>();
    let skipped = 0;
    for (const component of components) {
      try {
        const uid = text(component.getFirstPropertyValue("uid"));
        const unknownZone = timeProperties(component).some(property => {
          const id = property.getParameter("tzid");
          return typeof id === "string" && !resolveZone(id);
        });
        const unsupportedSeries = component.getAllProperties("rrule").some(property =>
          !SUPPORTED_RULES.has((property.getFirstValue() as ICAL.Recur | null)?.freq ?? ""));
        const original = component.getFirstPropertyValue("recurrence-id");
        const start = component.getFirstPropertyValue("dtstart");
        if (!uid || unknownZone || unsupportedSeries ||
            (component.hasProperty("recurrence-id") && !(original instanceof ICAL.Time)) ||
            (!isCancelled(component) && !(start instanceof ICAL.Time))) {
          skipped++;
          continue;
        }
        const id = original instanceof ICAL.Time ? utcKey(original) : "";
        const records = selected.get(uid) ?? new Map<string, ICAL.Component>();
        const previous = records.get(id);
        if (!previous || sequence(previous) <= sequence(component)) records.set(id, component);
        selected.set(uid, records);
      } catch {
        skipped++;
      }
    }
    if (components.length && !selected.size) throw new Error("invalidIcs");
    for (const [uid, events] of selected) this.groups.set(uid, [...events.values()]);
    this.count = [...selected.values()].reduce((count, group) => count + group.size, 0);
    this.skipped = skipped;
  }

  inRange(from: Date, until: Date, zone: string): CalendarEvent[] {
    const result: CalendarEvent[] = [];
    let iterations = MAX_ITERATIONS;
    const add = (uid: string, entry: ICAL.Event, start: ICAL.Time, end: ICAL.Time | null, id?: string) => {
      const startMs = timeValue(start, zone);
      const endMs = end ? timeValue(end, zone) : startMs;
      if (startMs < until.getTime() && (endMs > from.getTime() || (endMs === startMs && startMs >= from.getTime()))) {
        result.push(createEvent(uid, entry, start, endMs > startMs ? end : null, id));
      }
    };
    for (const [uid, components] of this.groups) {
      const masterComponent = components.find(component => !component.hasProperty("recurrence-id"));
      if (masterComponent && isCancelled(masterComponent)) continue;
      const exceptions = components.filter(component => component !== masterComponent)
        .map(component => new ICAL.Event(component, { exceptions: [] }));
      const explicit = new Set(exceptions.map(exception => utcKey(exception.recurrenceId)));
      const active = exceptions.filter(exception => !isCancelled(exception.component));
      for (const event of active) {
        try {
          add(uid, event, event.startDate, event.endDate, utcKey(event.recurrenceId));
        } catch { /* An invalid occurrence should not hide the rest of the calendar. */ }
      }
      if (!masterComponent) continue;
      try {
        const master = new ICAL.Event(masterComponent, { exceptions: active });
        if (!master.isRecurring()) {
          add(uid, master, master.startDate, master.endDate);
          continue;
        }
        const asDate = master.startDate.isDate;
        const rangeEnd = dateInZone(until.getTime(), zone);
        const iterator = master.iterator();
        const cancelledFrom = exceptions.filter(exception => isCancelled(exception.component) && exception.modifiesFuture())
          .map(exception => timeValue(exception.recurrenceId, zone)).sort((a, b) => a - b)[0] ?? Infinity;
        for (let occurrence = iterations > 0 ? iterator.next() : null; occurrence && iterations-- > 0; occurrence = iterator.next()) {
          const time = timeValue(occurrence, zone);
          if (time >= cancelledFrom || (asDate ? occurrence.toString() >= rangeEnd : time >= until.getTime())) break;
          const id = utcKey(occurrence);
          if (explicit.has(id)) continue;
          const details = master.getOccurrenceDetails(occurrence);
          add(uid, details.item, details.startDate, details.endDate, id);
        }
      } catch { /* Ignore malformed event or recurrence data. */ }
    }
    return result;
  }
}

function sequence(component: ICAL.Component): number {
  const value = component.getFirstPropertyValue("sequence");
  return typeof value === "number" ? value : 0;
}
