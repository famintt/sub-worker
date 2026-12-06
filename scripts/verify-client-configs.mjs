import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import worker from "../src/index.js";

// Optional native syntax verification, never starts a proxy service or connects to test nodes.
// Set MIHOMO_BIN and SING_BOX_BIN to trusted, installed core binaries.
assert.ok(process.env.MIHOMO_BIN, "MIHOMO_BIN is required");
assert.ok(process.env.SING_BOX_BIN, "SING_BOX_BIN is required");
const fixtures = readFileSync(new URL("../test/fixtures/manager-links.ndjson", import.meta.url), "utf8").trim().split(/\r?\n/).map(JSON.parse);
class KV {
  constructor() { this.map = new Map(); }
  async get(key, options = {}) { const value = this.map.get(key); return value === undefined ? null : options.type === "json" ? JSON.parse(value) : value; }
  async put(key, value) { this.map.set(key, String(value)); }
}
const output = process.env.CLIENT_CHECK_OUTPUT ? resolve(process.env.CLIENT_CHECK_OUTPUT) : mkdtempSync(join(tmpdir(), "sub-worker-core-check-"));
mkdirSync(output, { recursive: true });
function run(binary, args) {
  const result = spawnSync(binary, args, { encoding: "utf8", windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error((result.error?.message || "Core configuration check failed") + "\n" + result.stdout + result.stderr);
  return (result.stdout + result.stderr).trim();
}
console.log(run(process.env.MIHOMO_BIN, ["-v"]).split(/\r?\n/)[0]);
console.log(run(process.env.SING_BOX_BIN, ["version"]).split(/\r?\n/)[0]);
const cases = ["Singbox-Manager", "Xray-Manager", "Mihomo-Manager"].map((repo) => ({ name: repo, links: fixtures.filter((fixture) => fixture.repo === repo).map((fixture) => fixture.link) }));
cases.push({ name: "IPv6-XUDP", links: ["vless://11111111-2222-3333-4444-555555555555@[2001:db8::5]:443?type=ws&security=tls&sni=tls.example&host=tls.example&path=%2Fws&packetEncoding=xudp#IPv6-XUDP"] });
cases.push({ name: "Otter-only", links: ["otter://" + Buffer.from(JSON.stringify({ server: "192.0.2.6:443", token: "test", certificate: "test", server_name: "otter.example", enable_quic: true })).toString("base64url") + "#Otter"] });
let checks = 0;
for (const item of cases) {
  const env = { SUBS: new KV(), ADMIN_TOKEN: "test-admin", READ_TOKEN: "test-read" };
  const reported = await worker.fetch(new Request("https://test.example/api/v1/report/hk_01", { method: "POST", headers: { authorization: "Bearer test-admin" }, body: Buffer.from(item.links.join("\n")).toString("base64") }), env);
  assert.equal(reported.status, 200);
  for (const format of ["clash", "singbox"]) {
    if (item.name === "Otter-only" && format === "singbox") continue;
    const response = await worker.fetch(new Request("https://test.example/sub/hk_01/test-read?format=" + format + "&snell=all&otter=1"), env);
    assert.equal(response.status, 200);
    const file = join(output, item.name + (format === "clash" ? ".yaml" : ".json"));
    writeFileSync(file, await response.text());
    const args = format === "clash" ? ["-t", "-d", output, "-f", file] : ["check", "-c", file];
    run(format === "clash" ? process.env.MIHOMO_BIN : process.env.SING_BOX_BIN, args);
    checks++;
    console.log("PASS native config: " + item.name + " / " + format);
  }
}
console.log("Native syntax verification passed: " + checks + " configurations. No live node handshakes were performed.");
