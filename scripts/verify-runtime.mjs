import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

// Resolve the exact Miniflare pinned by Wrangler without adding a second runtime.
const require = createRequire(import.meta.url);
const wranglerRequire = createRequire(require.resolve("wrangler"));
const { Miniflare, convertV4MiniflareOptions, Log, LogLevel } = wranglerRequire("miniflare");
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true, scriptPath: "worker.single.js", compatibilityDate: "2026-10-21",
  kvNamespaces: ["SUBS"], bindings: { ADMIN_TOKEN: "runtime-test-admin", READ_TOKEN: "runtime-test-reader", ENABLE_V2: "1" },
  log: new Log(LogLevel.ERROR),
}));
const request = (path, body, token = "runtime-test-admin") => mf.dispatchFetch("https://runtime.example" + path, {
  method: body === undefined ? "GET" : "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
try {
  const health = await request("/health");
  assert.equal(health.status, 200);
  assert.equal((await health.json()).version, JSON.parse(readFileSync("package.json", "utf8")).version);
  const caps = await mf.dispatchFetch("https://runtime.example/api/v1/capabilities");
  assert.equal(caps.status, 200);
  assert.equal((await caps.json()).report.clear_method, "DELETE");
  const pinnedLink = "vless://11111111-2222-3333-4444-555555555555@[2001:db8::5]:443?security=tls&type=ws&sni=tls.example&pcs=" + "ab".repeat(32) + "#RuntimePin";
  const report = await mf.dispatchFetch("https://runtime.example/api/v1/report/hk_01", { method: "POST", headers: { authorization: "Bearer runtime-test-admin" }, body: Buffer.from(pinnedLink).toString("base64") });
  assert.equal(report.status, 200);
  const clash = await mf.dispatchFetch("https://runtime.example/sub/hk_01/runtime-test-reader?format=clash");
  assert.equal(clash.status, 200);
  assert.ok((await clash.text()).includes('fingerprint: "' + "ab".repeat(32) + '"'));
  const pinnedSingbox = await mf.dispatchFetch("https://runtime.example/sub/hk_01/runtime-test-reader?format=singbox");
  assert.equal(pinnedSingbox.status, 501);
  const cleared = await mf.dispatchFetch("https://runtime.example/api/v1/report/hk_01", { method: "DELETE", headers: { authorization: "Bearer runtime-test-admin" } });
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).cleared, true);
  assert.equal(await (await mf.dispatchFetch("https://runtime.example/sub/hk_01/runtime-test-reader?format=links")).text(), "");
  assert.equal((await request("/api/v2/status", undefined, "runtime-test-reader")).status, 401);
  const created = await request("/api/v2/sources", { name: "Runtime", type: "inline", nodes: ["trojan://runtime-pass@192.0.2.15:443?sni=tls.example#%E8%8A%82%E7%82%B9"] });
  assert.equal(created.status, 201);
  const { source } = await created.json();
  const composed = await request("/api/v2/compose", { source_ids: [source.id], operators: [{ type: "rename", prefix: "workerd-" }], format: "base64", persist: true });
  assert.equal(composed.status, 200);
  const { artifact } = await composed.json();
  assert.equal(artifact.node_count, 1);
  assert.equal(artifact.expires_in, 604800);
  assert.match(Buffer.from(artifact.body, "base64").toString("utf8"), /#workerd-/);
  const download = await request("/api/v2/artifacts/" + artifact.id);
  assert.equal(await download.text(), artifact.body);
  console.log("workerd verification passed: capabilities, underscore identity, IPv6 pin, explicit clear, health/auth, Unicode source, pipeline, TTL artifact and download");
} finally {
  await mf.dispose();
}
