import assert from "node:assert/strict";
import test from "node:test";
import { CalDav, collectionUrl } from "../src/caldav.ts";
import { encodeDavEvent, readDavEvent } from "../src/caldav-events.ts";
import { mergeEvent, syncCalendar } from "../src/calendar-sync.ts";
import { newNote, readNote } from "../src/frontmatter.ts";
import { TaskCommands, TaskIndex } from "../src/store.ts";

const oneDay = { title: "Focus", start: "2027-01-08", end: "2027-01-09" };
const shifted = { ...oneDay, start: "2027-01-10", end: "2027-01-11" };
const collection = "https://calendar.example.test/dav/my-tasks/";
const scope = "test-collection";

test("sends conditional CalDAV mutations to resources inside the selected collection", async () => {
  const calls = [];
  const transport = new CalDav(collection, "demo", "password", async (...args) => {
    calls.push(args);
    return { status: 204, text: "" };
  });
  const existing = { href: collection + "entry.ics", etag: '"one"', content: "" };
  await transport.put("uid@things4", "new");
  await transport.put("uid@things4", "updated", existing);
  await transport.remove(existing);
  assert.equal(calls[0][0], collection + "uid%40things4.ics");
  assert.equal(calls[0][2]["If-None-Match"], "*");
  assert.equal(calls[1][2]["If-Match"], '"one"');
  assert.equal(calls[2][1], "DELETE");
  assert.equal(calls[2][2]["If-Match"], '"one"');
  await assert.rejects(transport.remove({ ...existing, href: "https://other.example.test/entry.ics" }), /invalidDavResponse/);
  await assert.rejects(transport.remove({ ...existing, href: collection + "../entry.ics" }), /invalidDavResponse/);
  assert.equal(calls.length, 3);
  assert.equal(collectionUrl("http://calendar.example.test/dav/events/"), undefined);
  assert.equal(collectionUrl("https://user:password@calendar.example.test/dav/events/"), undefined);
});

test("merges independent changes and detects competing schedule edits", () => {
  assert.deepEqual(mergeEvent(oneDay, { ...oneDay, title: "Edited" }, shifted), { ...shifted, title: "Edited" });
  assert.equal(mergeEvent(oneDay, { ...oneDay, title: "Edited" }, null), undefined);
  assert.equal(mergeEvent(oneDay, shifted, { ...oneDay, start: "2027-01-13", end: "2027-01-14" }), undefined);
});

test("preserves remote notes and alarms while editing a standard event", () => {
  const object = {
    href: collection + "entry.ics", etag: '"1"',
    content: encodeDavEvent("test", oneDay, undefined, 15).replace("SUMMARY:Focus", "SUMMARY:Focus\r\nLOCATION:Room 7"),
  };
  const updated = encodeDavEvent("test", {
    title: "Timed", start: "2027-01-08T14:00:00.000Z", end: "2027-01-08T15:00:00.000Z",
  }, object);
  assert.match(updated, /LOCATION:Room 7/);
  assert.match(updated, /BEGIN:VALARM/);
  assert.match(updated, /DTSTART:20270108T140000Z/);
  assert.deepEqual(readDavEvent({ ...object, content: updated }, "America/New_York").value, {
    title: "Timed", start: "2027-01-08T14:00:00.000Z", end: "2027-01-08T15:00:00.000Z",
  });
});

function setup() {
  const files = new Map();
  const objects = new Map();
  let version = 0;
  let links = [];
  let receivedConflict;
  let decision;
  let failSave = false;
  const vault = {
    getMarkdownFiles: () => [...files.values()],
    getAbstractFileByPath: path => files.get(path),
    getFolderByPath: () => ({}),
    cachedRead: async file => file.content,
    create: async (path, content) => {
      const file = { path, content, extension: "md", basename: path.split("/").pop() };
      files.set(path, file);
      return file;
    },
    process: async (file, edit) => file.content = edit(file.content),
  };
  const index = new TaskIndex({ vault });
  const commands = new TaskCommands({ vault }, index);
  const changeRemote = (uid, value) => {
    objects.set(uid, { href: `${collection}${uid}.ics`, etag: `"${version++}"`, content: encodeDavEvent(uid, value) });
  };
  const sync = async () => {
    await index.rebuild();
    return syncCalendar({
      scope, zone: "UTC", previous: links, entries: index.all(), exists: path => files.has(path),
      client: {
        list: async () => [...objects.values()],
        put: async (uid, content, existing) => {
          if (existing) assert.equal(objects.get(uid).etag, existing.etag);
          else assert.equal(objects.has(uid), false);
          objects.set(uid, { href: existing?.href ?? `${collection}${uid}.ics`, etag: `"${version++}"`, content });
        },
        remove: async existing => {
          const found = [...objects].find(([, object]) => object.href === existing.href);
          assert.equal(found[1].etag, existing.etag);
          objects.delete(found[0]);
        },
      },
      edit: (entry, patch) => commands.syncEdit(entry, patch),
      create: (title, patch) => commands.create(title, patch, ""),
      resolve: async conflict => { receivedConflict = conflict; return decision; },
      save: async latest => {
        if (failSave) throw new Error("storageFailed");
        links = latest;
      },
    });
  };
  return {
    files, objects, vault, sync, changeRemote,
    decide: value => { decision = value; }, conflict: () => receivedConflict, failSave: value => { failSave = value; },
  };
}

test("syncs a selected note, merges edits, and retains the Markdown file on remote deletion", async () => {
  const { vault, files, objects, changeRemote, sync } = setup();
  const file = await vault.create("Keep.md", newNote({
    type: "task", id: "local", caldav: scope, title: "Focus", scheduled: "2027-01-08", due: "2027-01-12",
    reminders: { scheduled: 15 },
  }, "Keep this body\n"));
  await vault.create("Private.md", newNote({ type: "task", id: "private", scheduled: "2027-01-08" }, ""));
  assert.equal((await sync()).changed, 1);
  assert.equal(objects.size, 1);
  const [uid] = objects.keys();
  assert.match(objects.get(uid).content, /BEGIN:VALARM/);
  file.content = readNote(file.content).update({ title: "New title" });
  changeRemote(uid, shifted);
  assert.equal((await sync()).changed, 1);
  assert.equal(readNote(file.content).fields.scheduled, "2027-01-10");
  assert.equal(readDavEvent(objects.get(uid), "UTC").value.title, "New title");
  assert.equal((await sync()).changed, 0);
  objects.delete(uid);
  await sync();
  assert.equal(files.get(file.path), file);
  assert.equal(readNote(file.content).fields.scheduled, undefined);
  assert.equal(readNote(file.content).fields.due, "2027-01-12");
  assert.equal(readNote(file.content).body, "Keep this body\n");
  changeRemote(uid, shifted);
  assert.equal((await sync()).conflicts, 1);
  assert.equal(readNote(file.content).fields.scheduled, undefined);
});

test("does not overwrite competing versions, or delete an external event without confirmation for a missing note", async () => {
  const { files, objects, changeRemote, sync, decide, conflict } = setup();
  changeRemote("imported", oneDay);
  assert.equal((await sync()).changed, 1);
  assert.equal((await sync()).changed, 0);
  const [file] = files.values();
  file.content = readNote(file.content).update({ scheduled: "2027-01-09" });
  changeRemote("imported", shifted);
  assert.equal((await sync()).conflicts, 1);
  assert.deepEqual(conflict().remote, shifted);
  assert.equal(readNote(file.content).fields.scheduled, "2027-01-09");
  decide("remote");
  await sync();
  assert.equal(readNote(file.content).fields.scheduled, "2027-01-10");
  files.delete(file.path);
  decide(undefined);
  await sync();
  assert.equal(objects.size, 1);
  decide("local");
  await sync();
  assert.equal(objects.size, 0);
});

test("recovers after a baseline write fails without duplicating an imported note or exported event", async () => {
  const { vault, files, objects, changeRemote, sync, failSave } = setup();
  changeRemote("imported", oneDay);
  failSave(true);
  await assert.rejects(sync(), /storageFailed/);
  assert.equal(files.size, 1);
  failSave(false);
  await sync();
  assert.equal(files.size, 1);
  await vault.create("New.md", newNote({ type: "task", id: "exported", caldav: scope, scheduled: "2027-01-08" }, ""));
  failSave(true);
  await assert.rejects(sync(), /storageFailed/);
  failSave(false);
  await sync();
  assert.equal(objects.size, 2);
});
