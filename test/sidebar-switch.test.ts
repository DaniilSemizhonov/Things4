import test from "node:test";
import assert from "node:assert/strict";
import { SidebarSwitch } from "../src/sidebar-switch.ts";

test("restores the original sidebar state after switching between calendars", async () => {
  let state = { left: "files", right: "outline", collapsed: true };
  let captures = 0;
  const switching = new SidebarSwitch({
    capture: () => { captures++; return { ...state }; },
    show: async () => { state = { left: "filters", right: "backlog", collapsed: false }; },
    restore: async saved => { state = saved; },
    error: () => assert.fail("unexpected sidebar error"),
  });
  await switching.select(true);
  await switching.select(true);
  assert.equal(captures, 1);
  await switching.select(false);
  assert.deepEqual(state, { left: "files", right: "outline", collapsed: true });
});

test("leaving during an asynchronous reveal restores panels and cancels the remaining reveal", async () => {
  let finish!: () => void;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const wait = new Promise<void>(resolve => { finish = resolve; });
  const events: string[] = [];
  const switching = new SidebarSwitch({
    capture: () => "original",
    show: async current => {
      events.push("left");
      started();
      await wait;
      if (current()) events.push("right");
    },
    restore: async saved => { events.push(saved); },
    error: () => assert.fail("unexpected sidebar error"),
  });
  const showing = switching.select(true);
  await ready;
  const leaving = switching.select(false);
  finish();
  await Promise.all([showing, leaving]);
  assert.deepEqual(events, ["left", "original"]);
});

test("unloading restores panels and ignores subsequent activation", async () => {
  const events: string[] = [];
  const switching = new SidebarSwitch({
    capture: () => "original",
    show: async () => { events.push("calendar"); },
    restore: async saved => { events.push(saved); },
    error: () => assert.fail("unexpected sidebar error"),
  });
  await switching.select(true);
  await switching.stop();
  await switching.select(true);
  assert.deepEqual(events, ["calendar", "original"]);
});
