import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publicationServer } from "../server/server.mjs";

test("publishes durable snapshots, rejects unauthorized writes, and revokes old subscription URLs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "things4-publication-"));
  const key = "a".repeat(64);
  let server;
  const start = async () => {
    server = await publicationServer({ directory, key });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${server.address().port}`;
  };
  const close = () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  let base = await start();
  const content = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n";
  const write = (body = content, password = key) => fetch(`${base}/api/calendar`, {
    method: "PUT", headers: { Authorization: `Bearer ${password}` }, body,
  });
  try {
    assert.equal((await write(content, "wrong")).status, 401);
    assert.equal((await write("invalid")).status, 400);
    const first = await (await write()).json();
    assert.match(first.path, /^\/cal\/[a-f0-9]{64}\.ics$/);
    assert.equal(await (await fetch(base + first.path)).text(), content);
    assert.equal((await fetch(base + first.path, { method: "HEAD" })).status, 200);
    const changed = content.replace("VERSION:2.0", "VERSION:2.0\r\nX-WR-CALNAME:Updated");
    assert.equal((await (await write(changed)).json()).path, first.path);
    await close();
    base = await start();
    assert.equal(await (await fetch(base + first.path)).text(), changed);
    assert.equal((await fetch(`${base}/api/calendar`, { method: "DELETE" })).status, 401);
    assert.equal((await fetch(`${base}/api/calendar`, {
      method: "DELETE", headers: { Authorization: `Bearer ${key}` },
    })).status, 204);
    assert.equal((await fetch(base + first.path)).status, 404);
    const second = await (await write()).json();
    assert.notEqual(second.path, first.path);
    assert.equal((await fetch(base + first.path)).status, 404);
    assert.equal((await write("x".repeat(10 * 1024 * 1024 + 1))).status, 413);
    assert.equal(await (await fetch(base + second.path)).text(), content);
  } finally {
    await close();
    await rm(directory, { recursive: true, force: true });
  }
});
