import { readTimeZone } from "./clock.ts";

export const WEEKDAYS = [1, 2, 3, 4, 5, 6, 0] as const;
export const GRID_STEPS = [15, 30, 60] as const;
export const SNAP_STEPS = [5, 15] as const;
export const DEFAULT_TASK_FOLDER = "Things4 Tasks";

export interface CalendarPreferences {
  firstDay: typeof WEEKDAYS[number];
  gridMinutes: typeof GRID_STEPS[number];
  snapMinutes: typeof SNAP_STEPS[number];
  timeZone: string;
  taskFolder: string;
}

export function readPreferences(value: unknown): CalendarPreferences {
  const data = value && typeof value === "object" ? value as Record<string, unknown> : {};
  return {
    firstDay: readOption(WEEKDAYS, data.firstDay, 1),
    gridMinutes: readOption(GRID_STEPS, data.gridMinutes, 30),
    snapMinutes: readOption(SNAP_STEPS, data.snapMinutes, 15),
    timeZone: readTimeZone(data.timeZone),
    taskFolder: readTaskFolder(data.taskFolder) ?? DEFAULT_TASK_FOLDER,
  };
}

export function readTaskFolder(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const path = value.trim();
  if (!path) return DEFAULT_TASK_FOLDER;
  if (path === "/") return "/";
  const parts = path.replace(/\/+$/, "").split("/");
  if (parts.some(part => !part.trim() || part.trim().startsWith(".") ||
    /[\\:*?"<>|\u0000-\u001f]/.test(part))) return;
  return parts.join("/");
}

function readOption<T extends number>(options: readonly T[], value: unknown, fallback: T): T {
  return options.find(option => option === value) ?? fallback;
}

export function calendarOptions({ firstDay, gridMinutes, snapMinutes }: CalendarPreferences) {
  return {
    firstDay,
    slotDuration: { minutes: gridMinutes },
    snapDuration: { minutes: snapMinutes },
  };
}
