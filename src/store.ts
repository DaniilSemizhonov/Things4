import type { App, TFile } from "obsidian";
import { newNote, readNote, sameValue } from "./frontmatter.ts";
import { type Fields, type Patch, readTask, type Task } from "./model.ts";

export interface TaskEntry {
  file: TFile;
  fields: Fields;
  body: string;
  task: Task;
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
      this.entries.set(file, { file, fields: note.fields, body: note.body, task });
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

type Change = { fields: Fields; body?: string };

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

  constructor(app: App, index: TaskIndex) {
    this.app = app;
    this.index = index;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => undefined);
    return result;
  }

  create(title: string, patch: Patch, body: string) {
    return this.enqueue(async () => {
      const folder = "Things4 Tasks";
      if (!this.app.vault.getAbstractFileByPath(folder)) {
        try {
          await this.app.vault.createFolder(folder);
        } catch (error) {
          if (!this.app.vault.getFolderByPath(folder)) throw error;
        }
      }
      const id = crypto.randomUUID();
      const basename = title.replace(/[\\/:*?"<>|#[\]\u0000-\u001f]/g, " ").trim();
      const filename = `${Array.from(basename).slice(0, 60).join("") || "Task"}-${id.slice(0, 8)}.md`;
      const content = newNote({ type: "task", id, title, status: "todo", ...patch }, body);
      const file = await this.app.vault.create(`${folder}/${filename}`, content);
      this.index.update(file, content);
      return file;
    });
  }

  edit(entry: TaskEntry, patch: Patch, body?: string, override?: Change) {
    return this.enqueue(async () => {
      const applied = await this.write(entry.file, entry.fields.id, override ?? entry, { fields: patch, body });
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

  private async write(file: TFile, id: unknown, expected: Change, change: Change) {
    if (this.app.vault.getAbstractFileByPath(file.path) !== file || file.extension !== "md") throw new Error("missingTask");
    let applied: { before: Change; after: Change } | undefined;
    const content = await this.app.vault.process(file, data => {
      const note = readNote(data);
      if (!note || note.fields.type !== "task" || !sameValue(note.fields.id, id)) throw new Error("missingTask");
      const before: Change = { fields: Object.create(null) };
      const after: Change = { fields: Object.create(null) };
      const conflicts: Conflict["conflicts"] = [];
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
      if (conflicts.length) throw new Conflict(note, conflicts);
      if (!Object.keys(after.fields).length && after.body === undefined) return data;
      applied = { before, after };
      return note.update(after.fields, after.body);
    });
    this.index.update(file, content);
    return applied;
  }
}
