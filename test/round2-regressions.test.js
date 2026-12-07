import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import source from "../src/index.js";
import bundled from "../worker.single.js";

const ADMIN = "round2-admin", READ = "round2-reader";
const UUID = "11111111-2222-3333-4444-555555555555";
const GOOD = "trojan://pw@192.0.2.8:443#Good";
const b64 = (value) => Buffer.from(value).toString("base64");
const vmessConfig = { ps: "VMess", add: "192.0.2.9", port: 443, id: UUID, aid: 0, net: "tcp", tls: "tls" };
const vmess = (changes = {}) => "vmess://" + b64(JSON.stringify({ ...vmessConfig, ...changes }));
class KV {
  constructor() { this.map = new Map(); }
  async get(key, options = {}) { const v = this.map.get(key); return v === undefined ? null : options.type === "json" ? JSON.parse(v) : v; }
  async put(key, value) { this.map.set(key, String(value)); }
  async delete(key) { this.map.delete(key); }
  async list({ prefix = "" } = {}) { return { keys: [...this.map.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; }
}
const envOf = () => ({ SUBS: new KV(), ADMIN_TOKEN: ADMIN, READ_TOKEN: READ, ENABLE_V2: "1" });
const seed = (env, machine, links) => env.SUBS.map.set("report:" + machine, JSON.stringify({ content: b64(links.join("\n")) }));
const sourceText = (await readFile(new URL("../src/index.js", import.meta.url), "utf8"))
  .replace('"./v2.js"', JSON.stringify(new URL("../src/v2.js", import.meta.url).href));
let moduleId = 0;
// Inspect private cache invariants without exporting test-only APIs in production.
const fresh = () => import("data:text/javascript;base64," + b64(sourceText + "\nexport {cachedParseLink, namedLink, LINK_PARSE_CACHE, normalizeNodes};\n//" + moduleId++));

for (const [entry, worker] of [["source", source], ["single", bundled]]) {
  const call = (env, path, body, method = body === undefined ? "GET" : "POST", ua = "") => worker.fetch(new Request("https://round2.example" + path, {
    method, headers: { authorization: "Bearer " + ADMIN, "content-type": "application/json", "user-agent": ua },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env);
  const sub = (env, machine, format, ua = "") => call(env, `/sub/${machine}/${READ}?format=${format}`, undefined, "GET", ua);
  const create = async (env, data) => {
    const response = await call(env, "/api/v2/sources", { name: "Round 2", ...data });
    assert.equal(response.status, 201, await response.clone().text());
    return (await response.json()).source.id;
  };
  const compose = (env, id, operators = [], format = "links") => call(env, "/api/v2/compose", { source_ids: [id], operators, format });

  test(entry + " round2: corrupt legacy VMess cannot crash aggregate exports; v2 keeps its error contract", async () => {
    const env = envOf(), bad = "vmess://%%%";
    for (const machine of ["aa", "bb"]) env.SUBS.map.set("manual:" + machine, JSON.stringify({ nodes: [
      { link: bad, name: "Broken", protocol: "vmess" }, { link: GOOD, name: "Good", protocol: "trojan" },
    ] }));
    const raw = await sub(env, "all", "links");
    assert.equal(raw.status, 200);
    assert.equal((await raw.text()).split(bad).length - 1, 2);
    for (const format of ["clash", "singbox"]) {
      const response = await sub(env, "all", format);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-unsupported-nodes"), "2");
      assert.equal(response.headers.get("x-nodes"), "4");
    }
    const id = await create(env, { type: "machine", machine: "aa" });
    const response = await compose(env, id);
    assert.equal(response.status, 422);
    assert.equal((await response.json()).error, "invalid_vmess_link");
  });

  test(entry + " round2: Snell tabs and v2 renames preserve every option and cold/warm passwords", async () => {
    const env = envOf(), parser = await fresh();
    for (const link of [
      "N=snell,192.0.2.44,443,version=5,psk=pw",
      "N = snell, 192.0.2.44, 443, psk=pw, version=5",
      "N\t=\tsnell,\t192.0.2.44,\t443,\tpsk=pw,\tversion=5",
    ]) {
      const saved = await call(env, "/api/v1/nodes/tabs", { nodes: [{ link }] }, "PUT");
      assert.equal(saved.status, 200);
      const response = await sub(env, "tabs", "links");
      assert.equal(await response.text(), link + "\n");
      const id = await create(env, { type: "inline", nodes: [link] });
      const composed = await compose(env, id, [{ type: "rename", prefix: "新-" }]);
      assert.equal(composed.status, 200);
      const renamed = (await composed.json()).artifact.body.trim();
      assert.equal(renamed, "新-N" + link.slice(link.indexOf("=")));
      assert.equal(parser.cachedParseLink(renamed).psk, "pw");
      seed(env, "cold", [renamed]);
      const outbound = (await (await sub(env, "cold", "singbox", "sing-box/1.14.0")).json()).outbounds[0];
      assert.equal(outbound.psk, "pw");
      assert.equal(outbound.version, 4);
      assert.equal(outbound.tag, "新-N");
      const bad = await compose(env, id, [{ type: "rename", prefix: "bad=" }]);
      assert.equal(bad.status, 422);
      assert.equal((await bad.json()).error, "invalid_node_name");
    }
  });

  test(entry + " round2: empty-name aliases cannot contaminate a later request's fallback/filter", async () => {
    const env = envOf(), link = "trojan://pw@192.0.2.61:443#Original";
    const id = await create(env, { type: "inline", nodes: [link] });
    const output = await compose(env, id, [{ type: "rename", replace: { from: "Original", to: "" } }]);
    assert.equal(output.status, 200);
    const renamed = (await output.json()).artifact.body.trim();
    seed(env, "later", [renamed]);
    const laterId = await create(env, { type: "machine", machine: "later" });
    const filtered = await compose(env, laterId, [{ type: "filter", field: "name", mode: "include", values: ["TROJAN-"] }]);
    assert.equal(filtered.status, 200);
    assert.equal((await filtered.json()).artifact.node_count, 1);
  });

  test(entry + " round2: raw is a TCP alias in VLESS/VMess, not an unsupported transport", async () => {
    const env = envOf();
    seed(env, "raw", [`vless://${UUID}@192.0.2.3:443?security=tls&type=RAW#Raw`, vmess({ net: "raw" })]);
    for (const format of ["clash", "singbox"]) {
      const response = await sub(env, "raw", format);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-unsupported-nodes"), null);
      const text = await response.text();
      assert.equal(text.includes('network: raw'), false);
      if (format === "singbox") assert.equal(JSON.parse(text).outbounds.length, 2);
    }
  });

  test(entry + " round2: Unicode line separators cannot escape an opaque invitation or rename", async () => {
    const env = envOf();
    for (const sep of ["\u0085", " ", " "]) {
      const link = "otter://opaque" + sep + "rules:" + sep + "  - MATCH,REJECT #comment";
      assert.equal((await call(env, "/api/v1/nodes/injection", { nodes: [{ link }] }, "PUT")).status, 400);
      seed(env, "injection", [link, GOOD]);
      for (const format of ["clash", "singbox", "links", "base64"]) {
        const response = await sub(env, "injection", format, "OTTO X");
        assert.equal(response.status, 200);
        const body = await response.text();
        assert.equal((format === "base64" ? Buffer.from(body, "base64").toString() : body).includes("otter://"), false);
      }
    }
  });

  test(entry + " round2: YAML-sensitive Unicode scalars retain exact passwords and distinct names", async () => {
    const env = envOf(), separators = "\u0085  \u0080￾￿";
    seed(env, "yaml", ["trojan://" + encodeURIComponent("first" + separators + "last") + "@192.0.2.41:443#a%C2%85b", "trojan://pw@192.0.2.42:443#a%20b"]);
    const response = await sub(env, "yaml", "clash");
    assert.equal(response.status, 200);
    const yaml = await response.text();
    for (const separator of separators) assert.equal(yaml.includes(separator), false);
    assert.ok(yaml.includes('name: "a\\u0085b"'));
    assert.ok(yaml.includes('name: "a b"'));
    const sb = (await (await sub(env, "yaml", "singbox")).json()).outbounds;
    assert.equal(sb[0].password, "first" + separators + "last");
  });

  test(entry + " round2: VMess rejects invalid alter IDs and mutable/non-string scalar fields", async () => {
    const env = envOf();
    for (const fields of [
      ...["Infinity", "NaN", -1, 0.5, 65536, true, {}].map((aid) => ({ aid })),
      { ps: { bad: "name" } }, { net: [] }, { path: {} }, { port: true }, { add: "bad/host" },
    ]) {
      const response = await call(env, "/api/v1/nodes/invalid", { nodes: [{ link: vmess(fields) }] }, "PUT");
      assert.equal(response.status, 400, JSON.stringify(fields));
    }
    for (const aid of [0, "0", 1, 65535]) {
      seed(env, "aid", [vmess({ aid })]);
      const sb = await sub(env, "aid", "singbox");
      assert.equal(sb.status, 200);
      assert.equal((await sb.json()).outbounds[0].alter_id, Number(aid));
    }
  });

  test(entry + " round2: long Unicode names remain well formed across aggregate collision renames", async () => {
    const env = envOf(), name = "x" + "😀".repeat(80);
    for (const machine of ["aa", "bb"]) {
      const response = await call(env, "/api/v1/nodes/" + machine, { nodes: [{ link: GOOD, name }] }, "PUT");
      assert.equal(response.status, 200);
      const saved = (await response.json()).nodes[0].name;
      assert.ok(saved.isWellFormed()); assert.ok(saved.length <= 160);
    }
    for (const format of ["clash", "singbox", "base64", "links"]) assert.equal((await sub(env, "all", format)).status, 200);
    for (const name of ["\ud800", "unsafe\nname"]) assert.equal((await call(env, "/api/v1/nodes/invalid", { nodes: [{ link: GOOD, name }] }, "PUT")).status, 400);
    // Pre-existing broken UTF-16 in KV also must not throw URIError.
    env.SUBS.map.set("manual:aa", JSON.stringify({ nodes: [{ link: GOOD, name: "broken\ud800" }] }));
    env.SUBS.map.set("manual:bb", env.SUBS.map.get("manual:aa"));
    assert.equal((await sub(env, "all", "links")).status, 200);
  });

  test(entry + " round2: every URI family and Snell/VMess canonicalize IDN server names", async () => {
    const env = envOf(), host = "例子.测试";
    const links = [
      `vless://${UUID}@${host}:443?security=tls#VLESS`, `trojan://pw@${host}:443#Trojan`,
      `hy2://pw@${host}:443#HY2`, `hysteria2://pw@${host}:443#Hysteria2`, `anytls://pw@${host}:443#AnyTLS`,
      `tuic://${UUID}:pw@${host}:443#TUIC`, `socks5://u:p@${host}:1080#SOCKS`,
      `ss://${b64("aes-128-gcm:pw")}@${host}:443#SS`, vmess({ add: host }), `N=snell,${host},443,psk=pw,version=5`,
    ];
    seed(env, "idn", links);
    const sb = await sub(env, "idn", "singbox", "sing-box/1.14.0");
    assert.equal(sb.status, 200);
    const outbounds = (await sb.json()).outbounds;
    assert.equal(outbounds.length, links.length);
    for (const node of outbounds) assert.equal(node.server, "xn--fsqu00a.xn--0zwm56d");
    const yaml = await (await sub(env, "idn", "clash")).text();
    assert.equal([...yaml.matchAll(/server: "xn--fsqu00a.xn--0zwm56d"/g)].length, links.length);
  });

  test(entry + " round2: Trojan WS/gRPC and colon passwords are never silently weakened", async () => {
    const env = envOf();
    for (const type of ["ws", "grpc"]) {
      const link = `trojan://first:last%3Asecret@[2001:db8::3]:443?type=${type}&path=%2Fpath%3Fq%3D%E4%B8%AD&host=cdn.example&serviceName=svc%2F%E4%B8%AD&insecure=1#Trojan`;
      seed(env, "transport", [link]);
      const outbound = (await (await sub(env, "transport", "singbox")).json()).outbounds[0];
      assert.equal(outbound.password, "first:last:secret");
      assert.equal(outbound.transport.type, type);
      assert.equal(outbound.tls.insecure, true);
      if (type === "ws") assert.equal(outbound.transport.path, "/path?q=中");
      else assert.equal(outbound.transport.service_name, "svc/中");
      const yaml = await (await sub(env, "transport", "clash")).text();
      assert.ok(yaml.includes("network: " + type));
      assert.ok(yaml.includes('password: "first:last:secret"'));
    }
    seed(env, "transport", ["trojan://pw@192.0.2.3:443?type=xhttp#Bad"]);
    for (const format of ["clash", "singbox"]) assert.equal((await sub(env, "transport", format)).status, 501);
    for (const scheme of ["anytls", "hy2", "hysteria2"]) {
      seed(env, "colon", [`${scheme}://first:last%3Asecret@192.0.2.3:443#Colon`]);
      assert.equal((await (await sub(env, "colon", "singbox")).json()).outbounds[0].password, "first:last:secret");
    }
    seed(env, "vmess", [vmess({ allowInsecure: "1" })]);
    assert.ok((await (await sub(env, "vmess", "clash")).text()).includes("skip-cert-verify: true"));
  });

  test(entry + " round2: sing-box must not reinterpret Snell v1/v2/v3 as v4", async () => {
    const env = envOf();
    for (const version of [1, 2, 3]) {
      seed(env, "oldsnell", [`N=snell,192.0.2.3,443,psk=pw,version=${version}`]);
      assert.equal((await sub(env, "oldsnell", "singbox", "sing-box/1.14.0")).status, 501);
    }
  });

  test(entry + " round2: invalid native settings skip only the affected node, never weaken raw exports", async () => {
    const env = envOf();
    const links = [
      `vless://${UUID}@192.0.2.3:443?security=unknown#BadSecurity`,
      `vless://${UUID}@192.0.2.3:443?encryption=unsupported#BadEncryption`,
      `vless://${UUID}@192.0.2.3:443?security=reality&pbk=PUB&sid=ab#BadPublicKey`,
      `vless://${UUID}@192.0.2.3:443?security=reality&pbk=ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq&sid=odd#BadShortId`,
      "vless://not-a-uuid@192.0.2.3:443#BadUUID", vmess({ id: "bad-uuid" }), vmess({ scy: "unknown" }), vmess({ type: "http" }),
      "anytls://192.0.2.3:443#NoPassword", "trojan://192.0.2.3:443#NoPassword", "hy2://192.0.2.3:443#NoPassword",
      "hy2://pw@192.0.2.3:443?obfs=unknown#BadObfs", "hy2://pw@192.0.2.3:443?obfs=salamander#NoObfsPassword",
      `tuic://${UUID}:pw@192.0.2.3:443?congestion_control=bad#BadCongestion`,
      `tuic://${UUID}:pw@192.0.2.3:443?udp_relay_mode=bad#BadRelay`,
      "N=snell,192.0.2.3,443,psk=good-password,version=5,obfs=tls",
      `ss://${b64("aes-128-gcm:pw")}@192.0.2.3:443?plugin=v2ray-plugin#Plugin`,
    ];
    for (const link of links) {
      seed(env, "settings", [link, GOOD]);
      for (const format of ["clash", "singbox"]) {
        const response = await sub(env, "settings", format, format === "clash" ? "mihomo/1.19.34" : "sing-box/1.14.0");
        assert.equal(response.status, 200, link);
        assert.equal(response.headers.get("x-unsupported-nodes"), "1", link);
      }
      assert.ok((await (await sub(env, "settings", "links")).text()).includes(link));
    }
    for (const password of ["short", "x".repeat(256), "密".repeat(86)]) {
      const link = `N=snell,192.0.2.3,443,psk=${password},version=6`;
      seed(env, "psk", [link]);
      for (const format of ["clash", "singbox"]) {
        const response = await sub(env, "psk", format, format === "clash" ? "mihomo/1.19.34" : "sing-box/1.14.0");
        assert.equal(response.status, 501);
        assert.equal(response.headers.get("x-unsupported-nodes"), "1");
      }
    }
    // Persisted proxy metadata is not a substitute for parsing/validating a link.
    env.SUBS.map.set("manual:proxy", JSON.stringify({ nodes: [{ link: "invalid://data", name: "Spoof", proxy: { kind: "trojan", server: "192.0.2.1", port: 443, password: "pw" } }, { link: GOOD, name: "Good" }] }));
    const spoof = await sub(env, "proxy", "clash");
    assert.equal(spoof.headers.get("x-unsupported-nodes"), "1");
    assert.equal((await spoof.text()).includes('name: "Spoof"'), false);
  });

  test(entry + " round2: legacy whole-authority Shadowsocks preserves Unicode and reserved password bytes", async () => {
    const env = envOf(), password = "密码:@#%20/path";
    const link = "ss://" + b64("aes-128-gcm:" + password + "@[2001:db8::6]:443") + "#Legacy";
    seed(env, "legacyss", [link]);
    const response = await sub(env, "legacyss", "singbox");
    assert.equal(response.status, 200);
    const outbound = (await response.json()).outbounds[0];
    assert.equal(outbound.server, "2001:db8::6");
    assert.equal(outbound.method, "aes-128-gcm");
    assert.equal(outbound.password, password);
    assert.equal(Buffer.from(await (await sub(env, "legacyss", "base64")).text(), "base64").toString(), link);
  });

  test(entry + " round2: TLS ALPN and uTLS fingerprint survive supported transports", async () => {
    const env = envOf();
    const links = [
      `vless://${UUID}@192.0.2.3:443?security=tls&alpn=h2%2Chttp%2F1.1&fp=firefox#VLESS`,
      "trojan://pw@192.0.2.3:443?alpn=h2%2Chttp%2F1.1#Trojan", "anytls://pw@192.0.2.3:443?alpn=h2%2Chttp%2F1.1#AnyTLS",
      "hy2://pw@192.0.2.3:443?alpn=h2%2Chttp%2F1.1#HY2", `tuic://${UUID}:pw@192.0.2.3:443?alpn=h2%2Chttp%2F1.1#TUIC`,
      vmess({ alpn: "h2,http/1.1", fp: "firefox" }),
    ];
    seed(env, "alpn", links);
    const outbounds = (await (await sub(env, "alpn", "singbox")).json()).outbounds;
    assert.equal(outbounds.length, links.length);
    for (const node of outbounds) assert.deepEqual(node.tls.alpn, ["h2", "http/1.1"]);
    for (const node of outbounds.filter((o) => ["vless", "vmess"].includes(o.type))) assert.equal(node.tls.utls.fingerprint, "firefox");
    const yaml = await (await sub(env, "alpn", "clash")).text();
    assert.equal([...yaml.matchAll(/^    alpn:$/gm)].length, links.length);
    assert.equal([...yaml.matchAll(/^    client-fingerprint: "firefox"$/gm)].length, 2);
  });

  test(entry + " round2: Otter fragment generation preserves custom Unicode and Otter-prefixed names", async () => {
    const env = envOf(), payload = Buffer.from(JSON.stringify({ server: "192.0.2.42:443", server_name: "节点.example" })).toString("base64url");
    for (const [fragment, expected] of [["", "HK_01-otter"], ["invite.example", "HK_01-otter"], ["节点.example", "HK_01-otter"], ["OTTER", "HK_01-otter"], ["自定义 😀 / %", "自定义 😀 / %"], ["Otter-自定义", "Otter-自定义"], ["custom%20literal", "custom%20literal"]]) {
      const link = "otter://" + payload + (fragment ? "#" + encodeURIComponent(fragment) : "");
      seed(env, "hk_01", [link]);
      const admin = await call(env, "/api/v1/nodes/hk_01");
      const { nodes } = await admin.json();
      assert.equal(nodes[0].name, expected);
      const raw = await sub(env, "hk_01", "links&otter=1");
      assert.equal((await raw.text()).trim(), "otter://" + payload + "#" + encodeURIComponent(expected));
      const all = await sub(env, "all", "links&otter=1");
      assert.equal((await all.text()).trim(), "otter://" + payload + "#" + encodeURIComponent(expected));
    }
    assert.equal((await sub(env, "HK_01", "links")).status, 400);
  });

  test(entry + " round2: first automatic report preserves legacy manual content", async () => {
    const env = envOf(), old = "trojan://old@192.0.2.2:443#Old";
    env.SUBS.map.set("sub:legacy", JSON.stringify({ manual: true, nodes: [{ link: old, name: "Old", protocol: "trojan" }], content: b64(old), updated_at: "old" }));
    const response = await worker.fetch(new Request("https://round2.example/api/v1/report/legacy", { method: "POST", headers: { authorization: "Bearer " + ADMIN }, body: b64(GOOD) }), env);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).manual, true);
    assert.equal((await (await sub(env, "legacy", "links")).text()).trim(), old);
    assert.equal(JSON.parse(env.SUBS.map.get("manual:legacy")).nodes[0].link, old);
    await call(env, "/api/v1/machines/legacy/reset", {});
    assert.equal((await (await sub(env, "legacy", "links")).text()).trim(), GOOD);
  });

  test(entry + " round2: explicit order precedes geographic defaults even with 25 machines", async () => {
    const env = envOf(), order = Array.from({ length: 25 }, (_, i) => "ordered-" + i);
    for (const machine of [...order, "hk-extra"]) seed(env, machine, [GOOD.replace("#Good", "#" + machine)]);
    env.SUBS.map.set("meta:machine_order", JSON.stringify([...order, order[0]]));
    const list = await (await call(env, "/api/v1/machines")).json();
    assert.deepEqual(list.machines.map((m) => m.machine), [...order, "hk-extra"]);
    assert.deepEqual(list.machine_order, order);
    const raw = await (await sub(env, "all", "links")).text();
    assert.deepEqual(raw.trim().split("\n").map((line) => line.split("#")[1]), [...order, "hk-extra"]);
    for (const machine of ["a", "b"]) seed(env, machine, [GOOD.replace("#Good", "#Basic")]);
    const collisions = await (await sub(env, "all", "links")).text();
    assert.ok(collisions.includes("#A-Basic"));
    assert.ok(collisions.includes("#B-Basic"));
  });

  test(entry + " round2: malformed URI path encodings return 400, never uncaught URIError", async () => {
    const env = envOf();
    for (const path of ["/ui/%", "/sub/%", "/sub/%E0%A4/reader", "/api/v1/nodes/%", "/api/v1/report/%", "/api/v2/sources/%"]) {
      assert.equal((await call(env, path)).status, 400, path);
    }
  });

  test(entry + " round2: remote refresh accepts a valid raw Snell-only snapshot", async (t) => {
    const env = envOf(); env.SOURCE_ALLOWED_HOSTS = "feeds.example.net";
    const id = await create(env, { type: "remote", url: "https://feeds.example.net/snell" });
    const link = "Snell = snell, 192.0.2.3, 443, psk=password, version=5";
    t.mock.method(globalThis, "fetch", async () => new Response(link, { headers: { "content-type": "text/plain" } }));
    assert.equal((await call(env, "/api/v2/sources/" + id + "/refresh", {})).status, 200);
    const response = await compose(env, id);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).artifact.body.trim(), link.slice(0, link.indexOf("=")).trim() + link.slice(link.indexOf("=")));
  });

  test(entry + " round2: 500 duplicate labels allocate unique names without repeated suffix scans", async () => {
    const env = envOf();
    seed(env, "duplicates", Array.from({ length: 500 }, (_, i) => `trojan://p${i}@192.0.2.3:443#Same`));
    const response = await sub(env, "duplicates", "singbox");
    assert.equal(response.status, 200);
    const tags = (await response.json()).outbounds.map((o) => o.tag);
    assert.equal(new Set(tags).size, 500);
    assert.equal(tags[0], "Same"); assert.equal(tags[499], "Same (500)");
  });

  test(entry + " round2: empty snapshots and bare unauthenticated aliases never expose nodes", async () => {
    const env = envOf(); seed(env, "empty", []);
    for (const format of ["clash", "singbox", "base64", "links"]) {
      for (const machine of ["empty", "all"]) {
        const response = await sub(env, machine, format);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("vary"), "User-Agent");
        assert.equal(response.headers.get("x-unsupported-nodes"), null);
        if (machine === "all") assert.equal(response.headers.get("x-nodes"), "0");
      }
      // /sub/:token is the legacy aggregate alias, not a public machine path.
      for (const path of ["/sub/empty", "/sub/all"]) assert.equal((await call(env, path + "?format=" + format)).status, 401);
    }
  });
}

test("round2 private cache: frozen scalar records, canonical empty aliases, LRU and memory bounds", async () => {
  const { cachedParseLink, namedLink, LINK_PARSE_CACHE } = await fresh();
  const original = cachedParseLink(GOOD);
  assert.ok(Object.isFrozen(original));
  assert.throws(() => { original.password = "poison"; }, TypeError);
  assert.equal(cachedParseLink(GOOD).password, "pw");
  const empty = namedLink(GOOD, "");
  assert.equal(cachedParseLink(empty).name, "TROJAN-192.0.2.8");
  const first = "trojan://pw@192.0.2.3:443#Evict";
  cachedParseLink(first);
  for (let i = 0; i < 2600; i++) {
    cachedParseLink(GOOD);
    cachedParseLink(`trojan://p${i}@192.0.2.4:443#${"x".repeat(i % 2 ? 16 : 500)}`);
  }
  assert.ok(LINK_PARSE_CACHE.has(GOOD), "hot entries must survive insertion churn");
  assert.equal(LINK_PARSE_CACHE.has(first), false);
  assert.ok(LINK_PARSE_CACHE.size <= 2048);
  assert.ok([...LINK_PARSE_CACHE.keys()].reduce((sum, key) => sum + key.length, 0) <= 512 * 1024);
  const size = LINK_PARSE_CACHE.size;
  cachedParseLink("otter://" + "x".repeat(8193));
  assert.equal(LINK_PARSE_CACHE.size, size, "oversized links cannot enter the cache");
  for (const record of LINK_PARSE_CACHE.values()) if (record) assert.ok(Object.isFrozen(record));
});

test("round2 normalization: bounded concurrent IDs retain SHA-256 bytes, order and deduplication", async () => {
  const { normalizeNodes } = await fresh();
  const links = Array.from({ length: 500 }, (_, i) => `trojan://p${i}@192.0.2.9:443#${i}`);
  const nodes = await normalizeNodes([...links, links[0]], []);
  assert.equal(nodes.length, 500);
  for (const [i, node] of nodes.entries()) {
    assert.equal(node.order, i);
    assert.equal(node.id, createHash("sha256").update(links[i]).digest("hex").slice(0, 16));
  }
});
