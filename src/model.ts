export type Fields = Record<string, unknown>;
export type Patch = Record<string, string | number | boolean | string[] | Subtask[] | Fields | undefined>;

export interface Subtask extends Fields {
  title: string;
  done: boolean;
}

export type Schedule =
  | { kind: "backlog" }
  | { kind: "day"; date: string }
  | { kind: "timed"; date: string; start: string; endDate: string; end: string; duration: number };

export interface Task {
  title: string;
  status: string;
  priority: string;
  projects: string[];
  tags: string[];
  subtasks: Subtask[] | undefined;
  due: string;
  duration?: number;
  schedule: Schedule;
  warnings: string[];
}

export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function strings(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value]).map(text).filter(Boolean);
}

function readSubtasks(value: unknown): Subtask[] | undefined {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return;
  if (value.every((item): item is Subtask => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    return typeof item.title === "string" && item.title.trim().length > 0 && typeof item.done === "boolean";
  })) return value;
}

export function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function isTime(value: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function isDuration(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 1440;
}

export function interval(date: string, start: string, duration: number): Extract<Schedule, { kind: "timed" }> {
  if (!isDate(date) || !isTime(start) || !isDuration(duration)) throw new Error("invalidInterval");
  const finish = new Date(Date.parse(`${date}T${start}:00Z`) + duration * 60_000).toISOString();
  const endDate = finish.slice(0, 10);
  if (!isDate(endDate)) throw new Error("invalidInterval");
  return { kind: "timed", date, start, endDate, end: finish.slice(11, 16), duration };
}

export function intervalBetween(date: string, start: string, endDate: string, end: string) {
  if (!isDate(endDate) || !isTime(end)) throw new Error("invalidInterval");
  const duration = (Date.parse(`${endDate}T${end}:00Z`) - Date.parse(`${date}T${start}:00Z`)) / 60_000;
  return interval(date, start, duration);
}

export function readTask(fields: Fields, basename: string): Task | undefined {
  if (fields.type !== "task") return;
  const tags = strings(fields.tags);
  const warnings: string[] = [];
  const subtasks = readSubtasks(fields.subtasks);
  if (!subtasks) warnings.push("invalidSubtasks");
  const date = text(fields.scheduled);
  const start = text(fields.startTime);
  const end = text(fields.endTime);
  const endDate = text(fields.endDate) || date;
  const duration = isDuration(fields.duration) ? fields.duration : undefined;
  const has = (key: string) => fields[key] != null && fields[key] !== "";
  const hasTime = has("startTime") || has("endTime") || has("endDate");
  const due = text(fields.due);
  let schedule: Schedule = { kind: "backlog" };
  if ((has("scheduled") && !isDate(date)) || (!date && hasTime)) warnings.push("invalidDate");
  if (has("due") && !isDate(due)) warnings.push("invalidDue");
  if (has("duration") && !duration) warnings.push("invalidDuration");
  if (isDate(date)) {
    schedule = { kind: "day", date };
    if (hasTime) {
      try {
        if ((has("endDate") && (!isDate(text(fields.endDate)) || !end)) || (has("endTime") && !end)) throw new Error();
        const timed = end ? intervalBetween(date, start, endDate, end) : interval(date, start, duration ?? 30);
        if (duration && timed.duration !== duration) warnings.push("durationMismatch");
        schedule = timed;
      } catch {
        warnings.push("invalidInterval");
      }
    }
  }
  return {
    tags, due, schedule, warnings, subtasks,
    title: text(fields.title).trim() || basename,
    status: typeof fields.status === "boolean" ? String(fields.status) : text(fields.status) || "todo",
    priority: text(fields.priority),
    projects: strings(fields.project),
    duration: schedule.kind === "timed" ? schedule.duration : duration,
  };
}

export function schedulePatch(schedule: Schedule, retainedDuration?: number): Patch {
  const patch: Patch = {
    scheduled: schedule.kind === "backlog" ? undefined : schedule.date,
    startTime: undefined,
    endTime: undefined,
    endDate: undefined,
  };
  if (schedule.kind === "timed") {
    patch.endTime = schedule.end;
    patch.endDate = schedule.date === schedule.endDate ? undefined : schedule.endDate;
    patch.duration = schedule.duration;
    patch.startTime = schedule.start;
  } else if (retainedDuration !== undefined) patch.duration = retainedDuration;
  return patch;
}

export function isCompleted(task: Task): boolean {
  return task.status === "done" || task.status === "true";
}
