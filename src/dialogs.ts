import { type App, Modal, Notice } from "obsidian";
import { stringify } from "yaml";
import { sameValue } from "./frontmatter.ts";
import { type Fields, interval, intervalBetween, isDate, isDuration, type Patch, type Schedule, schedulePatch, type Subtask, text } from "./model.ts";
import { isReminderOffset, MAX_LEAD_MINUTES, readReminders, REMINDER_ANCHORS } from "./reminders.ts";
import { asFields, frequencyOf, type Occurrence } from "./series.ts";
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
  const reminders = reminderInputs(modal, entry?.fields.reminders);
  const initialSubtasks = entry ? entry.task.subtasks : [];
  const readSubtasks = subtaskInputs(modal, initialSubtasks);
  const body = modal.form.createEl("label", { text: t("description") }).createEl("textarea");
  body.rows = 7;
  body.value = entry?.body ?? "";
  const initialBody = body.value;
  const schedule = entry ? undefined : scheduleInputs(modal, initial);
  const recurrence = entry ? undefined : recurrenceInputs(modal, {});
  const initialValues = [title, status, priority, project, tags, due].map(input => input.value);
  modal.save(async () => {
    if (!title.value.trim()) {
      title.focus();
      return false;
    }
    const fields = [title, status, priority, project, tags, due];
    const keys = ["title", "status", "priority", "project", "tags", "due"];
    const patch = schedule ? schedule() : {};
    recurrence?.(patch);
    reminders(patch);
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
    const subtasks = readSubtasks();
    if (!sameValue(subtasks, initialSubtasks)) patch.subtasks = subtasks?.length ? subtasks : undefined;
    return save(title.value.trim(), patch, !entry || body.value !== initialBody ? body.value : undefined);
  });
  modal.open();
  title.focus();
  return modal;
}

function splitList(value: string) {
  return value.split(",").map(item => item.trim()).filter(Boolean);
}

function reminderInputs(modal: TaskForm, original: unknown): (patch: Patch) => void {
  const group = modal.form.createEl("fieldset", { cls: "things4-reminders" });
  group.createEl("legend", { text: t("reminders") });
  const fields = asFields(original);
  if (original != null && !fields) {
    group.createEl("small", { text: t("invalidReminders") });
    return () => {};
  }
  group.createEl("small", { text: t("remindersHint") });
  const { offsets, invalid } = readReminders(original);
  if (invalid) group.createEl("p", { text: t("invalidReminders") });
  const read = REMINDER_ANCHORS.map(anchor => {
    const row = group.createDiv("things4-reminder-row");
    const label = row.createEl("label");
    const name = t(anchor === "scheduled" ? "remindScheduled" : "remindDue");
    const toggle = label.createEl("input", { type: "checkbox" });
    label.appendText(name);
    const offset = offsets[anchor];
    toggle.checked = offset !== undefined;
    const minutes = row.createEl("input", {
      type: "number", value: String(offset ?? 15),
      attr: { "aria-label": `${name}: ${t("minutesBefore")}` },
    });
    minutes.required = true;
    minutes.min = "0";
    minutes.max = String(MAX_LEAD_MINUTES);
    minutes.disabled = !toggle.checked;
    toggle.onchange = () => { minutes.disabled = !toggle.checked; };
    return () => {
      const value = toggle.checked ? minutes.valueAsNumber : undefined;
      if (value !== undefined && !isReminderOffset(value)) throw new Error("invalidReminders");
      return { anchor, value, changed: value !== offset };
    };
  });
  return patch => {
    const result = { ...fields };
    let changed = false;
    for (const input of read) {
      const { anchor, value, changed: modified } = input();
      if (!modified) continue;
      if (value === undefined) delete result[anchor];
      else result[anchor] = value;
      changed = true;
    }
    if (changed) patch.reminders = Object.keys(result).length ? result : undefined;
  };
}

function subtaskInputs(modal: TaskForm, subtasks: Subtask[] | undefined): () => Subtask[] | undefined {
  const group = modal.form.createEl("fieldset", { cls: "things4-subtasks" });
  group.createEl("legend", { text: t("subtasks") });
  if (!subtasks) {
    group.createEl("small", { text: t("invalidSubtasks") });
    return () => undefined;
  }
  const rows = new Map<HTMLElement, () => Subtask>();
  const list = group.createDiv("things4-subtask-list");
  const add = group.createEl("button", { text: t("addSubtask"), type: "button" });
  function addRow(subtask: Subtask) {
    const row = list.createDiv("things4-subtask-row");
    const done = row.createEl("input", { type: "checkbox", attr: { "aria-label": t("subtaskDone") } });
    done.checked = subtask.done;
    const title = row.createEl("input", { type: "text", value: subtask.title, attr: { "aria-label": t("subtaskTitle") } });
    title.required = true;
    title.pattern = ".*\\S.*";
    const initialTitle = title.value;
    row.createEl("button", { text: "×", type: "button", attr: { "aria-label": t("removeSubtask"), title: t("removeSubtask") } }).onclick = () => {
      rows.delete(row);
      row.remove();
      add.focus();
    };
    rows.set(row, () => ({
      ...subtask,
      title: title.value === initialTitle ? subtask.title : title.value.trim(),
      done: done.checked,
    }));
    return title;
  }
  for (const subtask of subtasks) addRow(subtask);
  add.onclick = () => addRow({ title: "", done: false }).focus();
  return () => [...rows.values()].map(read => read());
}

export function editSchedule(app: App, entry: TaskEntry, save: (patch: Patch) => Promise<boolean>) {
  const label = frequencyOf(entry.fields.recurrence) ? "seriesSchedule" : "schedule";
  const modal = new TaskForm(app, `${t(label)}: ${entry.task.title}`);
  const read = scheduleInputs(modal, entry.task.schedule, entry.task.duration, entry.fields.duration == null);
  const recurrence = recurrenceInputs(modal, entry.fields);
  modal.save(() => {
    const patch = read();
    recurrence(patch);
    return save(patch);
  });
  modal.open();
}

export function editOccurrenceSchedule(app: App, entry: TaskEntry, occurrence: Occurrence, save: (patch: Patch) => Promise<boolean>) {
  const modal = new TaskForm(app, `${t("occurrenceSchedule")}: ${entry.task.title}`);
  modal.form.createEl("p", { text: `${t("originalDate")}: ${occurrence.originalDate}` });
  const read = scheduleInputs(modal, occurrence.schedule, occurrence.duration, true);
  modal.save(() => {
    const patch = read();
    if (!patch.scheduled) throw new Error("invalidDate");
    return save(patch);
  });
  modal.open();
}

export function editExceptions(app: App, entry: TaskEntry, reset: (dates: string[]) => Promise<boolean>) {
  const modal = new TaskForm(app, `${t("exceptions")}: ${entry.task.title}`);
  modal.form.createEl("p", { text: t("exceptionsHint") });
  const fields = asFields(entry.fields.recurrenceOverrides) ?? {};
  const list = modal.form.createDiv("things4-exceptions");
  const rows = new Map<string, HTMLInputElement>();
  for (const date of Object.keys(fields).filter(isDate).sort()) {
    const exception = entry.series.exceptions.get(date);
    const info = [date, exception?.skip ? t("skip") : "", exception?.done ? t("complete") : ""];
    if (exception?.schedule) {
      const { schedule } = exception;
      info.push(schedule.kind === "timed" ? `→ ${schedule.date} ${schedule.start}` : `→ ${schedule.date}`);
    }
    const label = list.createEl("label");
    rows.set(date, label.createEl("input", { type: "checkbox" }));
    label.appendText(info.filter(Boolean).join(" · "));
  }
  modal.save(async () => {
    const dates = [...rows].filter(([, checkbox]) => checkbox.checked).map(([date]) => date);
    return !dates.length || reset(dates);
  });
  modal.open();
}

function recurrenceInputs(modal: TaskForm, fields: Fields): (patch: Patch) => void {
  const initial = frequencyOf(fields.recurrence) ?? "";
  const repeat = modal.form.createEl("label", { text: t("recurrence") })
    .createEl("select", { attr: { "aria-label": t("recurrence") } });
  repeat.createEl("option", { value: "", text: t("noRecurrence") });
  for (const frequency of ["daily", "weekly"] as const) {
    repeat.createEl("option", { value: frequency, text: t(frequency) });
  }
  repeat.value = initial;
  const until = modal.input("recurrenceUntil", text(fields.recurrenceUntil), "date");
  const initialUntil = until.value;
  const untilLabel = until.parentElement;
  const toggleUntil = () => { if (untilLabel) untilLabel.hidden = !repeat.value; };
  repeat.onchange = toggleUntil;
  toggleUntil();

  return patch => {
    const frequency = frequencyOf(repeat.value);
    if (frequency) {
      const scheduled = text(patch.scheduled);
      if (!scheduled) throw new Error("recurrenceNeedsDate");
      if (until.value && (!isDate(until.value) || until.value < scheduled)) throw new Error("invalidRecurrenceUntil");
    }
    if (repeat.value !== initial) patch.recurrence = frequency;
    if (repeat.value !== initial || until.value !== initialUntil) {
      patch.recurrenceUntil = (frequency && until.value) || undefined;
    }
  };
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
