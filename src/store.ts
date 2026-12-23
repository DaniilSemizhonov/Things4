import type { App, TFile } from "obsidian";
import { newNote, readNote, sameValue } from "./frontmatter.ts";
import { type Fields, type Patch, readTask, type Task } from "./model.ts";
import { DEFAULT_TASK_FOLDER } from "./preferences.ts";
import { readReminders } from "./reminders.ts";
import { asFields, isSeriesDate, readSeries, type Series } from "./series.ts";

export interface TaskEntry {
  file: TFile;
  fields: Fields;
  body: string;
  task: Task;
  series: Series;
  reminders: ReturnType<typeof readReminders>;
}

export class TaskIndex {
  private entries = new Map<TFile, TaskEntry>();
  private pending = new Map<TFile, symbol>();
  private listeners = new Set<() => void>();
  private stopped = false;
  private app: App;

  constructor(app: App) {
    this.app = app;
  }

  all(): TaskEntry[] {
    return [...this.entries.values()];
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify() {
    for (const listener of this.listeners) listener();
  }

  async rebuild() {
    const files = this.app.vault.getMarkdownFiles();
    const active = new Set(files);
    for (const file of this.entries.keys()) {
      if (!active.has(file)) this.entries.delete(file);
    }
    this.notify();
    for (let offset = 0; offset < files.length && !this.stopped; offset += 32) {
      await Promise.all(files.slice(offset, offset + 32).map(file => this.refresh(file)));
    }
  }

  async refresh(file: TFile) {
    if (this.stopped || file.extension !== "md") return;
    const token = Symbol();
    this.pending.set(file, token);
    try {
      const content = await this.app.vault.cachedRead(file);
      if (this.pending.get(file) !== token) return;
      this.update(file, content);
    } catch (error) {
      if (this.pending.get(file) === token && this.app.vault.getAbstractFileByPath(file.path) === file) {
        console.warn("Things4: could not read", file.path, error);
      }
    } finally {
      if (this.pending.get(file) === token) this.pending.delete(file);
    }
  }

  update(file: TFile, content: string) {
    this.pending.delete(file);
    if (this.stopped || this.app.vault.getAbstractFileByPath(file.path) !== file) return;
    const note = file.extension === "md" ? readNote(content) : undefined;
    const task = note && readTask(note.fields, file.basename);
    if (task && note) {
      const series = readSeries(note.fields, task.schedule);
      const reminders = readReminders(note.fields.reminders);
      this.entries.set(file, { file, fields: note.fields, body: note.body, task, series, reminders });
      this.notify();
    } else {
      this.remove(file);
    }
  }

  rename(file: TFile) {
    if (file.extension === "md") void this.refresh(file);
    else this.remove(file);
  }

  remove(file: TFile) {
    this.pending.delete(file);
    if (this.entries.delete(file)) this.notify();
  }

  stop() {
    this.stopped = true;
    this.pending.clear();
    this.entries.clear();
    this.listeners.clear();
  }
}

type Change = { fields: Fields; body?: string; exceptions?: Fields };
const RULE_FIELDS = ["recurrence", "recurrenceUntil", "scheduled", "startTime", "endTime", "endDate", "duration"];

export class Conflict extends Error {
  readonly current: Change;
  readonly conflicts: Array<{ key: string; expected: unknown; actual: unknown; proposed: unknown }>;

  constructor(current: Change, conflicts: Conflict["conflicts"]) {
    super("conflict");
    this.current = current;
    this.conflicts = conflicts;
  }
}

export class TaskCommands {
  private last?: { file: TFile; id: unknown; before: Change; after: Change };
  private queue: Promise<unknown> = Promise.resolve();
  private app: App;
  private index: TaskIndex;
  private getTaskFolder: () => string;

  constructor(app: App, index: TaskIndex, getTaskFolder = () => DEFAULT_TASK_FOLDER) {
    this.app = app;
    this.index = index;
    this.getTaskFolder = getTaskFolder;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => undefined);
    return result;
  }

  create(title: string, patch: Patch, body: string) {
    return this.enqueue(async () => {
      const folder = this.getTaskFolder();
      if (folder !== "/") await this.ensureFolders(folder);
      const id = crypto.randomUUID();
      const basename = title.replace(/[\\/:*?"<>|#[\]\u0000-\u001f]/g, " ").trim();
      const filename = `${Array.from(basename).slice(0, 60).join("") || "Task"}-${id.slice(0, 8)}.md`;
      const content = newNote({ type: "task", id, title, status: "todo", ...patch }, body);
      const path = folder === "/" ? filename : `${folder}/${filename}`;
      const file = await this.app.vault.create(path, content);
      this.index.update(file, content);
      return file;
    });
  }

  private async ensureFolders(folder: string) {
    let path = "";
    for (const segment of folder.split("/")) {
      path = path ? `${path}/${segment}` : segment;
      if (this.app.vault.getFolderByPath(path)) continue;
      if (this.app.vault.getAbstractFileByPath(path)) throw new Error("taskFolderConflict");
      try {
        await this.app.vault.createFolder(path);
      } catch (error) {
        if (!this.app.vault.getFolderByPath(path)) throw error;
      }
    }
  }

  edit(entry: TaskEntry, patch: Patch, body?: string, override?: Change) {
    return this.enqueue(async () => {
      const applied = await this.write(entry.file, entry.fields.id, override ?? entry, { fields: patch, body });
      if (applied) this.last = { file: entry.file, id: entry.fields.id, ...applied };
    });
  }

  syncEdit(entry: TaskEntry, patch: Patch, override?: Change) {
    return this.enqueue(async () => {
      await this.write(entry.file, entry.fields.id, override ?? entry, { fields: patch });
    });
  }

  editOccurrences(entry: TaskEntry, updates: Record<string, Patch | undefined>, override?: Change) {
    return this.enqueue(async () => {
      const expected = override ?? entry;
      const previous = asFields(expected.fields.recurrenceOverrides);
      const exceptions: Fields = Object.create(null);
      const needsActiveRule = Object.values(updates).some(value => value !== undefined);
      for (const [date, update] of Object.entries(updates)) {
        if (!update) {
          exceptions[date] = undefined;
          continue;
        }
        const existing = previous?.[date];
        const original = asFields(existing);
        if (existing !== undefined && !original) throw new Error("invalidExceptions");
        const occurrence = { ...original };
        for (const [key, value] of Object.entries(update)) {
          if (value === undefined) delete occurrence[key];
          else occurrence[key] = value;
        }
        exceptions[date] = Object.keys(occurrence).length ? occurrence : undefined;
      }
      const applied = await this.write(entry.file, entry.fields.id, expected, { fields: {}, exceptions },
        needsActiveRule ? Object.keys(updates) : undefined);
      if (applied) this.last = { file: entry.file, id: entry.fields.id, ...applied };
    });
  }

  undoAction() {
    let target: typeof this.last;
    return (override?: Change) => this.enqueue(async () => {
      if (!override) target = this.last;
      if (!target) throw new Error("nothingToUndo");
      if (target !== this.last) throw new Error("undoChanged");
      const { file, id, before, after } = target;
      await this.write(file, id, override ?? after, before);
      this.last = undefined;
    });
  }

  private async write(file: TFile, id: unknown, expected: Change, change: Change, activeDates?: string[]) {
    if (this.app.vault.getAbstractFileByPath(file.path) !== file || file.extension !== "md") throw new Error("missingTask");
    let applied: { before: Change; after: Change } | undefined;
    const content = await this.app.vault.process(file, data => {
      const note = readNote(data);
      if (!note || note.fields.type !== "task" || !sameValue(note.fields.id, id)) throw new Error("missingTask");
      const before: Change = { fields: Object.create(null) };
      const after: Change = { fields: Object.create(null) };
      const conflicts: Conflict["conflicts"] = [];
      if (activeDates) {
        const task = readTask(note.fields, file.basename)!;
        const { rule } = readSeries(note.fields, task.schedule);
        if (!activeDates.every(date => isSeriesDate(rule, date))) throw new Error("inactiveOccurrence");
        for (const key of RULE_FIELDS) {
          if (!sameValue(expected.fields[key], note.fields[key])) {
            conflicts.push({ key, actual: note.fields[key], expected: expected.fields[key], proposed: note.fields[key] });
          }
        }
      }
      for (const [key, proposed] of Object.entries(change.fields)) {
        const actual = note.fields[key];
        if (sameValue(actual, proposed)) continue;
        const original = expected.fields[key];
        if (!sameValue(actual, original)) conflicts.push({ key, actual, expected: original, proposed });
        before.fields[key] = actual;
        after.fields[key] = proposed;
      }
      if (change.body !== undefined && change.body !== note.body) {
        if (note.body !== expected.body) {
          conflicts.push({ key: "Markdown", actual: note.body, expected: expected.body, proposed: change.body });
        }
        before.body = note.body;
        after.body = change.body;
      }
      let replacements: Fields | undefined;
      if (change.exceptions) {
        const current = asFields(note.fields.recurrenceOverrides);
        if (note.fields.recurrenceOverrides != null && !current) throw new Error("invalidExceptions");
        const original = expected.exceptions ?? asFields(expected.fields.recurrenceOverrides);
        for (const [date, proposed] of Object.entries(change.exceptions)) {
          const actual = current?.[date];
          if (sameValue(actual, proposed)) continue;
          if (!sameValue(actual, original?.[date])) {
            conflicts.push({ key: `recurrenceOverrides.${date}`, actual, expected: original?.[date], proposed });
          }
          before.exceptions ??= Object.create(null) as Fields;
          after.exceptions ??= Object.create(null) as Fields;
          before.exceptions[date] = actual;
          after.exceptions[date] = proposed;
          replacements ??= { ...current };
          if (proposed === undefined) delete replacements[date];
          else replacements[date] = proposed;
        }
      }
      if (conflicts.length) throw new Conflict(note, conflicts);
      if (!Object.keys(after.fields).length && after.body === undefined && !replacements) return data;
      applied = { before, after };
      return note.update(replacements
        ? { ...after.fields, recurrenceOverrides: Object.keys(replacements).length ? replacements : undefined }
        : after.fields, after.body);
    });
    this.index.update(file, content);
    return applied;
  }
}
