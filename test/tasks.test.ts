import assert from "node:assert/strict";
import test from "node:test";
import { newNote, readNote } from "../src/frontmatter.ts";
import { interval, intervalBetween, readTask, schedulePatch } from "../src/model.ts";
import { Conflict, TaskCommands, TaskIndex } from "../src/store.ts";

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
