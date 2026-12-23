import assert from "node:assert/strict";
import test from "node:test";
import ICAL from "ical.js";
import { newNote, readNote } from "../src/frontmatter.ts";
import { compareGroups, groupKey, PROJECT_PALETTE, readProjectColors, taskColor } from "../src/appearance.ts";
import { dateInZone, DEVICE_ZONE, offsetLabel, readTimeZone, wallTimeToMillis, zoneOptions } from "../src/clock.ts";
import { interval, intervalBetween, readTask, schedulePatch } from "../src/model.ts";
import { calendarLink, ExternalCalendars } from "../src/external-calendars.ts";
import { exportCalendar } from "../src/ics-export.ts";
import { IcsCalendar } from "../src/ics-import.ts";
import { calendarOptions, DEFAULT_TASK_FOLDER, readPreferences, readTaskFolder } from "../src/preferences.ts";
import { readReminders } from "../src/reminders.ts";
import { isSeriesDate, occurrencesInRange, readSeries } from "../src/series.ts";
import { Conflict, TaskCommands, TaskIndex } from "../src/store.ts";
import { timezoneComponent } from "../src/timezone-data.ts";

test("classifies notes by date and time, using only the Things4 task marker", () => {
  const read = fields => readTask({ type: "task", ...fields }, "Note");
  assert.equal(readTask({ tags: ["task"] }, "Other note"), undefined);
  assert.equal(read({ due: "2027-01-11" }).schedule.kind, "backlog");
  assert.equal(read({ scheduled: "2027-01-08" }).schedule.kind, "day");
  assert.equal(read({ scheduled: "2027-01-08", startTime: "14:00", endTime: "15:30" }).schedule.duration, 90);
  assert.deepEqual(read({ startTime: "14:00" }).warnings, ["invalidDate"]);
  assert.deepEqual(read({ scheduled: "2027-02-29", startTime: "14:00" }).warnings, ["invalidDate"]);
  assert.deepEqual(read({ scheduled: "2027-01-08", startTime: "14:00", endTime: "15:30", duration: 30 }).warnings, ["durationMismatch"]);
});

test("calculates wall-clock intervals across midnight and DST calendar dates", () => {
  const schedule = interval("2027-03-13", "23:30", 120);
  assert.deepEqual(schedule, {
    kind: "timed", date: "2027-03-13", start: "23:30", endDate: "2027-03-14", end: "01:30", duration: 120,
  });
  assert.equal(intervalBetween("2027-03-14", "01:30", "2027-03-14", "03:30").duration, 120);
  assert.equal(intervalBetween("2027-11-07", "01:30", "2027-11-07", "03:30").duration, 120);
  assert.throws(() => intervalBetween("2027-01-08", "14:00", "2027-01-08", "13:00"), /invalidInterval/);
});

test("round-trips surrounding frontmatter and keeps the Markdown body byte-for-byte", () => {
  const body = "\r\n# Original\r\n\r\n- [ ] Subtask\r\n";
  const note = readNote("\uFEFF---\r\ntype: task\r\ndue: 2027-01-11\r\nextras: {x: 2} # comment\r\n---\r\n" + body);
  const updated = note.update(schedulePatch(interval("2027-01-08", "14:00", 90)));
  const current = readNote(updated);
  assert.equal(current.body, body);
  assert.equal(current.fields.due, "2027-01-11");
  assert.deepEqual(current.fields.extras, { x: 2 });
  assert.match(updated, /# comment\r\n/);
  assert.equal(current.fields.duration, 90);
  assert.ok(updated.startsWith("\uFEFF---\r\n"));
  assert.equal(readNote("---\ntype: task\n---").update({}, "Body"), "---\ntype: task\n---\nBody");
  assert.equal(readNote("---\ntype: task\nbroken: [\n---\n"), undefined);
  const linked = readNote("---\ntype: task\nscheduled: &date 2027-01-08\ncustom: *date\n---\n");
  assert.throws(() => linked.update({ scheduled: "2027-01-09" }), /linkedField/);
});

function fixture() {
  const file = { path: "Task.md", basename: "Task", extension: "md" };
  let content = newNote({ type: "task", due: "2027-01-11", custom: { value: 1 } }, "\nMarkdown\n");
  let removed = false;
  const app = {
    vault: {
      getMarkdownFiles: () => removed ? [] : [file],
      getAbstractFileByPath: path => !removed && path === file.path ? file : null,
      cachedRead: async () => content,
      process: async (_file, edit) => content = edit(content),
    },
  };
  const index = new TaskIndex(app);
  const commands = new TaskCommands(app, index);
  return {
    index, commands, file,
    manual(patch) { content = readNote(content).update(patch); },
    note() { return readNote(content); },
    remove() { removed = true; index.remove(file); },
  };
}

test("rebuilds the index after a rename, preserving one original file", async () => {
  const { index, file, manual, remove } = fixture();
  await index.rebuild();
  manual({ scheduled: "2027-01-08" });
  file.path = "Folder/Renamed.md";
  file.basename = "Renamed";
  await index.rebuild();
  assert.equal(index.all().length, 1);
  assert.equal(index.all()[0].task.title, "Renamed");
  assert.equal(index.all()[0].task.schedule.kind, "day");
  assert.equal(index.all()[0].fields.id, undefined);
  remove();
  assert.deepEqual(index.all(), []);
});

test("moves, resizes and clears a schedule while preserving the deadline; undo restores changed fields only", async () => {
  const { index, commands, manual, note } = fixture();
  await index.rebuild();
  const edit = schedule => commands.edit(index.all()[0], schedulePatch(schedule));
  await edit({ kind: "day", date: "2027-01-08" });
  await edit(interval("2027-01-08", "14:00", 90));
  await edit(interval("2027-01-09", "15:00", 60));
  await edit({ kind: "day", date: "2027-01-09" });
  assert.equal(note().fields.startTime, undefined);
  assert.equal(note().fields.duration, 60);
  await edit({ kind: "backlog" });
  assert.equal(note().fields.scheduled, undefined);
  manual({ custom: { value: 2 } });
  await commands.undoAction()();
  assert.equal(note().fields.scheduled, "2027-01-09");
  assert.equal(note().fields.due, "2027-01-11");
  assert.deepEqual(note().fields.custom, { value: 2 });
  assert.equal(note().body, "\nMarkdown\n");
});

test("conflicting changes are reported without writing and can be retried against the displayed version", async () => {
  const { index, commands, manual, note } = fixture();
  await index.rebuild();
  const [entry] = index.all();
  manual({ scheduled: "2027-02-01" });
  const patch = schedulePatch(interval("2027-01-08", "14:00", 30));
  let conflict;
  await assert.rejects(commands.edit(entry, patch), error => {
    conflict = error;
    assert.ok(error instanceof Conflict);
    assert.deepEqual(error.conflicts.map(({ key, actual }) => [key, actual]), [["scheduled", "2027-02-01"]]);
    return true;
  });
  assert.equal(note().fields.scheduled, "2027-02-01");
  await commands.edit(entry, patch, undefined, conflict.current);
  const undo = commands.undoAction();
  manual({ scheduled: "2027-03-01" });
  await assert.rejects(undo(), Conflict);
  assert.equal(note().fields.scheduled, "2027-03-01");
});

test("edits and undoes subtasks on the parent note without changing the note body", async () => {
  const { index, commands, note, manual } = fixture();
  await index.rebuild();
  assert.deepEqual(index.all()[0].task.subtasks, []);
  const subtasks = [{ title: "Gather notes", done: false, extra: "kept" }];
  await commands.edit(index.all()[0], { subtasks });
  let [entry] = index.all();
  const [first] = entry.task.subtasks;
  await commands.edit(entry, { subtasks: [{ ...first, done: true }] });
  assert.deepEqual(note().fields.subtasks, [{ title: "Gather notes", done: true, extra: "kept" }]);
  assert.equal(note().body, "\nMarkdown\n");
  assert.equal(note().fields.status, undefined);
  await commands.undoAction()();
  assert.deepEqual(note().fields.subtasks, subtasks);

  [entry] = index.all();
  manual({ subtasks: [{ ...first, title: "Edited by hand" }] });
  await assert.rejects(commands.edit(entry, { subtasks: [{ ...first, done: true }] }), Conflict);
  assert.equal(note().fields.subtasks[0].title, "Edited by hand");
});

test("reports a malformed subtask list without dropping the task or rewriting the list", async () => {
  const { index, commands, note, manual } = fixture();
  manual({ subtasks: [{ title: "Existing", done: "no" }] });
  await index.rebuild();
  const [entry] = index.all();
  assert.deepEqual(entry.task.warnings, ["invalidSubtasks"]);
  assert.equal(entry.task.subtasks, undefined);
  await commands.edit(entry, { status: "done" });
  assert.deepEqual(note().fields.subtasks, [{ title: "Existing", done: "no" }]);
});

test("loads calendar preferences independently and preserves defaults for older settings", () => {
  assert.deepEqual(readPreferences(undefined), { firstDay: 1, gridMinutes: 30, snapMinutes: 15, timeZone: DEVICE_ZONE, taskFolder: DEFAULT_TASK_FOLDER });
  assert.deepEqual(readPreferences({ firstDay: 0, gridMinutes: 15, snapMinutes: 30, timeZone: "Asia/Tokyo" }), {
    firstDay: 0, gridMinutes: 15, snapMinutes: 15, timeZone: "Asia/Tokyo", taskFolder: DEFAULT_TASK_FOLDER,
  });
  assert.deepEqual(readPreferences({ firstDay: "0", gridMinutes: -1, snapMinutes: 5, timeZone: "Mars/Olympus" }), {
    firstDay: 1, gridMinutes: 30, snapMinutes: 5, timeZone: DEVICE_ZONE, taskFolder: DEFAULT_TASK_FOLDER,
  });
  assert.deepEqual(calendarOptions(readPreferences({ firstDay: 6, gridMinutes: 60, snapMinutes: 5 })), {
    firstDay: 6, slotDuration: { minutes: 60 }, snapDuration: { minutes: 5 },
  });
});

test("expands daily series across midnight, keeping wall-clock hours and an inclusive last date", () => {
  const schedule = interval("2027-03-12", "23:30", 120);
  const series = readSeries({
    recurrence: "daily",
    recurrenceUntil: "2027-03-14",
    recurrenceOverrides: { "2027-03-13": { skip: true } },
  }, schedule);
  const occurrences = occurrencesInRange(schedule, series, "2027-03-13", "2027-03-16");
  assert.deepEqual(occurrences.map(({ originalDate, schedule }) =>
    [originalDate, schedule.start, schedule.endDate, schedule.end]), [
    ["2027-03-12", "23:30", "2027-03-13", "01:30"],
    ["2027-03-14", "23:30", "2027-03-15", "01:30"],
  ]);
  assert.equal(isSeriesDate(series.rule, "2027-03-14"), true);
  assert.equal(isSeriesDate(series.rule, "2027-03-15"), false);
});

test("displays moved weekly occurrences in their effective range without duplicates", () => {
  const schedule = { kind: "day", date: "2027-01-01" };
  const series = readSeries({
    recurrence: "weekly",
    recurrenceOverrides: {
      "2027-01-08": { scheduled: "2027-01-09", done: true },
      "2027-01-15": { scheduled: "2027-01-10" },
      "2027-01-16": { scheduled: "2027-01-10" },
    },
  }, schedule);
  const inRange = (start, end) => occurrencesInRange(schedule, series, start, end);
  assert.deepEqual(inRange("2027-01-08", "2027-01-11").map(item => [item.originalDate, item.schedule.date, item.done]), [
    ["2027-01-08", "2027-01-09", true],
    ["2027-01-15", "2027-01-10", false],
  ]);
  assert.deepEqual(inRange("2027-01-15", "2027-01-16"), []);
});

test("isolates malformed exceptions and treats an invalid series rule as an ordinary task", () => {
  const schedule = { kind: "day", date: "2027-01-08" };
  const fields = {
    recurrence: "daily",
    recurrenceOverrides: {
      "2027-01-08": { scheduled: "", startTime: "14:00" },
      "2027-01-09": { scheduled: "2027-01-09", endTime: "14:00" },
      "2027-01-10": { done: true, extra: 123 },
    },
  };
  const series = readSeries(fields, schedule);
  assert.deepEqual(series.warnings, ["invalidExceptions"]);
  assert.deepEqual(occurrencesInRange(schedule, series, "2027-01-08", "2027-01-11").map(item => item.done), [false, false, true]);
  const invalid = readSeries({ recurrence: "weekly", recurrenceUntil: "2027-01-07" }, schedule);
  assert.deepEqual(invalid.warnings, ["invalidRecurrenceUntil"]);
  assert.equal(invalid.rule, undefined);
});

test("occurrence changes and undo merge other dates without changing the parent schedule or deadline", async () => {
  const { index, commands, note, manual } = fixture();
  manual({ scheduled: "2027-01-08", recurrence: "daily" });
  await index.rebuild();
  const [entry] = index.all();
  manual({ recurrenceOverrides: { "2027-01-09": { skip: true, extra: "kept" } } });
  await commands.editOccurrences(entry, { "2027-01-08": { scheduled: "2027-01-10", done: true } });
  assert.equal(note().fields.scheduled, "2027-01-08");
  assert.equal(note().fields.due, "2027-01-11");
  assert.equal(note().fields.status, undefined);
  assert.deepEqual(note().fields.recurrenceOverrides, {
    "2027-01-09": { skip: true, extra: "kept" },
    "2027-01-08": { scheduled: "2027-01-10", done: true },
  });
  manual({ recurrenceOverrides: { ...note().fields.recurrenceOverrides, "2027-01-11": { done: true } } });
  await commands.undoAction()();
  assert.deepEqual(note().fields.recurrenceOverrides, {
    "2027-01-09": { skip: true, extra: "kept" },
    "2027-01-11": { done: true },
  });
  await commands.editOccurrences(index.all()[0], { "2027-01-09": undefined });
  assert.deepEqual(note().fields.recurrenceOverrides, { "2027-01-11": { done: true } });
});

test("reports a conflict on the same occurrence and rejects edits to a date no longer in the series", async () => {
  const { index, commands, note, manual } = fixture();
  manual({ scheduled: "2027-01-08", recurrence: "daily" });
  await index.rebuild();
  const [entry] = index.all();
  const updates = { "2027-01-09": { done: true } };
  manual({ recurrenceOverrides: { "2027-01-09": { scheduled: "2027-01-10" } } });
  let conflict;
  await assert.rejects(commands.editOccurrences(entry, updates), error => {
    assert.ok(error instanceof Conflict);
    conflict = error;
    assert.equal(error.conflicts[0].key, "recurrenceOverrides.2027-01-09");
    return true;
  });
  await commands.editOccurrences(entry, updates, conflict.current);
  assert.deepEqual(note().fields.recurrenceOverrides, { "2027-01-09": { scheduled: "2027-01-10", done: true } });
  manual({ recurrence: "weekly" });
  await assert.rejects(commands.editOccurrences(index.all()[0], updates), /inactiveOccurrence/);
});

const icsOptions = { timeZone: "UTC", timezoneComponent, deadlineLabel: "Deadline", now: Date.parse("2027-01-01T00:00:00Z") };

test("exports a start alarm and an independent transparent deadline alarm", async () => {
  const { index, manual } = fixture();
  manual({
    scheduled: "2027-01-08", startTime: "00:15", duration: 30,
    reminders: { scheduled: 30, due: 0 },
  });
  await index.rebuild();
  const ics = await exportCalendar(index.all(), icsOptions);
  const events = new ICAL.Component(ICAL.parse(ics)).getAllSubcomponents("vevent");
  assert.deepEqual(events.map(event => event.getFirstPropertyValue("dtstart").toString()), ["2027-01-08T00:15:00Z", "2027-01-11T09:00:00Z"]);
  assert.deepEqual(events.map(event => event.getFirstSubcomponent("valarm").getFirstPropertyValue("trigger").toSeconds()), [-1800, 0]);
  assert.equal(events[1].getFirstPropertyValue("transp"), "TRANSPARENT");
});

test("exports recurrence exceptions and different alarms for date-only and timed occurrences", async () => {
  const { index, manual } = fixture();
  manual({
    scheduled: "2027-01-08", recurrence: "daily", recurrenceUntil: "2027-01-11", reminders: { scheduled: 20 },
    recurrenceOverrides: {
      "2027-01-08": { scheduled: "2027-01-12", startTime: "16:00" },
      "2027-01-09": { skip: true },
      "2027-01-10": { done: true },
    },
  });
  await index.rebuild();
  const ics = await exportCalendar(index.all(), icsOptions);
  const events = new ICAL.Component(ICAL.parse(ics)).getAllSubcomponents("vevent");
  assert.equal(events[0].getAllProperties("exdate").length, 2);
  assert.equal(events[1].getFirstPropertyValue("recurrence-id").toString(), "2027-01-08");
  assert.deepEqual(events.map(event => event.getFirstSubcomponent("valarm").getFirstPropertyValue("trigger").toSeconds()), [31_200, -1200]);
  const imported = new IcsCalendar(ics, timezoneComponent);
  assert.deepEqual(imported.inRange(new Date("2027-01-08Z"), new Date("2027-01-13Z"), "UTC").map(event => event.start).sort(),
    ["2027-01-11", "2027-01-12T16:00:00.000Z"]);
  manual({ status: "done" });
  await index.rebuild();
  assert.doesNotMatch(await exportCalendar(index.all(), icsOptions), /BEGIN:VEVENT/);
});

test("exports stable UIDs for renamed notes and safely folds non-ASCII text", async () => {
  const { index, file, manual } = fixture();
  const title = "Текст, с точкой; и переносом\n".repeat(4).trimEnd();
  manual({ id: "persistent-id", title, scheduled: "2027-03-14", startTime: "03:30", reminders: { scheduled: 60 } });
  await index.rebuild();
  const old = await exportCalendar(index.all(), icsOptions);
  assert.ok(old.split("\r\n").every(line => Buffer.byteLength(line) <= 75));
  assert.equal(new ICAL.Component(ICAL.parse(old)).getFirstSubcomponent("vevent").getFirstPropertyValue("summary"), title);
  file.path = "Renamed.md";
  await index.rebuild();
  assert.equal(await exportCalendar(index.all(), icsOptions), old);
});

test("accepts valid offsets independently and leaves malformed reminder data untouched on other edits", async () => {
  assert.deepEqual(readReminders({ scheduled: 0, due: 10080 }), { offsets: { scheduled: 0, due: 10080 }, invalid: false });
  assert.deepEqual(readReminders({ scheduled: "15", due: 15 }), { offsets: { due: 15 }, invalid: true });
  const { index, commands, note, manual } = fixture();
  manual({ reminders: { scheduled: -1, due: 10081, extra: "kept" } });
  await index.rebuild();
  const [entry] = index.all();
  assert.equal(entry.reminders.invalid, true);
  await commands.edit(entry, { status: "in-progress" });
  assert.deepEqual(note().fields.reminders, { scheduled: -1, due: 10081, extra: "kept" });
});

test("keeps project colors deterministic, validates saved palette choices and restores automatic color", () => {
  const automatic = readProjectColors(undefined);
  const chosen = readProjectColors({ Studio: "rose", Research: "not-a-color" });
  assert.equal(taskColor(chosen, "Studio"), PROJECT_PALETTE.rose);
  assert.equal(taskColor(chosen, "Research"), taskColor(automatic, "Research"));
  assert.equal(taskColor(chosen), taskColor(automatic));
  chosen.delete("Studio");
  assert.equal(taskColor(chosen, "Studio"), taskColor(automatic, "Studio"));
});

test("gives a backlog task one group per view and sorts priorities by importance", () => {
  const task = readTask({ type: "task", project: ["Studio", "Personal"], tags: ["#work", "study"], priority: "low" }, "Task");
  assert.equal(groupKey(task, "project"), "Studio");
  assert.equal(groupKey(task, "tag"), "work");
  assert.equal(groupKey(task, "priority"), "low");
  assert.deepEqual(["low", "", "urgent", "high"].sort((a, b) => compareGroups("priority", a, b)), ["urgent", "high", "low", ""]);
});

test("resolves Today and the visible offset in the selected zone independently of the device", () => {
  const now = Date.parse("2027-01-08T23:30:00Z");
  assert.equal(dateInZone(now, "Asia/Tokyo"), "2027-01-09");
  assert.equal(dateInZone(now, "America/New_York"), "2027-01-08");
  assert.equal(offsetLabel(now, "Asia/Tokyo"), "UTC+09:00");
  assert.equal(offsetLabel(Date.parse("2027-07-14T12:00:00Z"), "America/New_York"), "UTC-04:00");
  assert.equal(readTimeZone(" UTC "), "UTC");
  assert.equal(readTimeZone("+09:00"), DEVICE_ZONE);
  assert.equal(readTimeZone("Planet/Unknown"), DEVICE_ZONE);
  assert.deepEqual(zoneOptions("UTC").slice(0, 2), [DEVICE_ZONE, "UTC"]);
});

test("interprets skipped and repeated local hours deterministically", () => {
  assert.equal(wallTimeToMillis("2027-03-14", "02:30", "America/New_York"), Date.parse("2027-03-14T07:30:00Z"));
  assert.equal(wallTimeToMillis("2027-11-07", "01:30", "America/New_York"), Date.parse("2027-11-07T05:30:00Z"));
});

test("round-trips an exported timed series across DST with an actual VTIMEZONE", async () => {
  const { index, manual, note } = fixture();
  manual({
    scheduled: "2027-03-13", startTime: "09:00", recurrence: "daily", recurrenceUntil: "2027-03-14",
    reminders: { scheduled: 30, due: 0 },
  });
  await index.rebuild();
  const ics = await exportCalendar(index.all(), { ...icsOptions, timeZone: "America/New_York" });
  assert.match(ics, /BEGIN:VTIMEZONE\r\nTZID:America\/New_York/);
  assert.deepEqual(new IcsCalendar(ics, timezoneComponent)
    .inRange(new Date("2027-03-13Z"), new Date("2027-03-15Z"), "UTC").map(event => event.start),
  ["2027-03-13T14:00:00.000Z", "2027-03-14T13:00:00.000Z"]);
  assert.equal(note().fields.startTime, "09:00");
});

test("re-imports and refreshes the same source without duplicates and keeps the cache on errors", async () => {
  const raw = (title, state = "") => [
    "BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:event-1", "DTSTART:20270108T140000Z", `SUMMARY:${title}`,
    ...(state ? [`STATUS:${state}`] : []), "END:VEVENT", "END:VCALENDAR", "",
  ].join("\r\n");
  let latest = raw("Start");
  let stored = [];
  let offline = false;
  const makeCatalog = () => new ExternalCalendars(content => new IcsCalendar(content, timezoneComponent),
    async snapshot => { stored = snapshot; }, async () => { if (offline) throw Error(); return latest; });
  const catalog = makeCatalog();
  const first = await catalog.importFile("Personal.ics", raw("File"));
  const same = await catalog.importFile("Personal.ics", raw("Edited file"));
  assert.equal(first.id, same.id);
  const feed = await catalog.subscribe("webcal://example.com/events", "Remote");
  assert.equal((await catalog.subscribe("https://example.com/events", "Remote")).id, feed.id);
  assert.equal(catalog.all().length, 2);
  latest = raw("Cancelled", "CANCELLED");
  await catalog.refresh(feed.id);
  offline = true;
  await assert.rejects(catalog.refresh(feed.id), /icsDownloadFailed/);
  const restored = makeCatalog();
  restored.load(stored);
  const range = source => source.parsed.inRange(new Date("2027-01-08Z"), new Date("2027-01-09Z"), "UTC");
  assert.deepEqual(restored.all().flatMap(range).map(event => event.title), ["Edited file"]);
  assert.equal(calendarLink("https://user:pass@example.com/private"), undefined);
});

test("creates tasks in the configured nested folder or root without moving existing notes", async () => {
  const folders = new Set();
  const files = new Map();
  let destination = "Work/Tasks";
  const vault = {
    getFolderByPath: path => folders.has(path) ? {} : null,
    getAbstractFileByPath: path => files.get(path) ?? null,
    createFolder: async path => folders.add(path),
    create: async (path, content) => {
      const file = { path, extension: "md", basename: path.split("/").pop(), content };
      files.set(path, file);
      return file;
    },
  };
  const app = { vault };
  const index = new TaskIndex(app);
  const commands = new TaskCommands(app, index, () => destination);
  const nested = await commands.create("First", {}, "");
  destination = "/";
  const root = await commands.create("Second", {}, "");
  assert.deepEqual([...folders], ["Work", "Work/Tasks"]);
  assert.match(nested.path, /^Work\/Tasks\/First-.*\.md$/);
  assert.match(root.path, /^Second-.*\.md$/);
  assert.ok(files.has(nested.path));
  assert.equal(readTaskFolder("Work/../Other"), undefined);
  assert.equal(readTaskFolder("Work/Tasks/"), "Work/Tasks");
  assert.equal(readTaskFolder("/"), "/");
});
