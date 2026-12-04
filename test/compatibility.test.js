import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import worker from "../src/index.js";

// Public HTTP/KV contracts frozen from v2.0.6. Payload expectations are
// hand-authored examples, never read from worker internals or its source.
// The future API owns /api/v2/*; /sub/v2/:token still means machine "v2".
const ADMIN = "compat-admin";
const READ = "compat-reader";
const REPORT = "compat-global-report";
const LEGACY = "compat-legacy";
const MACHINE_A = "compat-report-v2";
const MACHINE_B = "compat-report-other";
const REPORTED_AT = "2026-01-02T03:04:05.000Z";
const MANUAL_AT = "2026-02-03T04:05:06.000Z";
const NOW = "2026-03-04T05:06:07.000Z";
const AUTO = "trojan://auto@192.0.2.1:443?sni=auto.example#Auto";
const LATEST = "trojan://latest@192.0.2.2:8443?sni=latest.example#Latest";
const MANUAL = "trojan://manual@192.0.2.3:443?sni=manual.example#Original";
const UNICODE = "trojan://pw@192.0.2.10:443?sni=tls.example#%E8%8A%82%E7%82%B9";
const XHTTP = "vless://11111111-2222-3333-4444-555555555555@192.0.2.20:443?security=tls&type=xhttp&sni=x.example#XHTTP";
const b64 = (text) => Buffer.from(text, "utf8").toString("base64");
const digest = (text) => createHash("sha256").update(text).digest("hex");

class MemoryKV {
  constructor() { this.records = new Map(); }
  async get(key, options = {}) {
    const value = this.records.get(key);
    if (value === undefined) return null;
    return options.type === "json" ? JSON.parse(value) : value;
  }
  async put(key, value) { this.records.set(key, String(value)); }
  async delete(key) { this.records.delete(key); }
  async list({ prefix = "" } = {}) {
    return { keys: [...this.records.keys()].filter((key) => key.startsWith(prefix)).sort().map((name) => ({ name })), list_complete: true };
  }
}

function makeEnv(flag) {
  const env = { SUBS: new MemoryKV(), ADMIN_TOKEN: ADMIN, READ_TOKEN: READ, REPORT_TOKEN: REPORT, TOKEN: LEGACY };
  if (flag !== undefined) env.ENABLE_V2 = flag;
  return env;
}

async function seedReport(env, machine, links = [AUTO], prefix = "report", extra = {}) {
  const content = b64(links.join("\n"));
  await env.SUBS.put(prefix + ":" + machine, JSON.stringify({ machine, content, hash: digest(content), bytes: content.length, updated_at: REPORTED_AT, ...extra }));
}

// This adapter consumes the real Response as bytes. No response headers, JSON
// fields, whitespace, or timestamps are normalized away in toggle comparisons.
function client(env, transcript) {
  return async (path, { method = "GET", token, body, headers = {} } = {}) => {
    const requestHeaders = new Headers(headers);
    if (token !== undefined) requestHeaders.set("authorization", "Bearer " + token);
    const response = await worker.fetch(new Request("https://compat.example" + path, { method, headers: requestHeaders, body }), env);
    const bytes = Buffer.from(await response.arrayBuffer());
    const result = { status: response.status, statusText: response.statusText, headers: Object.fromEntries(response.headers), bytes };
    transcript.push({ method, path, ...result });
    return { ...result, text: bytes.toString("utf8") };
  };
}

function compatibility(name, verify) {
  test("v1 compatibility: " + name, async (t) => {
    // Mutating endpoints expose timestamps. Freeze only the clock, not worker
    // logic, randomness, authorization, storage, or response generation.
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
    let baseline;
    for (const [label, flag] of [["unset", undefined], ["off", "0"], ["on", "1"]]) {
      await t.test("ENABLE_V2 " + label, async () => {
        const env = makeEnv(flag);
        const transcript = [];
        await verify(client(env, transcript), env);
        assert.ok(transcript.length > 0, "a contract must exercise HTTP");
        if (baseline) assert.deepEqual(transcript, baseline, "legacy status, complete headers and body bytes must survive ENABLE_V2=" + flag);
        else baseline = transcript;
      });
    }
  });
}

const CORS = {
  "access-control-allow-headers": "Authorization, Content-Type, If-Match",
  "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
  "access-control-allow-origin": "*",
  "x-content-type-options": "nosniff",
};
const JSON_HEADERS = { ...CORS, "content-type": "application/json; charset=utf-8" };
function expectJson(response, status, body, extraHeaders = {}) {
  assert.equal(response.status, status);
  assert.deepEqual(response.headers, { ...JSON_HEADERS, ...extraHeaders });
  assert.equal(response.text, JSON.stringify(body));
}
function expectError(response, status, error, extraHeaders = {}) {
  expectJson(response, status, { ok: false, error }, extraHeaders);
}
function expectSub(response, text, contentType = "text/plain; charset=utf-8", extraHeaders = {}) {
  assert.equal(response.status, 200);
  assert.equal(response.text, text);
  assert.deepEqual(response.headers, {
    ...CORS,
    "cache-control": "no-store, max-age=0",
    "content-type": contentType,
    "profile-update-interval": "6",
    ...extraHeaders,
  });
}
const singleHeaders = (machine, timestamp = REPORTED_AT) => ({ "x-machine": machine, "x-updated-at": timestamp });
const mergedHeaders = (machines, nodes, manual = 0, order = "") => ({ "x-machines": String(machines), "x-nodes": String(nodes), "x-manual-machines": String(manual), "x-machine-order": order });

// 跨机器同名节点（AUTO 被 old 与 legacy-empty 同时上报）在合并订阅里会加机器前缀，
// 否则 Clash 只能靠 "(2)" 后缀区分；这里复算期望值。
function withMachineTag(link, tag) {
  const hash = link.indexOf("#");
  return (hash >= 0 ? link.slice(0, hash) : link) + "#" + tag + "-" + link.slice(hash + 1);
}

const reportOptions = (token, link = AUTO) => ({ method: "POST", token, body: b64(link) });
const putOptions = (nodes) => ({ method: "PUT", token: ADMIN, body: JSON.stringify({ nodes }), headers: { "content-type": "application/json" } });

compatibility("distinct admin, reader, global-report and per-machine token scopes", async (request, env) => {
  await seedReport(env, "v2");
  await seedReport(env, "other");
  await env.SUBS.put("tokenhash:v2", digest(MACHINE_A));
  await env.SUBS.put("tokenhash:other", digest(MACHINE_B));
  const roles = [
    { token: ADMIN, admin: true, read: false, own: true, other: true },
    { token: READ, admin: false, read: true, own: false, other: false },
    { token: REPORT, admin: false, read: false, own: true, other: true },
    { token: MACHINE_A, admin: false, read: false, own: true, other: false },
    { token: MACHINE_B, admin: false, read: false, own: false, other: true },
    { token: LEGACY, admin: true, read: true, own: true, other: true },
    { token: "wrong", admin: false, read: false, own: false, other: false },
    { token: undefined, admin: false, read: false, own: false, other: false },
  ];
  for (const role of roles) {
    const management = await request("/api/v1/machines", { token: role.token });
    if (role.admin) {
      assert.equal(management.status, 200);
      assert.deepEqual(JSON.parse(management.text).machines.map((machine) => machine.machine), ["other", "v2"]);
    } else expectError(management, 401, "unauthorized");
    const subscription = await request("/sub/v2/" + (role.token || "missing"), { token: ADMIN });
    if (role.read) expectSub(subscription, b64(AUTO), undefined, singleHeaders("v2"));
    else expectError(subscription, 401, "unauthorized");
    for (const [machine, allowed] of [["v2", role.own], ["other", role.other]]) {
      const response = await request("/api/v1/report/" + machine, reportOptions(role.token));
      if (allowed) expectJson(response, 200, { ok: true, changed: false, machine, bytes: b64(AUTO).length, hash: digest(b64(AUTO)), manual: false, updated_at: REPORTED_AT });
      else expectError(response, 401, "unauthorized");
    }
  }
  // Credentials in a URL/query cannot authorize an admin endpoint, and the
  // Bearer reader credential cannot repair a wrong subscription URL token.
  expectError(await request("/api/v1/machines?token=" + ADMIN), 401, "unauthorized");
  expectError(await request("/sub/v2/wrong", { token: READ }), 401, "unauthorized");
  expectError(await request("/api/v1/report/v2?token=" + REPORT, { method: "POST", body: b64(AUTO) }), 401, "unauthorized");
  expectJson(await request("/api/v1/machines/v2/token", { method: "DELETE", token: ADMIN }), 200, { ok: true, machine: "v2", revoked: true });
  expectError(await request("/api/v1/report/v2", reportOptions(MACHINE_A)), 401, "unauthorized");
});

compatibility("legacy TOKEN can be disabled without revoking dedicated credentials", async (request, env) => {
  await seedReport(env, "v2");
  for (const allow of [undefined, "0"]) {
    if (allow !== undefined) env.ALLOW_LEGACY_TOKEN = allow;
    const legacyAdmin = await request("/api/v1/settings", { token: LEGACY });
    if (allow === "0") expectError(legacyAdmin, 401, "unauthorized");
    else assert.equal(legacyAdmin.status, 200);
    const legacyRead = await request("/sub/v2/" + LEGACY);
    if (allow === "0") expectError(legacyRead, 401, "unauthorized");
    else expectSub(legacyRead, b64(AUTO), undefined, singleHeaders("v2"));
    const legacyReport = await request("/api/v1/report/v2", reportOptions(LEGACY));
    assert.equal(legacyReport.status, allow === "0" ? 401 : 200);
    if (allow === "0") expectError(legacyReport, 401, "unauthorized");
  }
  assert.equal((await request("/api/v1/settings", { token: ADMIN })).status, 200);
  expectSub(await request("/sub/v2/" + READ), b64(AUTO), undefined, singleHeaders("v2"));
  assert.equal((await request("/api/v1/report/v2", reportOptions(REPORT))).status, 200);
  env.ADMIN_TOKEN = "";
  env.READ_TOKEN = "";
  expectError(await request("/api/v1/machines", { token: LEGACY }), 500, "ADMIN_TOKEN is not configured");
  expectError(await request("/sub/v2/" + LEGACY), 500, "READ_TOKEN is not configured");
});

compatibility("old subscription aliases retain machine=v2 and token=v2 meanings", async (request, env) => {
  await seedReport(env, "v2");
  await seedReport(env, "other", [LATEST]);
  await env.SUBS.put("meta:machine_order", JSON.stringify(["v2", "other"]));
  for (const path of ["/sub/v2/" + READ, "/sub/%76%32/" + READ]) {
    expectSub(await request(path), b64(AUTO), undefined, singleHeaders("v2"));
  }
  for (const path of ["/sub/all/" + READ, "/sub/" + READ]) {
    expectSub(await request(path), b64(AUTO + "\n" + LATEST), undefined, mergedHeaders(2, 2, 0, "v2,other"));
  }
  expectError(await request("/sub/v2"), 401, "unauthorized");
  env.READ_TOKEN = "v2";
  expectSub(await request("/sub/v2"), b64(AUTO + "\n" + LATEST), undefined, mergedHeaders(2, 2, 0, "v2,other"));
  expectSub(await request("/sub/v2/v2"), b64(AUTO), undefined, singleHeaders("v2"));
  // Do not freeze /api/v2/* as an unimplemented 404 namespace: it is reserved
  // for the opt-in API. These are exclusively existing v1/subscription paths.
  expectJson(await request("/api/v1/report/v2", reportOptions(ADMIN, LATEST)), 200, {
    ok: true, changed: true, machine: "v2", bytes: b64(LATEST).length, hash: digest(b64(LATEST)), nodes: 1, manual: false, updated_at: NOW,
  });
  expectSub(await request("/sub/v2/v2"), b64(LATEST), undefined, singleHeaders("v2", NOW));
});

compatibility("manual edits keep link bytes and order while newer reports stay recoverable", async (request, env) => {
  await seedReport(env, "v2");
  const put = await request("/api/v1/nodes/v2", putOptions([{ link: MANUAL, name: "手工 名称" }, { link: AUTO, name: "Second" }]));
  assert.equal(put.status, 200);
  const saved = JSON.parse(put.text);
  assert.equal(saved.manual, true);
  assert.deepEqual(saved.nodes.map(({ name, link, order }) => ({ name, link, order })), [
    { name: "手工 名称", link: MANUAL, order: 0 }, { name: "Second", link: AUTO, order: 1 },
  ]);
  expectJson(await request("/api/v1/report/v2", reportOptions(REPORT, LATEST)), 200, {
    ok: true, changed: true, machine: "v2", bytes: b64(LATEST).length, hash: digest(b64(LATEST)), nodes: 1, manual: true, updated_at: NOW,
  });
  expectSub(await request("/sub/v2/" + READ), b64(MANUAL + "\n" + AUTO), undefined, singleHeaders("v2", NOW));
  expectSub(await request("/sub/all/" + READ), b64(MANUAL + "\n" + AUTO), undefined, mergedHeaders(1, 2, 1));
  const configuration = JSON.parse((await request("/api/v1/nodes/v2", { token: ADMIN })).text);
  assert.equal(configuration.manual, true);
  assert.equal(configuration.has_report, true);
  assert.deepEqual(configuration.nodes.map((node) => node.name), ["手工 名称", "Second"]);
  const singbox = JSON.parse((await request("/sub/v2/" + READ + "?format=singbox")).text);
  assert.deepEqual(singbox.outbounds.map((outbound) => outbound.tag), ["手工 名称", "Second"]);
  const reset = await request("/api/v1/machines/v2/reset", { method: "POST", token: ADMIN });
  assert.equal(reset.status, 200);
  assert.equal(JSON.parse(reset.text).manual, false);
  assert.equal(await env.SUBS.get("manual:v2"), null);
  expectSub(await request("/sub/v2/" + READ), b64(LATEST), undefined, singleHeaders("v2", NOW));
});

compatibility("empty overrides clear or self-heal instead of hiding automatic nodes", async (request, env) => {
  await seedReport(env, "v2");
  assert.equal((await request("/api/v1/nodes/v2", putOptions([{ link: MANUAL }]))).status, 200);
  const cleared = await request("/api/v1/nodes/v2", putOptions([]));
  assert.equal(cleared.status, 200);
  const result = JSON.parse(cleared.text);
  assert.equal(result.manual, false);
  assert.equal(result.cleared, true);
  assert.equal(result.has_report, true);
  assert.equal(result.updated_at, REPORTED_AT);
  assert.deepEqual(result.nodes.map((node) => node.link), [AUTO]);
  assert.equal(await env.SUBS.get("manual:v2"), null);
  expectSub(await request("/sub/v2/" + READ), b64(AUTO), undefined, singleHeaders("v2"));
  await env.SUBS.put("manual:v2", JSON.stringify({ machine: "v2", nodes: [], updated_at: MANUAL_AT }));
  expectSub(await request("/sub/v2/" + READ), b64(AUTO), undefined, singleHeaders("v2"));
  assert.equal(await env.SUBS.get("manual:v2"), null);
  assert.equal((await request("/api/v1/nodes/empty", putOptions([]))).status, 200);
  expectError(await request("/sub/empty/" + READ), 404, "subscription not found");
  assert.equal(await env.SUBS.get("manual:empty"), null);
});

compatibility("legacy sub: snapshots and manual records remain readable with modern precedence", async (request, env) => {
  await seedReport(env, "old", [AUTO], "sub");
  await seedReport(env, "v2", [AUTO], "sub");
  await seedReport(env, "v2", [LATEST]);
  await seedReport(env, "legacy-manual", [AUTO], "sub", {
    manual: true, updated_at: MANUAL_AT,
    nodes: [{ id: "legacy-node", name: "旧手工", link: MANUAL, protocol: "trojan", order: 0 }],
  });
  await seedReport(env, "legacy-empty", [AUTO], "sub", { manual: true, nodes: [] });
  await env.SUBS.put("meta:machine_order", JSON.stringify(["old", "v2", "legacy-manual", "legacy-empty"]));
  const originalLegacy = await env.SUBS.get("sub:old");
  expectSub(await request("/sub/old/" + READ), b64(AUTO), undefined, singleHeaders("old"));
  expectSub(await request("/sub/v2/" + READ), b64(LATEST), undefined, singleHeaders("v2"));
  expectSub(await request("/sub/legacy-manual/" + READ), b64(MANUAL), undefined, singleHeaders("legacy-manual", MANUAL_AT));
  expectSub(await request("/sub/legacy-empty/" + READ), b64(AUTO), undefined, singleHeaders("legacy-empty"));
  expectSub(await request("/sub/all/" + READ), b64([withMachineTag(AUTO, "OLD"), LATEST, MANUAL, withMachineTag(AUTO, "LEGACY-EMPTY")].join("\n")), undefined, mergedHeaders(4, 4, 1, "old,v2,legacy-manual,legacy-empty"));
  const list = JSON.parse((await request("/api/v1/machines", { token: ADMIN })).text);
  assert.deepEqual(list.machines.map(({ machine, manual, nodes }) => ({ machine, manual, nodes })), [
    { machine: "old", manual: false, nodes: 1 }, { machine: "v2", manual: false, nodes: 1 },
    { machine: "legacy-manual", manual: true, nodes: 1 }, { machine: "legacy-empty", manual: false, nodes: 1 },
  ]);
  assert.equal(await env.SUBS.get("sub:old"), originalLegacy, "reading is not a destructive migration");
  assert.equal(await env.SUBS.get("report:old"), null);
  assert.equal((await request("/api/v1/nodes/old", putOptions([{ link: MANUAL, name: "Edited" }]))).status, 200);
  expectSub(await request("/sub/old/" + READ), b64(MANUAL), undefined, singleHeaders("old", NOW));
  assert.equal(await env.SUBS.get("sub:old"), originalLegacy);
});

const EXPECTED_SINGBOX = JSON.stringify({ outbounds: [{ type: "trojan", tag: "节点", server: "192.0.2.10", server_port: 443, password: "pw", tls: { enabled: true, server_name: "tls.example" } }] }, null, 2);
const EXPECTED_CLASH = [
  "mode: rule", "proxies:", '  - name: "节点"', "    type: trojan", '    server: "192.0.2.10"',
  "    port: 443", "    udp: true", '    password: "pw"', '    sni: "tls.example"',
  "proxy-groups:", "  - name: PROXY", "    type: select", "    proxies:", '      - "节点"',
  "  - name: 自动选择", "    type: url-test", "    url: https://www.gstatic.com/generate_204", "    interval: 300",
  "    tolerance: 50", "    proxies:", '      - "节点"', "rules:", "  - MATCH,PROXY", "",
].join("\n");

compatibility("format negotiation preserves exact UTF-8 payloads and subscription headers", async (request, env) => {
  await seedReport(env, "v2", [UNICODE]);
  const base = "/sub/v2/" + READ;
  for (const query of ["", "?format=base64", "?format=b64", "?format=uri", "?format=v2rayn", "?b64", "?base64", "?format=unknown"]) {
    expectSub(await request(base + query), b64(UNICODE), undefined, singleHeaders("v2"));
  }
  for (const query of ["?format=clash", "?format=mihomo", "?format=yaml", "?format=CLASH", "?clash"]) {
    expectSub(await request(base + query), EXPECTED_CLASH, "text/yaml; charset=utf-8", singleHeaders("v2"));
  }
  for (const query of ["?format=singbox", "?format=sing-box", "?format=json", "?singbox", "?sing-box"]) {
    expectSub(await request(base + query), EXPECTED_SINGBOX, "application/json; charset=utf-8", singleHeaders("v2"));
  }
  for (const ua of ["Clash/1.0", "mihomo", "Clash.Meta"]) {
    expectSub(await request(base, { headers: { "user-agent": ua } }), EXPECTED_CLASH, "text/yaml; charset=utf-8", singleHeaders("v2"));
  }
  for (const ua of ["sing-box/1.12", "singbox"]) {
    expectSub(await request(base, { headers: { "user-agent": ua } }), EXPECTED_SINGBOX, "application/json; charset=utf-8", singleHeaders("v2"));
  }
  expectSub(await request(base + "?format=base64&clash", { headers: { "user-agent": "sing-box" } }), b64(UNICODE), undefined, singleHeaders("v2"));
  expectSub(await request(base + "?singbox", { headers: { "user-agent": "mihomo" } }), EXPECTED_SINGBOX, "application/json; charset=utf-8", singleHeaders("v2"));
  expectSub(await request(base + "?format=unknown", { headers: { "user-agent": "mihomo" } }), EXPECTED_CLASH, "text/yaml; charset=utf-8", singleHeaders("v2"));
  expectSub(await request("/sub/all/" + READ + "?format=clash"), EXPECTED_CLASH, "text/yaml; charset=utf-8", mergedHeaders(1, 1));
});

compatibility("empty and unsupported formats retain their success/error boundary", async (request, env) => {
  expectSub(await request("/sub/all/" + READ), "", undefined, mergedHeaders(0, 0));
  expectSub(await request("/sub/" + READ + "?clash"), "mode: direct\nproxies: []\nrules:\n  - MATCH,DIRECT\n", "text/yaml; charset=utf-8", mergedHeaders(0, 0));
  expectSub(await request("/sub/all/" + READ + "?singbox"), JSON.stringify({ outbounds: [] }, null, 2), "application/json; charset=utf-8", mergedHeaders(0, 0));
  await seedReport(env, "v2", [XHTTP]);
  for (const format of ["clash", "singbox"]) {
    expectJson(await request("/sub/v2/" + READ + "?format=" + format), 501, { ok: false, error: "format cannot represent node", format, nodes: ["XHTTP"], hint: "使用 ?format=base64 保留原始链接" });
  }
  expectSub(await request("/sub/v2/" + READ), b64(XHTTP), undefined, singleHeaders("v2"));
  await seedReport(env, "v2", [XHTTP, UNICODE]);
  expectSub(await request("/sub/v2/" + READ + "?clash"), EXPECTED_CLASH, "text/yaml; charset=utf-8", { ...singleHeaders("v2"), "x-unsupported-nodes": "1" });
  expectSub(await request("/sub/v2/" + READ + "?singbox"), EXPECTED_SINGBOX, "application/json; charset=utf-8", { ...singleHeaders("v2"), "x-unsupported-nodes": "1" });
});

compatibility("unknown paths, method errors, CORS and legacy UI routes stay stable", async (request, env) => {
  for (const path of ["/does-not-exist", "/api/v10/machines", "/sub", "/sub/v2/" + READ + "/extra", "/sub/all/" + READ + "/extra", "/ui/" + ADMIN + "/extra"]) {
    expectError(await request(path, { token: ADMIN }), 404, "not found");
  }
  expectError(await request("/api/v1/does-not-exist", { token: ADMIN }), 404, "not found");
  expectError(await request("/api/v1/does-not-exist", { token: READ }), 401, "unauthorized");
  expectError(await request("/sub/missing/" + READ), 404, "subscription not found");
  expectError(await request("/sub/BAD_NAME/" + READ), 400, "invalid machine name");
  expectError(await request("/api/v1/report/v2"), 405, "method not allowed", { allow: "POST" });
  expectError(await request("/sub/v2/" + READ, { method: "POST", body: "ignored" }), 405, "method not allowed", { allow: "GET" });
  expectError(await request("/api/v1/nodes/v2", { method: "DELETE", token: ADMIN }), 405, "method not allowed", { allow: "GET, PUT" });
  for (const path of ["/sub/v2/" + READ, "/api/v1/machines", "/unknown"]) {
    const preflight = await request(path, { method: "OPTIONS" });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.bytes.length, 0);
    assert.deepEqual(preflight.headers, CORS);
  }
  const ui = await request("/ui");
  assert.equal(ui.status, 200);
  assert.match(ui.text, /sessionStorage/);
  assert.deepEqual(ui.headers, {
    ...CORS, "cache-control": "no-store", "content-type": "text/html; charset=utf-8",
    "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "referrer-policy": "no-referrer", "x-frame-options": "DENY",
  });
  assert.equal((await request("/ui/" + ADMIN)).text, ui.text);
  expectError(await request("/ui/" + READ), 401, "unauthorized");
  const health = await request("/health");
  assert.equal(health.status, 200);
  const healthBody = JSON.parse(health.text);
  assert.match(healthBody.version, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(healthBody.roles, { admin: true, read: true, per_machine_report: true, legacy_token: true });
  assert.equal(healthBody.time, NOW);
});
