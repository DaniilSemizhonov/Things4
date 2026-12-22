import { type App, Modal, Notice } from "obsidian";
import { stringify } from "yaml";
import { interval, intervalBetween, isDate, isDuration, type Patch, type Schedule, schedulePatch } from "./model.ts";
import { Conflict, type TaskEntry } from "./store.ts";
import { t } from "./strings.ts";

export async function resolveEdit(app: App, apply: (conflict?: Conflict) => Promise<unknown>): Promise<boolean> {
  let conflict: Conflict | undefined;
  for (;;) {
    try {
      await apply(conflict);
      return true;
    } catch (error) {
      if (error instanceof Conflict) {
        if (!await confirmConflict(app, error)) return false;
        conflict = error;
      } else {
        errorNotice(error);
        return false;
      }
    }
  }
}

function errorNotice(error: unknown) {
  const key = error instanceof Error ? error.message : "writeError";
  const message = t(key);
  if (message === key) console.error("Things4", error);
  new Notice(message === key ? t("writeError") : message);
}

function confirmConflict(app: App, conflict: Conflict): Promise<boolean> {
  return new Promise(resolve => {
    const modal = new Modal(app);
    modal.setTitle(t("conflict"));
    modal.contentEl.createEl("p", { text: t("conflictHint") });
    const table = modal.contentEl.createEl("table", { cls: "things4-conflict" });
    const header = table.createTHead().insertRow();
    for (const key of ["field", "expected", "actual", "proposed"]) header.createEl("th", { text: t(key) });
    const body = table.createTBody();
    for (const item of conflict.conflicts) {
      const row = body.insertRow();
      row.insertCell().setText(item.key);
      for (const value of [item.expected, item.actual, item.proposed]) {
        row.insertCell().createEl("pre", { text: value === undefined ? t("noValue") : stringify(value) });
      }
    }
    const actions = modal.contentEl.createDiv("things4-actions");
    actions.createEl("button", { text: t("keep") }).onclick = () => modal.close();
    actions.createEl("button", { text: t("overwrite"), cls: "mod-cta" }).onclick = () => {
      resolve(true);
      modal.close();
    };
    modal.onClose = () => resolve(false);
    modal.open();
  });
}

class TaskForm extends Modal {
  readonly form: HTMLFormElement;

  constructor(app: App, title: string) {
    super(app);
    this.setTitle(title);
    this.form = this.contentEl.createEl("form", { cls: "things4-form" });
  }

  input(label: string, value = "", type = "text") {
    return this.form.createEl("label", { text: t(label) }).createEl("input", { type, value });
  }

  save(handler: () => Promise<boolean>) {
    const actions = this.form.createDiv("things4-actions");
    actions.createEl("button", { text: t("cancel"), type: "button" }).onclick = () => this.close();
    const save = actions.createEl("button", { text: t("save"), type: "submit", cls: "mod-cta" });
    this.form.onsubmit = async event => {
      event.preventDefault();
      if (save.disabled) return;
      save.disabled = true;
      try {
        if (await handler()) this.close();
      } catch (error) {
        errorNotice(error);
      } finally {
        save.disabled = false;
      }
    };
  }
}

export function editTask(
  app: App, entry: TaskEntry | undefined, initial: Schedule,
  save: (title: string, patch: Patch, body?: string) => Promise<boolean>,
) {
  const modal = new TaskForm(app, t(entry ? "edit" : "create"));
  const title = modal.input("title", entry?.task.title);
  title.required = true;
  const status = modal.input("status", entry?.task.status ?? "todo");
  const priority = modal.input("priority", entry?.task.priority);
  const project = modal.input("project", entry?.task.projects.join(", "));
  const tags = modal.input("tags", entry?.task.tags.join(", "));
  const due = modal.input("due", entry?.task.due, "date");
  const body = modal.form.createEl("label", { text: t("description") }).createEl("textarea");
  body.rows = 7;
  body.value = entry?.body ?? "";
  const initialBody = body.value;
  const schedule = entry ? undefined : scheduleInputs(modal, initial);
  const initialValues = [title, status, priority, project, tags, due].map(input => input.value);
  modal.save(async () => {
    if (!title.value.trim()) {
      title.focus();
      return false;
    }
    const fields = [title, status, priority, project, tags, due];
    const keys = ["title", "status", "priority", "project", "tags", "due"];
    const patch = schedule ? schedule() : {};
    for (const [index, input] of fields.entries()) {
      const value = input.value.trim();
      if (entry && input.value === initialValues[index]) continue;
      const key = keys[index];
      if (key === "tags") patch[key] = value ? splitList(value) : undefined;
      else if (key === "project") {
        const projects = splitList(value);
        patch[key] = projects.length > 1 ? projects : projects[0];
      } else patch[key] = value || undefined;
    }
    return save(title.value.trim(), patch, !entry || body.value !== initialBody ? body.value : undefined);
  });
  modal.open();
  title.focus();
  return modal;
}

function splitList(value: string) {
  return value.split(",").map(item => item.trim()).filter(Boolean);
}

export function editSchedule(app: App, entry: TaskEntry, save: (patch: Patch) => Promise<boolean>) {
  const modal = new TaskForm(app, `${t("schedule")}: ${entry.task.title}`);
  const read = scheduleInputs(modal, entry.task.schedule, entry.task.duration, entry.fields.duration == null);
  modal.save(() => save(read()));
  modal.open();
}

function scheduleInputs(modal: TaskForm, schedule: Schedule, savedDuration?: number, deriveDuration = false): () => Patch {
  const date = modal.input("date", schedule.kind === "backlog" ? "" : schedule.date, "date");
  const start = modal.input("start", schedule.kind === "timed" ? schedule.start : "", "time");
  const end = modal.input("end", schedule.kind === "timed" ? schedule.end : "", "time");
  const endDate = modal.input("endDate", schedule.kind === "timed" && schedule.endDate !== schedule.date ? schedule.endDate : "", "date");
  const initialDuration = schedule.kind === "timed" ? schedule.duration : savedDuration;
  const duration = modal.input("duration", initialDuration?.toString(), "number");
  duration.min = "1";
  duration.max = "1440";
  duration.addEventListener("input", () => {
    end.value = "";
    endDate.value = "";
  });
  modal.form.createEl("small", { text: t("durationHint") });
  return () => {
    const minutes = duration.valueAsNumber;
    if (duration.value && !isDuration(minutes)) throw new Error("invalidDuration");
    if (start.value) {
      const timed = end.value
        ? intervalBetween(date.value, start.value, endDate.value || date.value, end.value)
        : interval(date.value, start.value, isDuration(minutes) ? minutes : 30);
      return schedulePatch(timed);
    }
    if (end.value || endDate.value) throw new Error("invalidInterval");
    if (date.value && !isDate(date.value)) throw new Error("invalidDate");
    const retained = deriveDuration && schedule.kind === "timed" ? schedule.duration : undefined;
    const patch = schedulePatch(date.value ? { kind: "day", date: date.value } : { kind: "backlog" }, retained);
    if (duration.value !== (initialDuration?.toString() ?? "")) patch.duration = duration.value ? minutes : undefined;
    return patch;
  };
}
