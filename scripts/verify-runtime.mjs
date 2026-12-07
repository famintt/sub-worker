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
const request = (path, body, token = "runtime-test-admin", headers = {}) => mf.dispatchFetch("https://runtime.example" + path, {
  method: body === undefined ? "GET" : "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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
  const otter = "otter://" + Buffer.from(JSON.stringify({ server: "192.0.2.16:443", server_name: "runtime.example", token: "runtime-invite" })).toString("base64url") + "#Otter";
  const ordinary = "trojan://runtime-pass@192.0.2.17:443#Ordinary";
  for (const only of [false, true]) {
    const uploaded = await mf.dispatchFetch("https://runtime.example/api/v1/report/otter", { method: "POST", headers: { authorization: "Bearer runtime-test-admin" }, body: Buffer.from((only ? [otter] : [ordinary, otter]).join("\n")).toString("base64") });
    assert.equal(uploaded.status, 200);
    for (const path of ["/sub/otter/runtime-test-reader", "/sub/all/runtime-test-reader", "/sub/runtime-test-reader"]) {
      for (const [ua, opt, include] of [["OTTO/0.1.1 (clash-meta)", "", true], ["Risotto/1.0", "", false], ["OTTO-X/1.0", "&otter=off", false], ["curl/8.0", "&otter=embed", true]]) {
        for (const format of ["clash", "singbox", "base64", "links"]) {
          const response = await mf.dispatchFetch("https://runtime.example" + path + "?format=" + format + opt, { headers: { "user-agent": ua } });
          assert.equal(response.status, only && format === "singbox" ? 501 : 200);
          assert.equal(response.headers.get("vary"), "User-Agent");
          const body = await response.text();
          const text = format === "base64" ? Buffer.from(body, "base64").toString("utf8") : body;
          assert.equal(text.includes("otter://"), include && format !== "singbox", `${path} ${ua} ${format}${opt}`);
          if (only && !include && format !== "singbox") assert.ok(format === "clash" ? text.includes("proxies: []") : text === "");
        }
      }
      const automatic = await mf.dispatchFetch("https://runtime.example" + path, { headers: { "user-agent": "OTTO/0.1.1 (clash-meta)" } });
      assert.equal(automatic.headers.get("content-type"), "text/yaml; charset=utf-8");
      assert.ok((await automatic.text()).includes("x-otter: |"));
    }
  }
  const otterSource = await request("/api/v2/sources", { name: "Otter runtime", type: "machine", machine: "otter" });
  const otterSourceId = (await otterSource.json()).source.id;
  const otterComposed = await request("/api/v2/compose", { source_ids: [otterSourceId], format: "links" }, "runtime-test-admin", { "user-agent": "OTTO/0.1.1 (clash-meta)" });
  assert.equal(otterComposed.status, 200);
  assert.ok((await otterComposed.json()).artifact.body.includes("otter://"));
  const otterOff = await request("/api/v2/compose?otter=0", { source_ids: [otterSourceId], format: "clash" }, "runtime-test-admin", { "user-agent": "OTTO-X/1.0" });
  assert.equal(otterOff.status, 200);
  assert.equal((await otterOff.json()).artifact.body.includes("otter://"), false);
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
  console.log("workerd verification passed: Otter UA/override matrix across formats/endpoints, v2 policy, capabilities, underscore identity, IPv6 pin, explicit clear, health/auth, Unicode source, pipeline, TTL artifact and download");
} finally {
  await mf.dispose();
}
