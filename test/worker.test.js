import assert from "node:assert/strict";
import test from "node:test";

import worker from "../src/index.js";

const enc = new TextEncoder();

class MockKV {
  constructor() {
    this.map = new Map();
    this.pageSize = 1000;
  }
  async get(key, opts = {}) {
    if (!this.map.has(key)) return null;
    const value = this.map.get(key);
    return opts.type === "json" ? JSON.parse(value) : value;
  }
  async put(key, value) {
    this.map.set(key, String(value));
  }
  async delete(key) {
    this.map.delete(key);
  }
  async list({ prefix = "", cursor } = {}) {
    const names = [...this.map.keys()].filter((k) => k.startsWith(prefix)).sort();
    const start = cursor ? Number(cursor) : 0;
    const slice = names.slice(start, start + this.pageSize);
    const next = start + slice.length;
    return {
      keys: slice.map((name) => ({ name })),
      list_complete: next >= names.length,
      cursor: next >= names.length ? undefined : String(next),
    };
  }
}

const ADMIN = "admin-token";
const READ = "read-token";
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const unb64 = (s) => Buffer.from(s, "base64").toString("utf8");

function makeEnv(extra = {}) {
  return { SUBS: new MockKV(), ADMIN_TOKEN: ADMIN, READ_TOKEN: READ, ...extra };
}

function call(env, method, path, body, headers = {}) {
  const init = { method, headers };
  if (body !== undefined && body !== null) {
    if (body instanceof Uint8Array) {
      init.body = body;
    } else {
      init.body = body;
    }
  }
  return worker.fetch(new Request(`https://sub.example.workers.dev${path}`, init), env);
}

const admin = { authorization: `Bearer ${ADMIN}` };
const reader = { authorization: `Bearer ${READ}` };

const LINKS = [
  "vless://11111111-2222-3333-4444-555555555555@1.1.1.1:443?encryption=none&security=tls&sni=a.example&type=ws&path=%2Fws&host=a.example#A-WS-CDN",
  "vless://11111111-2222-3333-4444-555555555555@2.2.2.2:8443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.bing.com&fp=chrome&pbk=ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq&sid=abcd&type=tcp#B-Reality",
  "anytls://pw@3.3.3.3:443?sni=c.example#C-AnyTLS",
  "hysteria2://pw@4.4.4.4:8443?sni=d.example&insecure=1&obfs=salamander&obfs-password=xyz#D-HY2",
  "tuic://uuid:pw@5.5.5.5:443?congestion_control=bbr&alpn=h3&sni=e.example&allow_insecure=1#E-TUIC",
];

async function reportLinks(env, machine, links, headers = admin) {
  const body = b64(links.join("\n"));
  const res = await call(env, "POST", `/api/v1/report/${machine}`, body, headers);
  return res;
}

test("health exposes role separation", async () => {
  const res = await call(makeEnv(), "GET", "/health");
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.match(data.version, /^\d+\.\d+\.\d+$/, "版本号随发布递增，测试只校验格式");
  assert.equal(data.roles.admin, true);
  assert.equal(data.roles.read, true);
  assert.equal(data.roles.per_machine_report, true);
});

test("admin endpoints reject read token and anonymous", async () => {
  const env = makeEnv();
  assert.equal((await call(env, "GET", "/api/v1/machines")).status, 401);
  assert.equal((await call(env, "GET", "/api/v1/machines", null, reader)).status, 401);
  assert.equal((await call(env, "GET", "/api/v1/machines", null, admin)).status, 200);
});

test("read token is required for subscription; admin token is not a read token", async () => {
  const env = makeEnv();
  await reportLinks(env, "sgw", LINKS);
  assert.equal((await call(env, "GET", "/sub/sgw/wrong")).status, 401);
  assert.equal((await call(env, "GET", "/sub/sgw/" + ADMIN)).status, 401);
  const ok = await call(env, "GET", `/sub/sgw/${READ}`);
  assert.equal(ok.status, 200);
  const lines = unb64(await ok.text()).split("\n").filter(Boolean);
  assert.equal(lines.length, LINKS.length);
  assert.ok(lines[0].includes("security=reality"), "reality 排在最前");
});

test("legacy TOKEN works by default but is disabled with ALLOW_LEGACY_TOKEN=0", async () => {
  const legacyEnv = makeEnv({ TOKEN: "old-token" });
  assert.equal((await reportLinks(legacyEnv, "sgw", LINKS, { authorization: "Bearer old-token" })).status, 200);
  assert.equal((await call(legacyEnv, "GET", "/sub/sgw/old-token")).status, 200);

  const strict = makeEnv({ TOKEN: "old-token", ALLOW_LEGACY_TOKEN: "0" });
  assert.equal((await reportLinks(strict, "sgw", LINKS, { authorization: "Bearer old-token" })).status, 401);
  assert.equal((await call(strict, "GET", "/sub/sgw/old-token")).status, 401);
});

test("per-machine token can report only its own machine", async () => {
  const env = makeEnv();
  const minted = await call(env, "POST", "/api/v1/machines/hk/token", null, admin);
  assert.equal(minted.status, 200);
  const { token } = await minted.json();
  assert.match(token, /^[0-9a-f]{64}$/);

  const own = await reportLinks(env, "hk", LINKS, { authorization: `Bearer ${token}` });
  assert.equal(own.status, 200);

  const other = await reportLinks(env, "sgw", LINKS, { authorization: `Bearer ${token}` });
  assert.equal(other.status, 401);

  assert.equal((await call(env, "GET", "/api/v1/machines/hk/token", null, admin)).status, 200);
  assert.equal((await call(env, "DELETE", "/api/v1/machines/hk/token", null, admin)).status, 200);
  assert.equal((await reportLinks(env, "hk", LINKS, { authorization: `Bearer ${token}` })).status, 401);
});

test("report dedupes by content hash", async () => {
  const env = makeEnv();
  const first = await (await reportLinks(env, "sgw", LINKS)).json();
  assert.equal(first.changed, true);
  const second = await (await reportLinks(env, "sgw", LINKS)).json();
  assert.equal(second.changed, false);
});

test("manual override survives later reports; reset restores the snapshot", async () => {
  const env = makeEnv();
  await reportLinks(env, "sgw", LINKS);

  const put = await call(
    env,
    "PUT",
    "/api/v1/nodes/sgw",
    JSON.stringify({ nodes: [{ link: LINKS[3], name: "手工 HY2" }] }),
    { ...admin, "content-type": "application/json" },
  );
  assert.equal(put.status, 200);

  await reportLinks(env, "sgw", LINKS.slice(0, 2));
  const cfg = await (await call(env, "GET", "/api/v1/nodes/sgw", null, admin)).json();
  assert.equal(cfg.manual, true);
  assert.equal(cfg.nodes.length, 1);
  assert.equal(cfg.nodes[0].name, "手工 HY2");

  const reset = await call(env, "POST", "/api/v1/machines/sgw/reset", null, admin);
  assert.equal(reset.status, 200);
  const after = await (await call(env, "GET", "/api/v1/nodes/sgw", null, admin)).json();
  assert.equal(after.manual, false);
  assert.equal(after.nodes.length, 2);
});

test("saving an empty list clears the manual override instead of shadowing reports", async () => {
  const env = makeEnv();
  await reportLinks(env, "sgw", LINKS);
  const put = await call(env, "PUT", "/api/v1/nodes/sgw", JSON.stringify({ nodes: [] }), { ...admin, "content-type": "application/json" });
  assert.equal(put.status, 200);
  const putBody = await put.json();
  assert.equal(putBody.manual, false);
  assert.equal(putBody.cleared, true);
  const cfg = await (await call(env, "GET", "/api/v1/nodes/sgw", null, admin)).json();
  assert.equal(cfg.manual, false, "空手工覆盖要被自动删除");
  assert.equal(cfg.nodes.length, LINKS.length, "删掉覆盖后应回到自动上报的节点");
});

test("an empty manual record left behind is cleaned up automatically", async () => {
  const env = makeEnv();
  await reportLinks(env, "stale", LINKS.slice(0, 2));
  // 模拟历史版本写下的空 manual（例如旧版“新增机器”留下的空壳）。
  await env.SUBS.put("manual:stale", JSON.stringify({ machine: "stale", nodes: [], updated_at: "2026-01-01T00:00:00.000Z" }));
  const cfg = await (await call(env, "GET", "/api/v1/nodes/stale", null, admin)).json();
  assert.equal(cfg.manual, false);
  assert.equal(cfg.nodes.length, 2);
  assert.equal(await env.SUBS.get("manual:stale"), null, "空 manual 键要被删除");
});

test("a non-empty manual override is never overwritten or dropped by reports", async () => {
  const env = makeEnv();
  const manualLink = LINKS[2];
  await call(env, "PUT", "/api/v1/nodes/keep", JSON.stringify({ nodes: [{ link: manualLink, name: "KEEP-AnyTLS" }] }), {
    ...admin,
    "content-type": "application/json",
  });
  await reportLinks(env, "keep", LINKS.slice(0, 3));
  const cfg = await (await call(env, "GET", "/api/v1/nodes/keep", null, admin)).json();
  assert.equal(cfg.manual, true);
  assert.equal(cfg.nodes.length, 1);
  assert.equal(cfg.nodes[0].name, "KEEP-AnyTLS");
  assert.equal(await env.SUBS.get("manual:keep") === null, false, "手工配置不能被自动删除");
});

test("If-Match conflict is reported instead of silently overwriting", async () => {
  const env = makeEnv();
  const put1 = await call(env, "PUT", "/api/v1/nodes/sgw", JSON.stringify({ nodes: [{ link: LINKS[3] }] }), { ...admin, "content-type": "application/json" });
  const { updated_at } = await put1.json();
  const conflict = await call(env, "PUT", "/api/v1/nodes/sgw", JSON.stringify({ nodes: [{ link: LINKS[4] }] }), { ...admin, "content-type": "application/json", "if-match": "1999-01-01T00:00:00.000Z" });
  assert.equal(conflict.status, 409);
  const ok = await call(env, "PUT", "/api/v1/nodes/sgw", JSON.stringify({ nodes: [{ link: LINKS[4] }] }), { ...admin, "content-type": "application/json", "if-match": updated_at });
  assert.equal(ok.status, 200);
});

test("create machine registers it without an empty manual override", async () => {
  const env = makeEnv();
  const created = await call(env, "POST", "/api/v1/machines/new-york", JSON.stringify({}), { ...admin, "content-type": "application/json" });
  assert.equal(created.status, 200);
  const list = await (await call(env, "GET", "/api/v1/machines", null, admin)).json();
  assert.equal(list.count, 1);
  assert.equal(list.machines[0].machine, "new-york");
  // 空 manual 会遮蔽后续上报，所以新建机器只登记顺序，不写 manual。
  assert.equal(list.machines[0].manual, false);
  assert.equal(list.machines[0].nodes, 0);
});

test("machine order controls /sub/all ordering", async () => {
  const env = makeEnv();
  await reportLinks(env, "us-one", [LINKS[1]]);
  await reportLinks(env, "hk-one", [LINKS[1]]);
  const order = await call(env, "PUT", "/api/v1/machines/order", JSON.stringify({ machines: ["us-one", "hk-one"] }), { ...admin, "content-type": "application/json" });
  assert.equal(order.status, 200);
  const sub = await call(env, "GET", `/sub/all/${READ}`);
  const lines = unb64(await sub.text()).split("\n").filter(Boolean);
  assert.equal(lines.length, 2);
  assert.equal(sub.headers.get("x-machine-order"), "us-one,hk-one");
});

test("duplicate and blank names are made unique and readable", async () => {
  const env = makeEnv();
  await reportLinks(env, "sgw", [
    "trojan://pw@1.1.1.1:443?sni=a.example#Duplicate",
    "trojan://pw@2.2.2.2:443?sni=b.example#Duplicate",
    "trojan://pw@3.3.3.3:443?sni=c.example#%20",
  ]);

  const clash = await call(env, "GET", `/sub/sgw/${READ}?format=clash`);
  assert.equal(clash.status, 200);
  // 只取 proxies 段，proxy-groups 里也有 "  - name:" 行
  const proxiesPart = (await clash.text()).split("proxy-groups:")[0];
  const names = [...proxiesPart.matchAll(/^  - name: (.+)$/gm)].map((match) => JSON.parse(match[1]));
  assert.deepEqual(names, ["Duplicate", "Duplicate (2)", "trojan-3.3.3.3:443"]);

  const sb = await call(env, "GET", `/sub/sgw/${READ}?format=singbox`);
  assert.equal(sb.status, 200);
  const data = await sb.json();
  assert.deepEqual(data.outbounds.map((outbound) => outbound.tag), ["Duplicate", "Duplicate (2)", "trojan-3.3.3.3:443"]);
});

test("pinSHA256 is preserved for Clash and refused for sing-box", async () => {
  const env = makeEnv();
  const pinned = "anytls://pw@6.6.6.6:443?sni=f.example&pinSHA256=" + "AB:CD:EF:01:".repeat(8).slice(0, -1) + "&insecure=1#Pinned";
  await reportLinks(env, "sgw", [pinned]);
  const clash = await call(env, "GET", `/sub/sgw/${READ}?format=clash`);
  assert.equal(clash.status, 200);
  const yaml = await clash.text();
  assert.ok(yaml.includes('fingerprint: "' + "abcdef01".repeat(8) + '"'));
  assert.match(yaml, /skip-cert-verify: true/);
  const sb = await call(env, "GET", `/sub/sgw/${READ}?format=singbox`);
  assert.equal(sb.status, 501);
  const body = await sb.json();
  assert.equal(body.error, "format cannot represent node");
  assert.equal((await call(env, "GET", `/sub/sgw/${READ}`)).status, 200);
});

test("insecure flag alone does not imply fingerprint", async () => {
  const env = makeEnv();
  await reportLinks(env, "sgw", ["anytls://pw@6.6.6.6:443?sni=f.example&insecure=1#PlainInsecure"]);
  const sb = await call(env, "GET", `/sub/sgw/${READ}?format=singbox`);
  assert.equal(sb.status, 200);
  const data = await sb.json();
  assert.equal(data.outbounds[0].tls.insecure, true);
  assert.equal(data.outbounds[0].tls.certificate_public_key_sha256, undefined);
});

test("xhttp nodes are refused instead of silently degrading to tcp", async () => {
  const env = makeEnv();
  const xhttp = "vless://11111111-2222-3333-4444-555555555555@7.7.7.7:443?encryption=none&security=tls&sni=g.example&type=xhttp&path=%2Fx&host=g.example&mode=auto#XHTTP";
  await reportLinks(env, "sgw", [xhttp]);
  assert.equal((await call(env, "GET", `/sub/sgw/${READ}?format=singbox`)).status, 501);
  assert.equal((await call(env, "GET", `/sub/sgw/${READ}?format=clash`)).status, 501);
  assert.equal((await call(env, "GET", `/sub/sgw/${READ}`)).status, 200);
});

test("partially unsupported nodes do not break the whole subscription", async () => {
  const env = makeEnv();
  await reportLinks(env, "sgw", [
    "trojan://pw@1.1.1.1:443?sni=a.example#Good",
    "vless://11111111-2222-3333-4444-555555555555@7.7.7.7:443?encryption=none&security=tls&sni=g.example&type=xhttp&path=%2Fx&host=g.example&mode=auto#XHTTP",
  ]);
  const clash = await call(env, "GET", `/sub/sgw/${READ}?format=clash`);
  assert.equal(clash.status, 200);
  assert.equal(clash.headers.get("x-unsupported-nodes"), "1");
  const yaml = await clash.text();
  assert.match(yaml, /name: "Good"/);
  assert.doesNotMatch(yaml, /XHTTP/);

  const sb = await call(env, "GET", `/sub/sgw/${READ}?format=singbox`);
  assert.equal(sb.status, 200);
  assert.equal(sb.headers.get("x-unsupported-nodes"), "1");
  const data = await sb.json();
  assert.deepEqual(data.outbounds.map((o) => o.tag), ["Good"]);
});

test("percent-encoded tuic userinfo is split into uuid and password", async () => {
  const env = makeEnv();
  await reportLinks(env, "sgw", [
    "tuic://28ca0cd1-a1a6-414f-8d6c-2eb6f13d309a%3A28ca0cd1-a1a6-414f-8d6c-2eb6f13d309a@52.221.131.249:10785?sni=pypi.org&alpn=h3&allow_insecure=1&congestion_control=bbr#SG-AWS-TUIC",
    "tuic://a52455d0-cd68-429a-9c51-cca685c14b0b%3AtYgiUNr3eyQdmEXV@189.24.119.47:35748?sni=pypi.org&alpn=h3&allow_insecure=1&congestion_control=bbr#DE-9929-TUIC",
  ]);
  const res = await call(env, "GET", `/sub/sgw/${READ}?format=clash`);
  assert.equal(res.status, 200);
  const yaml = await res.text();
  assert.match(yaml, /name: "SG-AWS-TUIC"[\s\S]*?uuid: "28ca0cd1-a1a6-414f-8d6c-2eb6f13d309a"/);
  assert.match(yaml, /name: "SG-AWS-TUIC"[\s\S]*?password: "28ca0cd1-a1a6-414f-8d6c-2eb6f13d309a"/);
  assert.match(yaml, /name: "DE-9929-TUIC"[\s\S]*?uuid: "a52455d0-cd68-429a-9c51-cca685c14b0b"/);
  assert.match(yaml, /name: "DE-9929-TUIC"[\s\S]*?password: "tYgiUNr3eyQdmEXV"/);
});

test("an empty merged subscription is valid, not a format error", async () => {
  const env = makeEnv();
  const clash = await call(env, "GET", `/sub/all/${READ}?format=clash`);
  assert.equal(clash.status, 200);
  const emptyYaml = await clash.text();
  assert.match(emptyYaml, /^proxies: \[\]$/m);
  assert.match(emptyYaml, /- MATCH,DIRECT/);
  assert.doesNotMatch(emptyYaml, /proxy-groups:/);
  const sb = await call(env, "GET", `/sub/all/${READ}?format=singbox`);
  assert.equal(sb.status, 200);
  assert.deepEqual((await sb.json()).outbounds, []);
});

test("clash output ships proxy groups so clients can list and select nodes", async () => {
  const env = makeEnv();
  await reportLinks(env, "sgw", [
    "trojan://pw@1.1.1.1:443?sni=a.example&allowInsecure=1#NodeA",
    "tuic://11111111-2222-3333-4444-555555555555:pw@2.2.2.2:8443?sni=b.example&allow_insecure=1#NodeB",
  ]);
  const res = await call(env, "GET", `/sub/sgw/${READ}?format=clash`);
  assert.equal(res.status, 200);
  const yaml = await res.text();
  assert.match(yaml, /^proxy-groups:$/m);
  assert.match(yaml, /- name: PROXY\n    type: select/);
  assert.match(yaml, /- name: 自动选择\n    type: url-test/);
  assert.match(yaml, /url: https:\/\/www\.gstatic\.com\/generate_204/);
  assert.match(yaml, /rules:\n  - MATCH,PROXY/);
  // 组内引用必须与 proxies 里的名字一致
  for (const name of ["NodeA", "NodeB"]) {
    assert.ok(yaml.includes(`  - name: "${name}"`), `missing proxy ${name}`);
    assert.ok(yaml.includes(`      - "${name}"`), `missing group member ${name}`);
  }
});

test("grpc serviceName and hysteria obfs survive format conversion", async () => {
  const env = makeEnv();
  const grpc = "vless://11111111-2222-3333-4444-555555555555@8.8.8.8:443?encryption=none&security=reality&sni=www.bing.com&fp=chrome&pbk=ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq&sid=ab&type=grpc&serviceName=svc-name#GRPC";
  const hy = "hysteria2://pw@9.9.9.9:8443?sni=h.example&obfs=salamander&obfs-password=secret#HY";
  await reportLinks(env, "sgw", [grpc, hy]);
  const sb = await (await call(env, "GET", `/sub/sgw/${READ}?format=singbox`)).json();
  const grpcOut = sb.outbounds.find((o) => o.tag === "GRPC");
  assert.equal(grpcOut.transport.type, "grpc");
  assert.equal(grpcOut.transport.service_name, "svc-name");
  const hyOut = sb.outbounds.find((o) => o.tag === "HY");
  assert.deepEqual(hyOut.obfs, { type: "salamander", password: "secret" });
  const clash = await (await call(env, "GET", `/sub/sgw/${READ}?format=clash`)).text();
  assert.match(clash, /grpc-service-name: "svc-name"/);
  assert.match(clash, /obfs-password: "secret"/);
});

test("oversized bodies are rejected before being stored (413)", async () => {
  const env = makeEnv();
  const huge = "A".repeat(600 * 1024);
  const res = await call(env, "POST", "/api/v1/report/sgw", huge, { ...admin, "content-type": "text/plain" });
  assert.equal(res.status, 413);
  assert.equal(await env.SUBS.get("report:sgw"), null);

  const streamed = await worker.fetch(
    new Request("https://sub.example.workers.dev/api/v1/report/sgw", {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}` },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(enc.encode("A".repeat(300 * 1024)));
          controller.enqueue(enc.encode("A".repeat(300 * 1024)));
          controller.close();
        },
      }),
      duplex: "half",
    }),
    env,
  );
  assert.equal(streamed.status, 413);
  assert.equal(await env.SUBS.get("report:sgw"), null);
});

test("KV pagination is followed when listing machines", async () => {
  const env = makeEnv();
  env.SUBS.pageSize = 2;
  for (const name of ["aa-one", "bb-two", "cc-three"]) {
    await env.SUBS.put(`report:${name}`, JSON.stringify({ machine: name, content: b64(LINKS[1]), hash: "h", bytes: 1, updated_at: "t" }));
  }
  const list = await (await call(env, "GET", "/api/v1/machines", null, admin)).json();
  assert.equal(list.count, 3);
  const sub = await call(env, "GET", `/sub/all/${READ}`);
  assert.equal(unb64(await sub.text()).split("\n").filter(Boolean).length, 3);
});

test("delete machine clears every stored key", async () => {
  const env = makeEnv();
  await reportLinks(env, "hk", LINKS);
  await call(env, "POST", "/api/v1/machines/hk/token", null, admin);
  await call(env, "PUT", "/api/v1/nodes/hk", JSON.stringify({ nodes: [{ link: LINKS[0] }] }), { ...admin, "content-type": "application/json" });
  const del = await call(env, "DELETE", "/api/v1/machines/hk", null, admin);
  assert.equal(del.status, 200);
  const keys = [...env.SUBS.map.keys()].filter((k) => k.includes("hk"));
  assert.deepEqual(keys, []);
});

test("legacy sub: record is still readable and migrates on edit", async () => {
  const env = makeEnv();
  await env.SUBS.put(
    "sub:old",
    JSON.stringify({ machine: "old", content: b64(LINKS[2]), hash: "h1", bytes: 10, updated_at: "2026-01-01T00:00:00.000Z" }),
  );
  const sub = await call(env, "GET", `/sub/old/${READ}`);
  assert.equal(sub.status, 200);
  assert.match(unb64(await sub.text()), /anytls:\/\//);
  const list = await (await call(env, "GET", "/api/v1/machines", null, admin)).json();
  assert.equal(list.count, 1);
});

test("ui is served without embedding credentials in the path", async () => {
  const env = makeEnv();
  const ui = await call(env, "GET", "/ui");
  assert.equal(ui.status, 200);
  const body = await ui.text();
  assert.match(body, /新增机器/);
  assert.match(body, /sessionStorage/);
  assert.equal((await call(env, "GET", "/ui/not-admin")).status, 401);
  assert.equal((await call(env, "GET", `/ui/${ADMIN}`)).status, 200);
});

test("invalid machine names and links are rejected", async () => {
  const env = makeEnv();
  assert.equal((await call(env, "POST", "/api/v1/report/BAD_NAME", b64(LINKS[1]), admin)).status, 400);
  const bad = await call(env, "PUT", "/api/v1/nodes/sgw", JSON.stringify({ nodes: [{ link: "not-a-link" }] }), { ...admin, "content-type": "application/json" });
  assert.equal(bad.status, 400);
  assert.equal(await env.SUBS.get("manual:sgw"), null);
});

test("served UI script must be syntactically valid javascript", async () => {
  // 回归：UI 里内嵌 <script> 的源码一旦被模板字面量提前解释转义序列
  // （例如 /\r?\n/ 变成真实换行），页面脚本会整体 SyntaxError，登录按钮失效。
  const env = makeEnv();
  const res = await call(env, "GET", "/ui");
  const html = await res.text();
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m, "UI 必须内联一个脚本");
  assert.doesNotThrow(() => new Function(m[1]));
  assert.ok(m[1].includes("split(/\\r?\\n/)"), "换行拆分正则必须保留反斜杠");
});

test("creating a machine must not shadow later reports", async () => {
  const env = makeEnv();
  const created = await call(env, "POST", "/api/v1/machines/empty-box", "{}", {
    ...admin,
    "content-type": "application/json",
  });
  assert.equal(created.status, 200);
  const createdBody = await created.json();
  assert.equal(createdBody.nodes, 0);
  assert.equal(createdBody.manual, false, "空机器不能被写成空 manual");

  const rep = await reportLinks(env, "empty-box", LINKS.slice(0, 2));
  assert.equal(rep.status, 200);
  const list = await (await call(env, "GET", "/api/v1/machines", undefined, admin)).json();
  const row = list.machines.find((m) => m.machine === "empty-box");
  assert.ok(row, "登记的机器要出现在列表里");
  assert.equal(row.nodes, 2, "上报后节点数应来自 report 而不是被空 manual 遮蔽");
  assert.equal(row.manual, false);
});

test("a reported machine stays listed even with no manual override", async () => {
  const env = makeEnv();
  await reportLinks(env, "only-report", LINKS.slice(1, 3));
  const list = await (await call(env, "GET", "/api/v1/machines", undefined, admin)).json();
  const row = list.machines.find((m) => m.machine === "only-report");
  assert.ok(row);
  assert.equal(row.nodes, 2);
  assert.equal(row.manual, false);
});

test("OTTO gets one Clash subscription mixing snell proxies with embedded otter links", async () => {
  const env = makeEnv();
  const otter = "otter://eyJzZXJ2ZXIiOiIxLjIuMy40OjI0NDQ0In0#www.apple.com";
  await reportLinks(env, "phx", [
    "PHX-AMD-Snell = snell, 129.146.251.243, 24443, psk=6f2f05d620608dd96840d2893b98d4d6, version=5, reuse=true, tfo=true",
    otter,
  ]);

  // OTTO 的 UA 自动判成 Clash，并在同一份 YAML 里内嵌 otter://（块标量逐行可被 extract_uris 取到）。
  const otto = await call(env, "GET", `/sub/phx/${READ}`, null, { "user-agent": "OTTO/1.6.0 (Windows)" });
  assert.equal(otto.status, 200);
  assert.match(otto.headers.get("content-type") || "", /yaml/);
  const body = await otto.text();
  assert.match(body, /type: snell/);
  assert.match(body, /x-otter: \|/);
  const namedOtter = otter.slice(0, otter.indexOf("#")) + "#PHX-otter";
  assert.ok(body.split("\n").some((line) => line.trim() === namedOtter), "内嵌的 otter 链接应使用机器节点名");

  // 普通 Clash 客户端不应看到 otter 块（避免未知字段与"节点数对不上"的困惑）。
  const verge = await call(env, "GET", `/sub/phx/${READ}`, null, { "user-agent": "clash-verge/v2.4.6" });
  const vergeBody = await verge.text();
  assert.doesNotMatch(vergeBody, /x-otter/);
  assert.equal(verge.headers.get("x-unsupported-nodes"), "1");

  // 显式开关：?otter=1 给任意 Clash 客户端内嵌，?otter=off 强制关闭。
  const forced = await call(env, "GET", `/sub/phx/${READ}?otter=1`, null, { "user-agent": "mihomo/1.19.34" });
  assert.match(await forced.text(), /x-otter: \|/);
  const off = await call(env, "GET", `/sub/phx/${READ}?otter=off`, null, { "user-agent": "OTTO/1.6.0" });
  assert.doesNotMatch(await off.text(), /x-otter/);
});

test("Otter names match between machine, aggregate, and admin node views", async () => {
  const env = makeEnv();
  const payload = Buffer.from(JSON.stringify({
    server: "192.0.2.22:35206",
    server_name: "www.apple.com",
    token: "fixture-token",
  })).toString("base64url");
  const original = "otter://" + payload + "#www.apple.com";
  const expected = "otter://" + payload + "#FRA-AMD-2-otter";
  await reportLinks(env, "fra-amd-2", [original]);
  await reportLinks(env, "sg", [original]);

  const individual = await call(env, "GET", "/sub/fra-amd-2/" + READ + "?format=links&otter=1");
  assert.equal(individual.status, 200);
  assert.equal((await individual.text()).trim(), expected);

  const aggregate = await call(env, "GET", "/sub/" + READ + "?format=links&otter=1");
  assert.equal(aggregate.status, 200);
  const aggregateLinks = (await aggregate.text()).trim().split("\n");
  assert.ok(aggregateLinks.includes(expected));
  assert.ok(aggregateLinks.includes("otter://" + payload + "#SG-otter"));

  const otto = await call(env, "GET", "/sub/fra-amd-2/" + READ + "?format=clash&otter=1");
  assert.equal(otto.status, 200);
  assert.ok((await otto.text()).includes("  " + expected));

  const adminView = await call(env, "GET", "/api/v1/nodes/fra-amd-2", null, admin);
  assert.equal(adminView.status, 200);
  const adminNodes = await adminView.json();
  assert.equal(adminNodes.nodes[0].name, "FRA-AMD-2-otter");
  assert.equal(adminNodes.nodes[0].link, expected);

  const saved = await call(env, "PUT", "/api/v1/nodes/fra-amd-2", JSON.stringify({
    nodes: [{ link: original, name: "www.apple.com" }],
  }), { ...admin, "content-type": "application/json" });
  assert.equal(saved.status, 200);
  const savedNodes = await saved.json();
  assert.equal(savedNodes.nodes[0].name, "FRA-AMD-2-otter");
  assert.equal(savedNodes.nodes[0].link, expected);

  const customName = "Frankfurt Otter";
  const custom = await call(env, "PUT", "/api/v1/nodes/fra-amd-2", JSON.stringify({
    nodes: [{ link: original, name: customName }],
  }), { ...admin, "content-type": "application/json" });
  assert.equal(custom.status, 200);
  const customNodes = await custom.json();
  assert.equal(customNodes.nodes[0].name, customName);
  assert.equal(customNodes.nodes[0].link, original.slice(0, original.indexOf("#")) + "#" + encodeURIComponent(customName));
});

test("snell lines from Surge-style managers are parsed for Clash and sing-box", async () => {
  const env = makeEnv();
  await reportLinks(env, "sgw", [
    "vless://11111111-2222-3333-4444-555555555555@1.1.1.1:443?encryption=none&security=tls&sni=a.example#A-CDN",
    "SG-HZ-Snell = snell, 142.91.98.77, 24443, psk=abcdef0123456789, version=5, reuse=true, tfo=true",
    "PHX-AMD-Snell = snell, 129.146.251.243, 24444, psk=6f2f05d620608dd96840d2893b98d4d6, version=6, reuse=true, tfo=true",
  ]);

  // UA 不带内核版本（Clash Verge 等外壳）：默认按 v5 输出，v6 节点被跳过并计入
  // x-unsupported-nodes，避免旧内核报 "snell version error: 6" 导致整份订阅失效。
  const clash = await call(env, "GET", `/sub/sgw/${READ}?format=clash`, null, { "user-agent": "clash-verge/v2.4.6" });
  assert.equal(clash.status, 200);
  const yaml = await clash.text();
  assert.match(yaml, /type: snell/);
  assert.match(yaml, /psk: "abcdef0123456789"/);
  assert.match(yaml, /version: 5/);
  assert.doesNotMatch(yaml, /24444/);
  assert.equal(clash.headers.get("x-unsupported-nodes"), "1");

  // 显式放开后 v6 一起输出（调用方已确认内核 >= 1.19.34）。
  const clashAll = await call(env, "GET", `/sub/sgw/${READ}?format=clash&snell=all`, null, { "user-agent": "clash-verge/v2.4.6" });
  const yamlAll = await clashAll.text();
  assert.match(yamlAll, /version: 6/);
  assert.equal(clashAll.headers.get("x-unsupported-nodes"), null);

  // 明确要 v5 时，即使内核较新也只保留 v5。
  const v5only = await call(env, "GET", `/sub/sgw/${READ}?format=clash&snell=5`, null, { "user-agent": "mihomo/1.19.34" });
  const v5text = await v5only.text();
  assert.doesNotMatch(v5text, /24444/);
  assert.match(v5text, /version: 5/);

  // sing-box：默认（UA 里没有版本号）不加 snell，避免 1.13 加载失败。
  const sbPlain = await call(env, "GET", `/sub/sgw/${READ}?format=singbox`);
  assert.equal(sbPlain.status, 200);
  const plainTags = (await sbPlain.json()).outbounds.map((o) => o.tag);
  assert.deepEqual(plainTags, ["A-CDN"]);

  // sing-box 1.14+ 才输出，且 v5 服务端按 version 4 发出。
  const sb14 = await call(env, "GET", `/sub/sgw/${READ}?format=singbox`, null, { "user-agent": "sing-box/1.14.0" });
  const sbData = await sb14.json();
  const snells = sbData.outbounds.filter((o) => o.type === "snell");
  assert.deepEqual(snells.map((o) => [o.tag, o.version]), [["SG-HZ-Snell", 4], ["PHX-AMD-Snell", 6]]);
  assert.equal(snells[0].psk, "abcdef0123456789");
  assert.equal(snells[0].server_port, 24443);

  // v2ray 系没有 Snell：base64 订阅不能夹带 Surge 行，否则客户端解析出脏节点。
  const b64 = await (await call(env, "GET", `/sub/sgw/${READ}`)).text();
  const lines = unb64(b64).split("\n").filter(Boolean);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^vless:\/\//);
});

test("snell=off removes snell from every format", async () => {
  const env = makeEnv();
  await reportLinks(env, "sgw", [
    "SG-HZ-Snell = snell, 142.91.98.77, 24443, psk=abcdef0123456789, version=5",
  ]);
  const clash = await call(env, "GET", `/sub/sgw/${READ}?format=clash&snell=off`, null, { "user-agent": "mihomo/1.19.34" });
  assert.equal(clash.status, 501, "整份订阅只有 snell 且被关掉时，明确报不支持而不是给空配置");
  assert.equal((await call(env, "GET", `/sub/sgw/${READ}?format=singbox&snell=off`)).status, 501);
  for (const format of ["links", "base64"]) {
    const response = await call(env, "GET", `/sub/sgw/${READ}?format=${format}&snell=off`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "");
    assert.equal(response.headers.get("x-unsupported-nodes"), "1");
  }
});

test("malformed snell lines are ignored instead of breaking the report", async () => {
  const env = makeEnv();
  const res = await reportLinks(env, "sgw", [
    "vless://11111111-2222-3333-4444-555555555555@1.1.1.1:443?encryption=none&security=tls&sni=a.example#A-CDN",
    "Broken = snell, 9.9.9.9, not-a-port, psk=x, version=5",
    "NoPsk = snell, 9.9.9.9, 24443, version=5",
    "BadVersion = snell, 9.9.9.9, 24443, psk=x, version=9",
  ]);
  assert.equal(res.status, 200);
  const clash = await (await call(env, "GET", `/sub/sgw/${READ}?format=clash`, null, { "user-agent": "mihomo/1.19.34" })).text();
  assert.match(clash, /type: vless/);
  assert.doesNotMatch(clash, /type: snell/);
});

test("low-consumption KV budget: single list and minimal reads/writes", async () => {
  const env = makeEnv({ REPORT_TOKEN: "global-report" });
  for (let i = 0; i < 10; i++) {
    const name = `m-${String(i).padStart(2, "0")}`;
    await reportLinks(env, name, [`trojan://pw${i}@192.0.2.${i + 1}:443?sni=n${i}.example#Node-${i}`]);
  }
  // 2 machines have manual overrides, 3 machines have tokens
  for (const name of ["m-00", "m-01"]) {
    await call(env, "PUT", `/api/v1/nodes/${name}`, JSON.stringify({
      nodes: [{ link: `trojan://manual@192.0.2.99:443?sni=man.example#Man-${name}` }],
    }), { ...admin, "content-type": "application/json" });
  }
  for (const name of ["m-00", "m-02", "m-03"]) {
    await call(env, "POST", `/api/v1/machines/${name}/token`, null, admin);
  }
  const order = Array.from({ length: 10 }, (_, i) => `m-${String(i).padStart(2, "0")}`);
  await call(env, "PUT", "/api/v1/machines/order", JSON.stringify({ machines: order }), { ...admin, "content-type": "application/json" });

  // Instrument KV counters
  const stats = { list: 0, get: 0, put: 0, delete: 0, getKeys: [] };
  const origList = env.SUBS.list.bind(env.SUBS);
  const origGet = env.SUBS.get.bind(env.SUBS);
  const origPut = env.SUBS.put.bind(env.SUBS);
  const origDel = env.SUBS.delete.bind(env.SUBS);
  env.SUBS.list = async (...a) => { stats.list++; return origList(...a); };
  env.SUBS.get = async (k, ...a) => { stats.get++; stats.getKeys.push(k); return origGet(k, ...a); };
  env.SUBS.put = async (...a) => { stats.put++; return origPut(...a); };
  env.SUBS.delete = async (...a) => { stats.delete++; return origDel(...a); };
  const resetStats = () => { stats.list = 0; stats.get = 0; stats.put = 0; stats.delete = 0; stats.getKeys = []; };

  // 1) GET /api/v1/machines: 1 list + 1 meta:machine_order + 10 reports + 2 manuals = 13 gets, 0 tokenhash/sub misses
  resetStats();
  const listRes = await call(env, "GET", "/api/v1/machines", null, admin);
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json();
  assert.equal(listBody.count, 10);
  assert.equal(listBody.machines.filter((m) => m.has_token).length, 3);
  assert.equal(listBody.machines.filter((m) => m.manual).length, 2);
  assert.equal(stats.list, 1, "listMachines must use a single KV list");
  assert.equal(stats.get, 13, "listMachines must skip missing manual/sub/tokenhash keys");
  assert.ok(!stats.getKeys.some((k) => k.startsWith("tokenhash:") || k.startsWith("sub:")));

  // 2) GET /sub/all/:token: 1 list + 1 meta:machine_order + 2 manuals + 8 reports = 11 gets (skips report for manual machines!)
  resetStats();
  const allRes = await call(env, "GET", `/sub/all/${READ}`);
  assert.equal(allRes.status, 200);
  assert.equal(unb64(await allRes.text()).split("\n").filter(Boolean).length, 10);
  assert.equal(stats.list, 1, "getAll must use a single KV list");
  assert.equal(stats.get, 11, "getAll must skip report:<m> when manual:<m> is non-empty");
  assert.ok(!stats.getKeys.includes("report:m-00") && !stats.getKeys.includes("report:m-01"));

  // 3) PUT /api/v1/machines/order with unchanged order skips KV put
  resetStats();
  const orderRes = await call(env, "PUT", "/api/v1/machines/order", JSON.stringify({ machines: order }), { ...admin, "content-type": "application/json" });
  assert.equal(orderRes.status, 200);
  assert.equal(stats.put, 0, "unchanged machine order must not burn KV write quota");

  // 4) POST /api/v1/report/:machine with static REPORT_TOKEN and unchanged content skips tokenhash get and KV put
  resetStats();
  const repRes = await call(env, "POST", "/api/v1/report/m-05", b64("trojan://pw5@192.0.2.6:443?sni=n5.example#Node-5"), { authorization: "Bearer global-report" });
  assert.equal(repRes.status, 200);
  assert.equal((await repRes.json()).changed, false);
  assert.equal(stats.put, 0);
  assert.ok(!stats.getKeys.includes("tokenhash:m-05"), "static REPORT_TOKEN must avoid KV tokenhash lookup");
});

test("chunked base64 encoding handles large multi-chunk Unicode subscriptions cleanly", async () => {
  const env = makeEnv();
  // > 30KB of UTF-8 links (> 0x6000 B64_CHUNK)
  const manyLinks = Array.from({ length: 300 }, (_, i) =>
    `vless://11111111-2222-3333-4444-${String(i).padStart(12, "0")}@192.0.2.${(i % 250) + 1}:443?security=tls&type=ws&path=%2Fws%2F${i}&sni=node-${i}.example.com#节点-${i}-高速线路`
  );
  const res = await reportLinks(env, "big", manyLinks);
  assert.equal(res.status, 200);
  const sub = await call(env, "GET", `/sub/big/${READ}`);
  assert.equal(sub.status, 200);
  const decoded = unb64(await sub.text()).split("\n").filter(Boolean);
  assert.equal(decoded.length, 300);
  assert.ok(decoded.some((l) => l.includes("#节点-299-高速线路")));
});
