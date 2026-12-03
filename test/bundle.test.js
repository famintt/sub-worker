import assert from "node:assert/strict";
import test from "node:test";
import source from "../src/index.js";
import bundled from "../worker.single.js";

class KV {
  constructor() { this.map = new Map(); }
  async get(key, options = {}) { const value = this.map.get(key); return value === undefined ? null : options.type === "json" ? JSON.parse(value) : value; }
  async put(key, value) { this.map.set(key, String(value)); }
  async delete(key) { this.map.delete(key); }
  async list({ prefix = "" } = {}) { return { keys: [...this.map.keys()].filter((name) => name.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; }
}
const link = "trojan://test-password@192.0.2.12:443?sni=example.com#Bundle";
const env = () => ({ SUBS: new KV(), ADMIN_TOKEN: "build-admin", READ_TOKEN: "build-reader", ENABLE_V2: "1" });
const call = (worker, bindings, path, body, token = "build-admin") => worker.fetch(new Request("https://bundle.example" + path, {
  method: body === undefined ? "GET" : "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
}), bindings);

test("Dashboard bundle exposes the same gated API version and authorization as modules", async () => {
  for (const worker of [source, bundled]) {
    const bindings = env();
    const status = await call(worker, bindings, "/api/v2/status");
    assert.equal(status.status, 200);
    const body = await status.json();
    assert.match(body.version, /^\d+\.\d+\.\d+$/, "版本号随发布递增，测试只校验格式");
    assert.equal(body.schema_version, 1);
    assert.equal((await call(worker, bindings, "/api/v2/status", undefined, "build-reader")).status, 401);
    bindings.ENABLE_V2 = "0";
    assert.equal((await call(worker, bindings, "/api/v2/status")).status, 404);
  }
});

test("Dashboard bundle embeds the complete source/pipeline implementation and matches output bytes", async () => {
  const results = [];
  for (const worker of [source, bundled]) {
    const bindings = env();
    const created = await call(worker, bindings, "/api/v2/sources", { name: "Fixture", type: "inline", nodes: [link] });
    assert.equal(created.status, 201);
    const { source: record } = await created.json();
    const response = await call(worker, bindings, "/api/v2/compose", { source_ids: [record.id], format: "clash", operators: [{ type: "rename", prefix: "Named-" }], persist: true });
    assert.equal(response.status, 200);
    const { artifact } = await response.json();
    assert.match(artifact.body, /Named-Bundle/);
    results.push({ body: artifact.body, hash: artifact.hash, node_count: artifact.node_count, unsupported_nodes: artifact.unsupported_nodes });
    const download = await call(worker, bindings, "/api/v2/artifacts/" + artifact.id);
    assert.equal(await download.text(), artifact.body);
  }
  assert.deepEqual(results[0], results[1]);
});

test("Dashboard bundle preserves the legacy machine named v2", async () => {
  for (const worker of [source, bundled]) {
    const bindings = env();
    const base64 = Buffer.from(link).toString("base64");
    await bindings.SUBS.put("report:v2", JSON.stringify({ machine: "v2", content: base64, updated_at: "frozen" }));
    const response = await call(worker, bindings, "/sub/v2/build-reader", undefined, "");
    assert.equal(response.status, 200);
    assert.equal(await response.text(), base64);
    assert.equal(response.headers.get("x-machine"), "v2");
  }
});
