import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/index.js";

class MemoryKV {
  constructor() { this.map = new Map(); this.options = new Map(); }
  async get(key, options = {}) {
    const value = this.map.get(key);
    if (value === undefined) return null;
    return options.type === "json" ? JSON.parse(value) : value;
  }
  async put(key, value, options) { this.map.set(key, String(value)); this.options.set(key, options); }
  async delete(key) { this.map.delete(key); }
  async list({ prefix = "", limit = 1000, cursor } = {}) {
    const names = [...this.map.keys()].filter((key) => key.startsWith(prefix)).sort();
    const start = cursor ? Number(cursor) : 0;
    const keys = names.slice(start, start + limit).map((name) => ({ name }));
    const next = start + keys.length;
    return { keys, list_complete: next >= names.length, cursor: next >= names.length ? undefined : String(next) };
  }
}

const ADMIN = "v2-admin-secret";
const READ = "v2-read-secret";
const LEGACY = "v2-legacy-secret";
const LINK = "trojan://node-secret@192.0.2.8:443?sni=origin.example#Alpha";
const b64 = (text) => Buffer.from(text, "utf8").toString("base64");
function makeEnv(extra = {}) {
  return { SUBS: new MemoryKV(), ADMIN_TOKEN: ADMIN, READ_TOKEN: READ, TOKEN: LEGACY, ENABLE_V2: "1", SOURCE_ALLOWED_HOSTS: "feeds.example.net", ...extra };
}
function request(env, method, path, body, token = ADMIN) {
  const headers = new Headers();
  if (token) headers.set("authorization", "Bearer " + token);
  if (body !== undefined) headers.set("content-type", "application/json");
  return worker.fetch(new Request("https://worker.example" + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env);
}
async function json(response) { return response.json(); }
async function createSource(env, data) {
  const response = await request(env, "POST", "/api/v2/sources", data);
  assert.equal(response.status, 201);
  return (await json(response)).source;
}

test("v2 stays disabled by default and accepts only the dedicated admin secret", async () => {
  const env = makeEnv({ ENABLE_V2: undefined });
  delete env.ENABLE_V2;
  const disabled = await request(env, "GET", "/api/v2/status", undefined, ADMIN);
  assert.equal(disabled.status, 404);
  assert.deepEqual([...env.SUBS.map.keys()], []);
  env.ENABLE_V2 = "1";
  for (const token of [READ, LEGACY, "wrong"]) {
    const denied = await request(env, "GET", "/api/v2/status", undefined, token);
    assert.equal(denied.status, 401);
    assert.equal((await json(denied)).error, "unauthorized");
  }
  const ok = await request(env, "GET", "/api/v2/status");
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get("cache-control"), /no-store/);
  const body = await json(ok);
  assert.equal(body.storage.write_model, "last-write-wins");
  assert.equal(body.capabilities.share_tokens, false);
  assert.equal(body.capabilities.jobs, false);
  assert.equal(body.capabilities.scripts, false);
});

test("inline sources and saved pipelines compose a persisted artifact without exposing node secrets", async () => {
  const env = makeEnv();
  const source = await createSource(env, { name: "Primary", type: "inline", nodes: [LINK] });
  assert.equal(source.type, "inline");
  assert.equal(source.node_count, 1);
  assert.equal(JSON.stringify(source).includes("node-secret"), false);
  assert.equal(JSON.stringify(source).includes(LINK), false);
  const saved = await request(env, "POST", "/api/v2/pipelines", {
    name: "Named", source_ids: [source.id], operators: [{ type: "rename", prefix: "Reviewed-" }],
  });
  assert.equal(saved.status, 201);
  const pipeline = (await json(saved)).pipeline;
  const composed = await request(env, "POST", "/api/v2/compose", { pipeline_id: pipeline.id, format: "base64", persist: true });
  assert.equal(composed.status, 200);
  const result = await json(composed);
  assert.equal(result.persisted, true);
  assert.equal(Buffer.from(result.artifact.body, "base64").toString("utf8"), "trojan://node-secret@192.0.2.8:443?sni=origin.example#Reviewed-Alpha");
  assert.equal(result.artifact.node_count, 1);
  assert.equal(env.SUBS.map.has("sw2:artifact:" + result.artifact.id), true);
  const download = await request(env, "GET", "/api/v2/artifacts/" + result.artifact.id);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("x-artifact-hash"), result.artifact.hash);
  assert.equal(await download.text(), result.artifact.body);
  assert.equal([...env.SUBS.map.keys()].every((key) => key.startsWith("sw2:")), true);
});

test("machine sources read legacy state without deleting an empty manual record", async () => {
  const env = makeEnv();
  const originalManual = JSON.stringify({ machine: "v2", nodes: [], updated_at: "old" });
  await env.SUBS.put("manual:v2", originalManual);
  await env.SUBS.put("report:v2", JSON.stringify({ machine: "v2", content: b64(LINK), updated_at: "now" }));
  const source = await createSource(env, { name: "Legacy machine", type: "machine", machine: "v2" });
  const response = await request(env, "POST", "/api/v2/compose", { source_ids: [source.id], format: "base64" });
  assert.equal(response.status, 200);
  assert.equal(env.SUBS.map.get("manual:v2"), originalManual);
  const payload = await json(response);
  assert.equal(Buffer.from(payload.artifact.body, "base64").toString("utf8"), LINK);
  assert.equal(env.SUBS.map.has("sw2:snapshot:" + source.id), false);
});

test("remote source URL stays private; refresh uses the allowlist and expiring snapshots", async () => {
  const env = makeEnv();
  const secretUrl = "https://feeds.example.net/sub?token=source-secret";
  const source = await createSource(env, { name: "Remote", type: "remote", url: secretUrl });
  assert.equal(JSON.stringify(source).includes("source-secret"), false);
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async (_url, init) => {
      assert.equal(init.redirect, "manual");
      assert.equal(init.credentials, "omit");
      assert.deepEqual(init.headers, { Accept: "text/plain,application/octet-stream" });
      assert.equal("authorization" in init.headers, false);
      return new Response(LINK, { headers: { "content-type": "text/plain" } });
    };
    const refreshed = await request(env, "POST", "/api/v2/sources/" + source.id + "/refresh", {});
    assert.equal(refreshed.status, 200);
  } finally { globalThis.fetch = original; }
  const snapshotKey = "sw2:snapshot:" + source.id;
  assert.equal(env.SUBS.options.get(snapshotKey).expirationTtl, 604800);
  const stored = await env.SUBS.get(snapshotKey, { type: "json" });
  assert.equal(stored.node_count, 1);
  const deleted = await request(env, "DELETE", "/api/v2/sources/" + source.id);
  assert.equal(deleted.status, 200);
  assert.equal(env.SUBS.map.has(snapshotKey), false);
  assert.equal((await request(env, "GET", "/api/v2/sources/" + source.id)).status, 404);
});

test("inline and machine sources cannot create unused credential snapshots", async () => {
  const env = makeEnv();
  const source = await createSource(env, { name: "Inline", type: "inline", nodes: [LINK] });
  const response = await request(env, "POST", "/api/v2/sources/" + source.id + "/refresh", {});
  assert.equal(response.status, 422);
  assert.equal((await json(response)).error, "refresh_not_supported");
  assert.equal(env.SUBS.map.has("sw2:snapshot:" + source.id), false);
});

test("rejects control characters and malformed Unicode before source storage or output", async () => {
  const env = makeEnv();
  for (const link of ["vless://u@host.example:443?security=tls\nvless://v@other.example:443#N", "trojan://pw@host.example:443#A\tB"]) {
    const response = await request(env, "POST", "/api/v2/sources", { name: "Bad", type: "inline", nodes: [link] });
    assert.equal(response.status, 422);
    assert.equal((await json(response)).error, "invalid_node_link");
  }
  const loneSurrogate = String.fromCharCode(0xd800);
  const invalidName = await request(env, "POST", "/api/v2/sources", { name: "Bad", type: "inline", nodes: [{ link: LINK, name: loneSurrogate }] });
  assert.equal(invalidName.status, 422);
  assert.equal((await json(invalidName)).error, "invalid_node_name");
  const source = await createSource(env, { name: "Inline", type: "inline", nodes: [LINK] });
  const pipeline = await request(env, "POST", "/api/v2/pipelines", { name: "Control", source_ids: [source.id], operators: [{ type: "rename", prefix: "\n" }] });
  assert.equal(pipeline.status, 201);
  const composed = await request(env, "POST", "/api/v2/compose", { pipeline_id: (await json(pipeline)).pipeline.id });
  assert.equal(composed.status, 422);
  assert.equal((await json(composed)).error, "invalid_node_name");
});

test("lists source pages with cursors, updates full records and hides tombstones", async () => {
  const env = makeEnv();
  const first = await createSource(env, { name: "One", type: "inline", nodes: [LINK] });
  await createSource(env, { name: "Two", type: "inline", nodes: [LINK] });
  const page = await json(await request(env, "GET", "/api/v2/sources?limit=1"));
  assert.equal(page.items.length, 1);
  assert.ok(page.cursor);
  const second = await json(await request(env, "GET", "/api/v2/sources?limit=1&cursor=" + page.cursor));
  assert.equal(second.items.length, 1);
  assert.equal(second.cursor, null);
  assert.notEqual(page.items[0].id, second.items[0].id);
  const update = await request(env, "PUT", "/api/v2/sources/" + first.id, { name: "Changed", type: "inline", nodes: [LINK] });
  assert.equal(update.status, 200);
  assert.equal((await json(update)).source.created_at, first.created_at);
  const wrongType = await request(env, "PUT", "/api/v2/sources/" + first.id, { name: "Machine", type: "machine", machine: "old" });
  assert.equal(wrongType.status, 422);
  assert.equal((await json(wrongType)).error, "source_type_immutable");
  await request(env, "DELETE", "/api/v2/sources/" + first.id);
  const listed = await json(await request(env, "GET", "/api/v2/sources"));
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items.some((item) => item.id === first.id), false);
});

test("validates JSON, fields, methods, IDs, pagination and request byte limits", async () => {
  const env = makeEnv();
  const headers = { authorization: "Bearer " + ADMIN };
  const raw = async (body, contentType) => worker.fetch(new Request("https://worker.example/api/v2/sources", { method: "POST", headers: { ...headers, ...(contentType ? { "content-type": contentType } : {}) }, body }), env);
  assert.equal((await raw("{}", "text/plain")).status, 415);
  assert.equal((await raw("{", "application/json")).status, 400);
  const large = await raw("x".repeat(524289), "application/json");
  assert.equal(large.status, 413);
  assert.equal((await json(large)).error, "body_too_large");
  for (const body of [null, [], { name: "X", type: "inline", nodes: [LINK], script: "evil" }, { name: "X", type: "inline", nodes: [LINK, "unrecognized://bad"] }]) {
    assert.equal((await request(env, "POST", "/api/v2/sources", body)).status, 422);
  }
  assert.equal((await request(env, "GET", "/api/v2/sources/not-an-id")).status, 422);
  assert.equal((await request(env, "GET", "/api/v2/sources?limit=51")).status, 400);
  const method = await request(env, "PATCH", "/api/v2/sources");
  assert.equal(method.status, 405);
  assert.equal(method.headers.get("allow"), "GET, POST");
  assert.equal((await request(env, "GET", "/api/v2/unknown")).status, 404);
  assert.deepEqual([...env.SUBS.map.keys()], []);
});

test("v2 records use their dedicated binding and malformed bindings fail closed", async () => {
  const dedicated = new MemoryKV();
  const env = makeEnv({ SUB_STORE_DATA: dedicated });
  await createSource(env, { name: "Isolated", type: "inline", nodes: [LINK] });
  assert.equal(env.SUBS.map.size, 0);
  assert.equal(dedicated.map.size, 1);
  const status = await json(await request(env, "GET", "/api/v2/status"));
  assert.equal(status.storage.binding, "SUB_STORE_DATA");
  const bad = await request(makeEnv({ SUB_STORE_DATA: null }), "GET", "/api/v2/status");
  assert.equal(bad.status, 503);
  assert.equal((await json(bad)).error, "storage_not_configured");
  const noAdmin = await request(makeEnv({ ADMIN_TOKEN: undefined }), "GET", "/api/v2/status");
  assert.equal(noAdmin.status, 503);
  assert.equal((await json(noAdmin)).error, "admin_not_configured");
});

test("remote failures preserve the previous snapshot and URL edits require a fresh snapshot", async () => {
  const env = makeEnv();
  const source = await createSource(env, { name: "Remote", type: "remote", url: "https://feeds.example.net/one?token=hidden" });
  const path = "/api/v2/sources/" + source.id + "/refresh";
  let response = await request(env, "POST", "/api/v2/compose", { source_ids: [source.id] });
  assert.equal(response.status, 409);
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(b64(LINK), { headers: { "content-type": "text/plain" } });
    assert.equal((await request(env, "POST", path, {})).status, 200);
    const before = env.SUBS.map.get("sw2:snapshot:" + source.id);
    globalThis.fetch = async () => { throw new Error("private-source-token"); };
    response = await request(env, "POST", path, {});
    assert.equal(response.status, 502);
    assert.equal((await response.text()).includes("private-source-token"), false);
    assert.equal(env.SUBS.map.get("sw2:snapshot:" + source.id), before);
    response = await request(env, "POST", "/api/v2/compose", { source_ids: [source.id] });
    assert.equal(response.status, 200);
    const updated = await request(env, "PUT", "/api/v2/sources/" + source.id, { name: "Remote", type: "remote", url: "https://feeds.example.net/two?token=changed" });
    assert.equal(updated.status, 200);
    response = await request(env, "POST", "/api/v2/compose", { source_ids: [source.id] });
    assert.equal(response.status, 409);
    assert.equal((await json(response)).error, "source_refresh_required");
  } finally { globalThis.fetch = original; }
});

test("a source deleted while refreshing cannot publish a snapshot on a current replica", async () => {
  const env = makeEnv();
  const source = await createSource(env, { name: "Race", type: "remote", url: "https://feeds.example.net/" });
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => {
      assert.equal((await request(env, "DELETE", "/api/v2/sources/" + source.id)).status, 200);
      return new Response(LINK, { headers: { "content-type": "text/plain" } });
    };
    const response = await request(env, "POST", "/api/v2/sources/" + source.id + "/refresh", {});
    assert.equal(response.status, 404);
    assert.equal(env.SUBS.map.has("sw2:snapshot:" + source.id), false);
  } finally { globalThis.fetch = original; }
});

test("snapshot persistence failure keeps the last successful data and returns a fixed error", async () => {
  const env = makeEnv();
  const source = await createSource(env, { name: "Remote", type: "remote", url: "https://feeds.example.net/" });
  const path = "/api/v2/sources/" + source.id + "/refresh";
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(LINK, { headers: { "content-type": "text/plain" } });
    assert.equal((await request(env, "POST", path, {})).status, 200);
    const previous = env.SUBS.map.get("sw2:snapshot:" + source.id);
    const put = env.SUBS.put.bind(env.SUBS);
    env.SUBS.put = async (key, value, options) => {
      if (key.startsWith("sw2:snapshot:")) throw new Error("binding-secret-internal-detail");
      return put(key, value, options);
    };
    const response = await request(env, "POST", path, {});
    assert.equal(response.status, 500);
    assert.deepEqual(await json(response), { ok: false, error: "internal_error" });
    assert.equal(env.SUBS.map.get("sw2:snapshot:" + source.id), previous);
  } finally { globalThis.fetch = original; }
});

test("formats preserve explicit unsupported results and artifact retention semantics", async () => {
  const env = makeEnv();
  const unsupported = "vless://11111111-2222-3333-4444-555555555555@192.0.2.9:443?security=tls&type=xhttp#XHTTP";
  const source = await createSource(env, { name: "Partial", type: "inline", nodes: [LINK, unsupported] });
  for (const format of ["clash", "singbox"]) {
    const response = await request(env, "POST", "/api/v2/compose", { source_ids: [source.id], format, persist: true });
    assert.equal(response.status, 200);
    const { artifact } = await json(response);
    assert.equal(artifact.unsupported_nodes, 1);
    assert.equal(artifact.node_count, 2);
    assert.equal(env.SUBS.options.get("sw2:artifact:" + artifact.id).expirationTtl, 604800);
    assert.equal(artifact.body.includes("node-secret"), true);
  }
  const only = await createSource(env, { name: "Unsupported", type: "inline", nodes: [unsupported] });
  const failure = await request(env, "POST", "/api/v2/compose", { source_ids: [only.id], format: "clash", persist: true });
  assert.equal(failure.status, 501);
  assert.match(failure.headers.get("cache-control"), /no-store/);
  const made = await request(env, "POST", "/api/v2/compose", { source_ids: [source.id], format: "base64", persist: true });
  const { artifact } = await json(made);
  await request(env, "DELETE", "/api/v2/sources/" + source.id);
  assert.equal((await request(env, "GET", "/api/v2/artifacts/" + artifact.id)).status, 200);
  assert.equal((await request(env, "GET", "/api/v2/artifacts/" + artifact.id, undefined, READ)).status, 401);
});

test("VMess renaming changes ps while preserving transport fields in base64 and sing-box", async () => {
  const env = makeEnv();
  const config = { v: "2", ps: "Before", add: "192.0.2.77", port: "443", id: "11111111-2222-3333-4444-555555555555", aid: "0", scy: "auto", net: "ws", type: "none", host: "cdn.example", path: "/path", tls: "tls", sni: "tls.example" };
  const source = await createSource(env, { name: "VMess", type: "inline", nodes: ["vmess://" + b64(JSON.stringify(config))] });
  const response = await request(env, "POST", "/api/v2/compose", { source_ids: [source.id], operators: [{ type: "rename", prefix: "新-" }], format: "base64" });
  assert.equal(response.status, 200);
  const link = Buffer.from((await json(response)).artifact.body, "base64").toString("utf8");
  const decoded = JSON.parse(Buffer.from(link.slice(8), "base64").toString("utf8"));
  assert.deepEqual(decoded, { ...config, ps: "新-Before" });
  const sing = await request(env, "POST", "/api/v2/compose", { source_ids: [source.id], operators: [{ type: "rename", prefix: "新-" }], format: "singbox" });
  const rendered = JSON.parse((await json(sing)).artifact.body);
  assert.equal(rendered.outbounds.some((node) => node.tag === "新-Before" && node.transport?.path === "/path"), true);
});

test("invalid legacy machine links are rejected before operators without altering old records", async () => {
  const env = makeEnv();
  const legacy = JSON.stringify({ nodes: [{ id: "old", name: "Legacy", protocol: "trojan", link: LINK + "\n" + LINK, order: 0 }] });
  await env.SUBS.put("manual:old", legacy);
  const source = await createSource(env, { name: "Machine", type: "machine", machine: "old" });
  const response = await request(env, "POST", "/api/v2/compose", { source_ids: [source.id], operators: [{ type: "filter", field: "name", mode: "exclude", values: ["Legacy"] }] });
  assert.equal(response.status, 422);
  assert.equal((await json(response)).error, "invalid_node_link");
  assert.equal(env.SUBS.map.get("manual:old"), legacy);
});

