import { type DavObject } from "./caldav.ts";
import { encodeDavEvent, eventFromSchedule, patchFromEvent, readDavEvent, syncId, type RemoteEvent, type SyncEvent } from "./caldav-events.ts";
import { isCompleted, schedulePatch, text, type Patch } from "./model.ts";
import { asFields } from "./series.ts";
import type { TaskEntry } from "./store.ts";

type Link = { uid: string; taskId: string; path: string; base: SyncEvent | null };
export type SyncConflict = { local: SyncEvent | null; remote: SyncEvent | null; name: string };
export type SyncSummary = { changed: number; skipped: number; conflicts: number };

type SyncOptions = {
  scope: string;
  zone: string;
  entries: TaskEntry[];
  previous: unknown;
  exists: (path: string) => boolean;
  client: {
    list: () => Promise<DavObject[]>;
    put: (uid: string, content: string, existing?: DavObject) => Promise<void>;
    remove: (object: DavObject) => Promise<void>;
  };
  edit: (entry: TaskEntry, patch: Patch) => Promise<void>;
  create: (title: string, patch: Patch) => Promise<{ path: string }>;
  save: (links: Link[]) => Promise<void>;
  resolve: (conflict: SyncConflict) => Promise<"local" | "remote" | undefined>;
};

function readLinks(value: unknown): Map<string, Link> {
  const links = new Map<string, Link>();
  for (const raw of Array.isArray(value) ? value : []) {
    const record = asFields(raw);
    if (!record) continue;
    const { uid, taskId, path } = record;
    const base = asFields(record.base);
    if (typeof uid !== "string" || !uid || typeof taskId !== "string" || !taskId || typeof path !== "string") continue;
    if (record.base === null) links.set(uid, { uid, taskId, path, base: null });
    else if (base && typeof base.title === "string" && typeof base.start === "string" && typeof base.end === "string") {
      links.set(uid, { uid, taskId, path, base: { title: base.title, start: base.start, end: base.end } });
    }
  }
  return links;
}

function equal(left: SyncEvent | null, right: SyncEvent | null) {
  return left === right || Boolean(left && right && left.title === right.title && left.start === right.start && left.end === right.end);
}

export function mergeEvent(base: SyncEvent | null, local: SyncEvent | null, remote: SyncEvent | null): SyncEvent | null | undefined {
  if (equal(local, remote)) return local;
  if (equal(base, local)) return remote;
  if (equal(base, remote)) return local;
  if (!base || !local || !remote) return;
  const localSchedule = local.start !== base.start || local.end !== base.end;
  const remoteSchedule = remote.start !== base.start || remote.end !== base.end;
  if (localSchedule && remoteSchedule && (local.start !== remote.start || local.end !== remote.end)) return;
  if (local.title !== remote.title && local.title !== base.title && remote.title !== base.title) return;
  return { ...(localSchedule ? local : remote), title: local.title === base.title ? remote.title : local.title };
}

export async function syncCalendar(options: SyncOptions): Promise<SyncSummary> {
  const { entries, scope, zone, client, save } = options;
  const links = readLinks(options.previous);
  const byTask = new Map([...links.values()].map(link => [link.taskId, link]));
  const local = new Map<string, TaskEntry>();
  const duplicates = new Set<string>();
  for (const entry of entries) {
    const id = text(entry.fields.id);
    if (!id) continue;
    if (local.has(id)) duplicates.add(id);
    local.set(id, entry);
  }
  const remote = new Map<string, RemoteEvent>();
  for (const item of await client.list()) {
    const event = readDavEvent(item, zone);
    if (remote.has(event.uid)) throw new Error("invalidDavResponse");
    remote.set(event.uid, event);
  }
  const importedIds = new Map<string, string>(await Promise.all([...remote.keys()].map(async uid =>
    [`caldav-${await syncId(`${scope}:${uid}`)}`, uid] as const)));
  const visited = new Set<string>();
  const summary: SyncSummary = { changed: 0, skipped: 0, conflicts: 0 };
  const remember = async (uid: string, taskId: string, path: string, base: SyncEvent | null) => {
    const previous = links.get(uid);
    if (previous?.taskId === taskId && previous.path === path && equal(previous.base, base)) return;
    links.set(uid, { uid, taskId, path, base });
    await save([...links.values()]);
  };
  for (const [taskId, entry] of local) {
    if (entry.fields.caldav !== scope) continue;
    const link = byTask.get(taskId);
    const uid = link?.uid ?? importedIds.get(taskId) ?? `${await syncId(`${scope}:${taskId}`)}@things4`;
    visited.add(uid);
    const server = remote.get(uid);
    if (duplicates.has(taskId) || entry.fields.recurrence != null || (server && !server.value && !server.deleted)) {
      summary.skipped++;
      continue;
    }
    let localValue: SyncEvent | null;
    try {
      const { task } = entry;
      if (task.warnings.some(warning => warning === "invalidDate" || warning === "invalidInterval")) throw new Error();
      localValue = task.schedule.kind !== "backlog" && !isCompleted(task) ? eventFromSchedule(task.title, task.schedule, zone) : null;
    } catch {
      summary.skipped++;
      continue;
    }
    const remoteValue = server?.value ?? null;
    // A server copy that reappears after a deletion may have been replayed by an offline client.
    const restored = link?.base === null && localValue === null && remoteValue !== null;
    let selected = restored ? undefined : mergeEvent(link?.base ?? null, localValue, remoteValue);
    if (selected === undefined) {
      const direction = await options.resolve({ name: entry.task.title, local: localValue, remote: remoteValue });
      if (!direction) { summary.conflicts++; continue; }
      selected = direction === "local" ? localValue : remoteValue;
    }
    const push = !equal(selected, remoteValue);
    const pull = !equal(selected, localValue);
    if (push) {
      if (selected) await client.put(uid, encodeDavEvent(uid, selected, server?.value ? server.object : undefined,
        server?.value ? undefined : entry.reminders.offsets.scheduled), server?.object);
      else if (server) await client.remove(server.object);
    }
    if (pull) await options.edit(entry, selected
      ? { ...patchFromEvent(selected, zone), ...(isCompleted(entry.task) ? { status: "todo" } : {}) }
      : schedulePatch({ kind: "backlog" }));
    if (push || pull) summary.changed++;
    if (link || selected || server) await remember(uid, taskId, entry.file.path, selected);
  }
  for (const [uid, server] of remote) {
    if (visited.has(uid) || server.deleted) continue;
    if (!server.value) { summary.skipped++; continue; }
    const link = links.get(uid);
    const taskId = link?.taskId ?? `caldav-${await syncId(`${scope}:${uid}`)}`;
    if (local.has(taskId) || (link && options.exists(link.path))) {
      // An explicitly unlinked or temporarily unreadable note is not recreated.
      summary.skipped++;
      continue;
    }
    if (link) {
      const choice = await options.resolve({ name: server.value.title, local: null, remote: server.value });
      if (!choice) { summary.conflicts++; continue; }
      if (choice === "local") {
        await client.remove(server.object);
        await remember(uid, taskId, link.path, null);
        summary.changed++;
        continue;
      }
    }
    const file = await options.create(server.value.title, { ...patchFromEvent(server.value, zone), id: taskId, caldav: scope });
    await remember(uid, taskId, file.path, server.value);
    summary.changed++;
  }
  return summary;
}
