import type { Task } from "./model.ts";
import { asFields } from "./series.ts";

export const PROJECT_PALETTE = {
  sky: "#5baae2",
  teal: "#58a69c",
  gold: "#d7a640",
  rose: "#dc747d",
  iris: "#9186d5",
  amber: "#df925a",
  moss: "#86a768",
  slate: "#7797b7",
} as const;

export type ProjectColor = keyof typeof PROJECT_PALETTE;
export type ProjectColors = ReadonlyMap<string, ProjectColor>;
export const GROUP_MODES = ["project", "tag", "priority"] as const;
export type GroupMode = typeof GROUP_MODES[number];
const colors = Object.keys(PROJECT_PALETTE) as ProjectColor[];

export function readProjectColors(value: unknown): Map<string, ProjectColor> {
  const saved = new Map<string, ProjectColor>();
  for (const [project, color] of Object.entries(asFields(value) ?? {})) {
    if (project.trim() && typeof color === "string" && Object.hasOwn(PROJECT_PALETTE, color)) {
      saved.set(project, color as ProjectColor);
    }
  }
  return saved;
}

export function taskColor(projects: ProjectColors, project?: string): string {
  if (!project) return "var(--things4-inbox-color, #8494af)";
  const selected = projects.get(project);
  if (selected) return PROJECT_PALETTE[selected];
  let hash = 0;
  for (const letter of project) hash = (Math.imul(hash, 31) + (letter.codePointAt(0) ?? 0)) >>> 0;
  return PROJECT_PALETTE[colors[hash % colors.length]];
}

export function groupKey(task: Task, mode: GroupMode): string {
  if (mode === "priority") return task.priority;
  if (mode === "tag") return task.tags[0]?.replace(/^#/, "") ?? "";
  return task.projects[0] ?? "";
}

const priorityOrder = ["urgent", "high", "medium", "normal", "low", "none", ""];
export function compareGroups(mode: GroupMode, left: string, right: string): number {
  if (mode !== "priority") return Number(Boolean(left)) - Number(Boolean(right)) || left.localeCompare(right);
  const rank = (value: string) => {
    const index = priorityOrder.indexOf(value.toLowerCase());
    return index === -1 ? priorityOrder.length - 2 : index;
  };
  return rank(left) - rank(right) || left.localeCompare(right);
}
