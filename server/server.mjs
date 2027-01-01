import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const MAX_BYTES = 10 * 1024 * 1024;

export async function publicationServer({ directory, key }) {
  if (!key || key.length < 32) throw new Error("PUBLISH_KEY must contain at least 32 characters");
  await mkdir(directory, { recursive: true });
  const file = resolve(directory, "calendar.json");
  let state;
  try { state = JSON.parse(await readFile(file, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  let queue = Promise.resolve();
  const persist = async next => {
    await writeFile(`${file}.tmp`, JSON.stringify(next), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
    state = next;
  };
  const authorized = value => {
    const expected = Buffer.from(`Bearer ${key}`);
    const actual = Buffer.from(value ?? "");
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  };
  return createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const respond = (status, body = "") => {
      res.writeHead(status);
      res.end(body);
    };
    try {
      const path = new URL(req.url, "http://localhost").pathname;
      if ((req.method === "GET" || req.method === "HEAD") && state?.token && path === `/cal/${state.token}.ics`) {
        res.setHeader("Content-Type", "text/calendar; charset=utf-8");
        return respond(200, req.method === "HEAD" ? "" : state.content);
      }
      if (path !== "/api/calendar") return respond(404);
      if (!authorized(req.headers.authorization)) return respond(401);
      if (!["PUT", "DELETE"].includes(req.method)) return respond(405);
      let content = "";
      if (req.method === "PUT") {
        const chunks = [];
        let length = 0;
        for await (const chunk of req) {
          length += chunk.length;
          if (length > MAX_BYTES) return respond(413);
          chunks.push(chunk);
        }
        content = Buffer.concat(chunks).toString("utf8");
        if (!content.startsWith("BEGIN:VCALENDAR\r\n") || !content.endsWith("END:VCALENDAR\r\n")) return respond(400);
      }
      const operation = queue.then(async () => {
        if (req.method === "DELETE") {
          await persist(null);
          return respond(204);
        }
        const token = state?.token ?? randomBytes(32).toString("hex");
        await persist({ token, content });
        res.setHeader("Content-Type", "application/json");
        respond(200, JSON.stringify({ path: `/cal/${token}.ics` }));
      });
      queue = operation.catch(() => undefined);
      await operation;
    } catch {
      if (!res.headersSent) respond(500);
      else res.end();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const server = await publicationServer({
    directory: process.env.DATA_DIR ?? "./data",
    key: process.env.PUBLISH_KEY,
  });
  server.listen(Number(process.env.PORT ?? 8787), process.env.HOST ?? "127.0.0.1");
}
