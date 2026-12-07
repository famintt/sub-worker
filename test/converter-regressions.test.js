import assert from "node:assert/strict";
import test from "node:test";
import source from "../src/index.js";
import bundled from "../worker.single.js";

const ADMIN = "converter-admin";
const READ = "converter-reader";
const UUID = "11111111-2222-3333-4444-555555555555";
const GOOD = "trojan://pw@192.0.2.1:443?sni=tls.example#Good";
const b64 = (text) => Buffer.from(text).toString("base64");
const vmess = (config, encoding = "base64") => "vmess://" + Buffer.from(JSON.stringify(config)).toString(encoding);
const config = { v: "2", ps: "同名 VMess", add: "[2001:db8::9]", port: "443", id: UUID, aid: "0", net: "ws", path: "/ws", host: "cdn.example", tls: "tls", sni: "tls.example" };
class KV {
  constructor() { this.map = new Map(); }
  async get(key, options = {}) { const value = this.map.get(key); return value === undefined ? null : options.type === "json" ? JSON.parse(value) : value; }
  async put(key, value) { this.map.set(key, String(value)); }
  async delete(key) { this.map.delete(key); }
  async list() { return { keys: [...this.map.keys()].map((name) => ({ name })), list_complete: true }; }
}
const makeEnv = () => ({ SUBS: new KV(), ADMIN_TOKEN: ADMIN, READ_TOKEN: READ, ENABLE_V2: "1" });
function seed(env, machine, links) { env.SUBS.map.set("report:" + machine, JSON.stringify({ content: b64(links.join("\n")), updated_at: "fixture" })); }

for (const [entry, worker] of [["source", source], ["single", bundled]]) {
  const call = (env, path, data, method = "GET", ua = "") => worker.fetch(new Request("https://converter.example" + path, {
    method, headers: { authorization: "Bearer " + ADMIN, "content-type": "application/json", "user-agent": ua },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  }), env);
  const sub = (env, machine, format, ua = "") => call(env, "/sub/" + machine + "/" + READ + "?format=" + format, undefined, "GET", ua);

  test(entry + " converter regressions: VMess handles case, URL-safe payloads, fragments and IPv6", async () => {
    const env = makeEnv();
    // Repetition exercises every byte alignment of the URL-safe alphabet.
    const settings = { ...config, ps: "节点 🿿🿿🿿" };
    const link = vmess(settings, "base64url").replace("vmess://", "VMESS://") + "#external-label";
    assert.match(link.slice(8).split("#")[0], /[-_]/, "fixture must exercise the URL-safe alphabet");
    seed(env, "vm", [link]);
    const admin = await (await call(env, "/api/v1/nodes/vm")).json();
    assert.equal(admin.nodes.length, 1);
    assert.equal(admin.nodes[0].name, settings.ps, "VMess names come from ps, not the optional outer fragment");
    const response = await sub(env, "vm", "singbox");
    assert.equal(response.status, 200);
    const outbound = (await response.json()).outbounds[0];
    assert.equal(outbound.server, "2001:db8::9");
    assert.equal(outbound.transport.path, "/ws");
    assert.equal(outbound.tag, settings.ps);
    const created = await call(env, "/api/v2/sources", { name: "VMess", type: "inline", nodes: [link] }, "POST");
    assert.equal(created.status, 201);
    const { source } = await created.json();
    const composed = await call(env, "/api/v2/compose", { source_ids: [source.id], format: "base64", operators: [{ type: "rename", prefix: "新-" }] }, "POST");
    assert.equal(composed.status, 200);
    const renamed = Buffer.from((await composed.json()).artifact.body, "base64").toString();
    assert.deepEqual(JSON.parse(Buffer.from(renamed.slice(8), "base64").toString()), { ...settings, ps: "新-" + settings.ps });
  });

  test(entry + " converter regressions: aggregate VMess renames ps rather than appending a broken fragment", async () => {
    const env = makeEnv();
    const link = vmess(config);
    seed(env, "aa", [link]);
    seed(env, "bb", [link]);
    env.SUBS.map.set("meta:machine_order", JSON.stringify(["aa", "bb"]));
    const raw = await (await call(env, "/sub/all/" + READ + "?format=base64")).text();
    const configs = Buffer.from(raw, "base64").toString().split("\n").map((line) => JSON.parse(Buffer.from(line.slice(8), "base64").toString()));
    assert.deepEqual(configs.map((node) => node.ps), ["AA-" + config.ps, "BB-" + config.ps]);
    for (const node of configs) assert.deepEqual({ ...node, ps: config.ps }, config);
    const singbox = await call(env, "/sub/" + READ + "?format=singbox");
    assert.equal(singbox.status, 200);
    assert.deepEqual((await singbox.json()).outbounds.map((node) => node.tag), configs.map((node) => node.ps));
  });

  test(entry + " converter regressions: invalid VMess ports cannot enter normalized node data", async () => {
    const env = makeEnv();
    for (const port of [0, -1, 65536, 1.5, "bad", ""]) {
      const link = vmess({ ...config, port });
      const result = await call(env, "/api/v1/nodes/ports", { nodes: [{ link }] }, "PUT");
      assert.equal(result.status, 400, "port=" + JSON.stringify(port));
      const v2 = await call(env, "/api/v2/sources", { name: "Bad port", type: "inline", nodes: [link] }, "POST");
      assert.equal(v2.status, 422, "port=" + JSON.stringify(port));
    }
    for (const port of [1, 65535]) {
      seed(env, "ports", [vmess({ ...config, port })]);
      assert.equal((await sub(env, "ports", "singbox")).status, 200);
    }
  });

  test(entry + " converter regressions: unsupported transports and incomplete Reality never degrade to TCP/TLS", async () => {
    const env = makeEnv();
    const vless = "vless://" + UUID + "@192.0.2.3:443?security=tls&type=";
    const links = [
      ...["xhttp", "xhttp-reality", "quic", "http", "unknown"].map((network) => vless + network + "#Unsupported"),
      ...["xhttp", "quic", "h2", "unknown"].map((net) => vmess({ ...config, net })),
      "vless://" + UUID + "@192.0.2.3:443?security=reality&type=tcp#MissingPublicKey",
    ];
    for (const link of links) {
      seed(env, "transport", [link]);
      assert.equal(Buffer.from(await (await sub(env, "transport", "base64")).text(), "base64").toString(), link);
      for (const format of ["clash", "singbox"]) {
        const response = await sub(env, "transport", format);
        assert.equal(response.status, 501, `${format}: ${link}`);
        assert.equal(response.headers.get("x-unsupported-nodes"), "1");
        assert.equal(response.headers.get("vary"), "User-Agent");
        assert.equal(response.headers.get("x-machine"), "transport", "formatter errors retain subscription headers");
      }
      seed(env, "transport", [link, GOOD]);
      for (const format of ["clash", "singbox"]) {
        const response = await sub(env, "transport", format);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("x-unsupported-nodes"), "1");
      }
    }
  });

  test(entry + " converter regressions: TUIC parameters survive both structured formats", async () => {
    const env = makeEnv();
    seed(env, "tuic", ["tuic://" + UUID + ":pw@192.0.2.4:443?congestion_control=cubic&udp_relay_mode=quic#TUIC"]);
    const clash = await (await sub(env, "tuic", "clash")).text();
    assert.match(clash, /congestion-controller: "cubic"/);
    assert.match(clash, /udp-relay-mode: "quic"/);
    const outbound = (await (await sub(env, "tuic", "singbox")).json()).outbounds[0];
    assert.equal(outbound.congestion_control, "cubic");
    assert.equal(outbound.udp_relay_mode, "quic");
  });

  test(entry + " converter regressions: Clash proxy names cannot collide with groups or built-ins", async () => {
    const env = makeEnv();
    const labels = ["PROXY", "自动选择", "DIRECT", "REJECT", "GLOBAL", "PROXY (2)"];
    seed(env, "names", labels.map((label, i) => `trojan://pw${i}@192.0.2.5:443#${encodeURIComponent(label)}`));
    const clash = await (await sub(env, "names", "clash")).text();
    const proxies = clash.split("proxy-groups:")[0];
    const names = [...proxies.matchAll(/^  - name: (.+)$/gm)].map((match) => JSON.parse(match[1]));
    assert.equal(names.length, labels.length);
    assert.equal(new Set(names).size, labels.length);
    assert.equal(names.some((name) => labels.slice(0, 5).includes(name)), false);
    for (const name of names) assert.ok(clash.includes("      - " + JSON.stringify(name)));
  });

  test(entry + " converter regressions: Shadowsocks UTF-8/base64url passwords are not decoded twice", async () => {
    const env = makeEnv();
    const password = "密码%20with%25-percent 🿿";
    const user = Buffer.from("aes-128-gcm:" + password).toString("base64url");
    assert.match(user, /[-_]/, "fixture must exercise the URL-safe alphabet");
    seed(env, "ss", ["ss://" + user + "@192.0.2.6:443#SS"]);
    const response = await sub(env, "ss", "singbox");
    assert.equal(response.status, 200);
    assert.equal((await response.json()).outbounds[0].password, password);
    assert.ok((await (await sub(env, "ss", "clash")).text()).includes("password: " + JSON.stringify(password)));
  });

  test(entry + " converter regressions: control characters cannot inject Otter YAML or raw subscription lines", async () => {
    const env = makeEnv();
    for (const control of ["\r", "\t", "\u0000", "\u007f"]) {
      const link = "otter://opaque" + control + "proxies: []#Unsafe";
      const saved = await call(env, "/api/v1/nodes/unsafe", { nodes: [{ link }] }, "PUT");
      assert.equal(saved.status, 400);
      seed(env, "unsafe", [link, GOOD]);
      const admin = await (await call(env, "/api/v1/nodes/unsafe")).json();
      assert.deepEqual(admin.nodes.map((node) => node.link), [GOOD]);
      for (const format of ["clash", "singbox", "base64", "links"]) {
        const response = await sub(env, "unsafe", format, "OTTO/0.1.1 (clash-meta)");
        assert.equal(response.status, 200);
        const body = await response.text();
        assert.equal((format === "base64" ? Buffer.from(body, "base64").toString() : body).includes("otter://"), false);
      }
    }
  });

  test(entry + " converter regressions: UTF-8 Otter invitation server names keep machine naming consistent", async () => {
    const env = makeEnv();
    const serverName = "节点.example";
    const payload = Buffer.from(JSON.stringify({ server: "192.0.2.7:443", server_name: serverName })).toString("base64url");
    seed(env, "unicode", ["otter://" + payload + "#" + encodeURIComponent(serverName)]);
    const admin = await (await call(env, "/api/v1/nodes/unicode")).json();
    assert.equal(admin.nodes[0].name, "UNICODE-otter");
    const response = await sub(env, "unicode", "links", "OTTO/0.1.1 (clash-meta)");
    assert.equal((await response.text()).trim(), "otter://" + payload + "#UNICODE-otter");
  });
}
