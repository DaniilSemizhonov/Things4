import { type Fields, interval, isDate, readTask, type Schedule, text } from "./model.ts";

export type Frequency = "daily" | "weekly";
export type Scheduled = Exclude<Schedule, { kind: "backlog" }>;

interface Rule {
  anchor: string;
  frequency: Frequency;
  until: string;
}

interface Exception {
  schedule?: Scheduled;
  duration?: number;
  skip: boolean;
  done: boolean;
}

export interface Series {
  rule?: Rule;
  exceptions: Map<string, Exception>;
  warnings: string[];
}

export interface Occurrence {
  originalDate: string;
  schedule: Scheduled;
  duration?: number;
  done: boolean;
}

const DAY = 86_400_000;

export function frequencyOf(value: unknown): Frequency | undefined {
  if (value === "daily" || value === "weekly") return value;
}

export function asFields(value: unknown): Fields | undefined {
  if (!value || typeof value !== "object") return;
  const prototype = Object.getPrototypeOf(value);
  if (prototype === Object.prototype || prototype === null) return value as Fields;
}

export function readSeries(fields: Fields, schedule: Schedule): Series {
  const series: Series = { exceptions: new Map(), warnings: [] };
  const frequency = frequencyOf(fields.recurrence);
  const until = text(fields.recurrenceUntil);
  if (frequency) {
    if (schedule.kind === "backlog") series.warnings.push("recurrenceNeedsDate");
    else if (fields.recurrenceUntil != null && (!isDate(until) || until < schedule.date)) {
      series.warnings.push("invalidRecurrenceUntil");
    } else series.rule = { frequency, anchor: schedule.date, until };
  } else if (fields.recurrence != null) {
    series.warnings.push("invalidRecurrence");
  }

  const overrides = asFields(fields.recurrenceOverrides);
  let invalid = fields.recurrenceOverrides != null && !overrides;
  for (const [date, value] of Object.entries(overrides ?? {})) {
    const raw = asFields(value);
    if (!isDate(date) || !raw ||
        (raw.skip !== undefined && typeof raw.skip !== "boolean") ||
        (raw.done !== undefined && typeof raw.done !== "boolean")) {
      invalid = true;
      continue;
    }
    const parsed = readTask({
      type: "task", scheduled: raw.scheduled, startTime: raw.startTime, endTime: raw.endTime,
      endDate: raw.endDate, duration: raw.duration,
    }, "")!;
    let replacement: Scheduled | undefined;
    if (parsed.warnings.length) invalid = true;
    if (raw.scheduled !== undefined || raw.startTime !== undefined || raw.endTime !== undefined || raw.endDate !== undefined) {
      if (parsed.schedule.kind === "backlog" || parsed.warnings.some(warning => warning !== "durationMismatch")) {
        invalid = true;
        continue;
      }
      replacement = parsed.schedule;
    }
    series.exceptions.set(date, { schedule: replacement, duration: parsed.duration, skip: raw.skip === true, done: raw.done === true });
  }
  if (invalid) series.warnings.push("invalidExceptions");
  return series;
}

export function isSeriesDate(rule: Rule | undefined, date: string): boolean {
  if (!rule || !isDate(date) || date < rule.anchor || (rule.until && date > rule.until)) return false;
  return (millis(date) - millis(rule.anchor)) % step(rule.frequency) === 0;
}

export function occurrencesInRange(
  schedule: Scheduled, series: Series, start: string, end: string, duration?: number,
): Occurrence[] {
  const rule = series.rule;
  if (!rule) return [];
  const firstDay = millis(start) - DAY; // A late block from the previous day can still overlap.
  const anchor = millis(rule.anchor);
  const increment = step(rule.frequency);
  const first = anchor + Math.max(0, Math.ceil((firstDay - anchor) / increment)) * increment;
  const stop = Math.min(millis(end), rule.until ? millis(rule.until) + DAY : Infinity);
  const instances: Occurrence[] = [];

  const add = (date: string) => {
    const exception = series.exceptions.get(date);
    if (exception?.skip) return;
    const actual = exception?.schedule ?? placeOnDate(schedule, date);
    if (actual && overlaps(actual, start, end)) instances.push({
      originalDate: date,
      schedule: actual,
      done: exception?.done ?? false,
      duration: actual.kind === "timed" ? actual.duration : exception?.duration ?? duration,
    });
  };

  for (let day = first; day < stop; day += increment) add(new Date(day).toISOString().slice(0, 10));
  for (const [date, exception] of series.exceptions) {
    // A rescheduled occurrence can enter the view from outside the dates generated above.
    const day = millis(date);
    if (exception.schedule && (day < first || day >= stop) && isSeriesDate(rule, date)) add(date);
  }
  return instances;
}

function step(frequency: Frequency): number {
  return frequency === "weekly" ? 7 * DAY : DAY;
}

function millis(date: string): number {
  return Date.parse(`${date}T00:00:00Z`);
}

function placeOnDate(schedule: Scheduled, date: string): Scheduled | undefined {
  if (schedule.kind === "day") return { kind: "day", date };
  // An interval after the largest representable date has no valid end date.
  if (date === "9999-12-31" && schedule.date !== date && schedule.endDate !== schedule.date) return;
  return interval(date, schedule.start, schedule.duration);
}

function overlaps(schedule: Scheduled, start: string, end: string): boolean {
  if (schedule.date >= end) return false;
  if (schedule.kind === "day") return schedule.date >= start;
  return schedule.endDate > start || (schedule.endDate === start && schedule.end !== "00:00");
}
