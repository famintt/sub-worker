import assert from "node:assert/strict";
import test from "node:test";
import source from "../src/index.js";
import bundled from "../worker.single.js";
import { fetchRemoteSubscription } from "../src/source-fetch.js";

const ADMIN = "stream-admin";
const LINK = "trojan://pw@192.0.2.8:443?sni=tls.example#Node";
class KV {
  constructor() { this.map = new Map(); }
  async get(key, options = {}) { const value = this.map.get(key); return value === undefined ? null : options.type === "json" ? JSON.parse(value) : value; }
  async put(key, value) { this.map.set(key, String(value)); }
  async delete(key) { this.map.delete(key); }
  async list() { return { keys: [...this.map.keys()].map((name) => ({ name })), list_complete: true }; }
}

test("remote cleanup cancels rejected bodies without waiting for an upstream cancel hook", async (t) => {
  for (const [status, type, reader, expected] of [
    [302, "text/plain", () => { throw new Error("must not read"); }, "remote_fetch_failed"],
    [200, "text/html", () => { throw new Error("must not read"); }, "unsupported_source_format"],
    [200, "text/plain", () => ({ tooLarge: true }), "source_too_large"],
    [200, "text/plain", () => { throw new Error("private URL and token"); }, "remote_fetch_failed"],
  ]) {
    let cancelled = false;
    const stream = new ReadableStream({ cancel() { cancelled = true; return new Promise(() => {}); } });
    t.mock.method(globalThis, "fetch", async () => new Response(stream, { status, headers: { "content-type": type } }));
    await assert.rejects(fetchRemoteSubscription("https://feeds.example.net/", "feeds.example.net", { readLimitedText: reader }), { code: expected });
    assert.equal(cancelled, true, expected);
  }
});

test("remote cleanup cancels a response arriving after a fetch ignored the deadline", async (t) => {
  let deadline;
  let resolveFetch;
  let cancelled = false;
  t.mock.method(globalThis, "setTimeout", (callback) => { deadline = callback; return 1; });
  t.mock.method(globalThis, "clearTimeout", () => {});
  t.mock.method(globalThis, "fetch", () => new Promise((resolve) => { resolveFetch = resolve; }));
  const pending = fetchRemoteSubscription("https://feeds.example.net/", "feeds.example.net", { readLimitedText: () => { throw new Error("late body must not be read"); } });
  deadline();
  await assert.rejects(pending, { code: "source_timeout", status: 504 });
  resolveFetch(new Response(new ReadableStream({ cancel() { cancelled = true; } })));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(cancelled, true);
});

for (const [entry, worker] of [["source", source], ["single", bundled]]) {
  const makeEnv = () => ({ SUBS: new KV(), ADMIN_TOKEN: ADMIN, READ_TOKEN: "stream-reader", ENABLE_V2: "1", SOURCE_ALLOWED_HOSTS: "feeds.example.net" });
  const call = (env, path, body, extra = {}) => worker.fetch(new Request("https://stream.example" + path, {
    method: "POST", headers: { authorization: "Bearer " + ADMIN, "content-type": "application/json", ...extra.headers },
    body, ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
  }), env);

  test(entry + " streaming reader: UTF-8 codepoints split across chunks decode correctly and release the reader", async () => {
    const env = makeEnv();
    const bytes = new TextEncoder().encode(JSON.stringify({ name: "香港😀", type: "inline", nodes: [{ link: LINK, name: "节点😀" }] }));
    const stream = new ReadableStream({ start(controller) {
      for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
      controller.close();
    } });
    const request = new Request("https://stream.example/api/v2/sources", {
      method: "POST", headers: { authorization: "Bearer " + ADMIN, "content-type": "application/json" }, body: stream, duplex: "half",
    });
    const response = await worker.fetch(request, env);
    assert.equal(response.status, 201);
    assert.equal((await response.json()).source.name, "香港😀");
    assert.equal(request.body.locked, false);
  });

  test(entry + " streaming reader: byte-limit rejection cancels and unlocks even if cancel never resolves", async () => {
    const env = makeEnv();
    for (const declared of ["1", "524289"]) {
      let cancelled = false;
      const stream = new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(524289)); },
        cancel() { cancelled = true; return new Promise(() => {}); },
      });
      const request = new Request("https://stream.example/api/v2/sources", {
        method: "POST", headers: { authorization: "Bearer " + ADMIN, "content-type": "application/json", "content-length": declared }, body: stream, duplex: "half",
      });
      const response = await worker.fetch(request, env);
      assert.equal(response.status, 413);
      assert.equal(cancelled, true);
      assert.equal(request.body.locked, false);
      assert.equal(env.SUBS.map.size, 0);
    }
  });

  test(entry + " streaming reader: a remote deadline cancels the locked reader and preserves the old snapshot", async (t) => {
    const env = makeEnv();
    const created = await call(env, "/api/v2/sources", JSON.stringify({ name: "Remote", type: "remote", url: "https://feeds.example.net/list" }));
    const { source } = await created.json();
    const snapshotKey = "sw2:snapshot:" + source.id;
    const previous = '{"old_snapshot":"must remain intact"}';
    env.SUBS.map.set(snapshotKey, previous);
    let deadline;
    let signal;
    let cancelled = false;
    let readerStarted;
    const reading = new Promise((resolve) => { readerStarted = resolve; });
    const response = new Response(new ReadableStream({
      pull() { readerStarted(); },
      cancel() { cancelled = true; return new Promise(() => {}); },
    }, { highWaterMark: 0 }), { headers: { "content-type": "text/plain" } });
    t.mock.method(globalThis, "setTimeout", (callback, ms) => { assert.equal(ms, 5000); deadline = callback; return 1; });
    t.mock.method(globalThis, "clearTimeout", () => {});
    t.mock.method(globalThis, "fetch", async (_url, init) => { signal = init.signal; return response; });
    const refreshing = call(env, "/api/v2/sources/" + source.id + "/refresh", "{}");
    await reading;
    assert.equal(response.body.locked, true, "the deadline must interrupt a pending body read, not just fetch");
    deadline();
    const result = await refreshing;
    assert.equal(result.status, 504);
    assert.equal((await result.json()).error, "source_timeout");
    assert.equal(signal.aborted, true);
    assert.equal(cancelled, true);
    assert.equal(response.body.locked, false);
    assert.equal(env.SUBS.map.get(snapshotKey), previous);
  });
}
