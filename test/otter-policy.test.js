import assert from "node:assert/strict";
import test from "node:test";
import source from "../src/index.js";
import bundled from "../worker.single.js";

const ADMIN = "otter-policy-admin";
const READ = "otter-policy-reader";
const ORDINARY = "trojan://policy-password@192.0.2.51:443?sni=tls.example#Ordinary";
const PAYLOAD = Buffer.from(JSON.stringify({ server: "192.0.2.52:443", server_name: "invite.example", token: "policy-invite", certificate: "fixture" })).toString("base64url");
const OTTER = "otter://" + PAYLOAD + "#invite.example";
const NAMED_OTTER = "otter://" + PAYLOAD + "#POLICY-otter";
const b64 = (text) => Buffer.from(text, "utf8").toString("base64");
const unb64 = (text) => Buffer.from(text, "base64").toString("utf8");
const EMPTY_CLASH = "mode: direct\nproxies: []\nrules:\n  - MATCH,DIRECT\n";

class KV {
  constructor() { this.map = new Map(); this.gets = []; this.puts = 0; this.deletes = 0; this.lists = 0; }
  async get(key, options = {}) {
    this.gets.push(key);
    const value = this.map.get(key);
    return value === undefined ? null : options.type === "json" ? JSON.parse(value) : value;
  }
  async put(key, value) { this.puts++; this.map.set(key, String(value)); }
  async delete(key) { this.deletes++; this.map.delete(key); }
  async list({ prefix = "" } = {}) {
    this.lists++;
    return { keys: [...this.map.keys()].filter((key) => key.startsWith(prefix)).sort().map((name) => ({ name })), list_complete: true };
  }
}
function makeEnv(only = false) {
  const env = { SUBS: new KV(), ADMIN_TOKEN: ADMIN, READ_TOKEN: READ, ENABLE_V2: "1", ALLOW_LEGACY_TOKEN: "0" };
  env.SUBS.map.set("report:policy", JSON.stringify({ content: b64((only ? [OTTER] : [ORDINARY, OTTER]).join("\n")), updated_at: "fixture-time" }));
  return env;
}
const paths = ["/sub/policy/" + READ, "/sub/all/" + READ, "/sub/" + READ];
const ottoUas = [
  "OTTO/0.1.1 (clash-meta)", "OTTO/1.0", "OTTO/0.2.0", "OTTO X/0.1.2", "OTTO-X/1.0", "OTTO_X/1.0", "OTTO", "OTTO X", "otto", " OTTO  X/0.2.0 ",
  "otto/0.2.0", "oTtO x/0.3.0", "Fetcher/1.0 OTTO-X/1.0 (Windows)", "Fetcher (OTTO/0.1.1)",
];
// Explicit expected auto formats keep these assertions independent of worker internals.
const otherUas = [
  ["ClashMeta", "clash"], ["mihomo/1.19.34", "clash"], ["Clash Verge/2.0", "clash"],
  ["sing-box/1.14.0", "singbox"], ["v2rayN/7.0", "base64"], ["Shadowrocket", "base64"],
  ["Surge", "base64"], ["Stash", "base64"], ["curl/8.0", "base64"], ["", "base64"],
  ["BottomClient/1.0", "base64"], ["GrottoProxy/2.0", "base64"], ["Risotto/1.0", "base64"],
  ["ottobar/1.0", "base64"], ["lottery/1.0", "base64"], ["botto/1.0", "base64"],
  ["bottom", "base64"], ["grotto", "base64"], ["risotto", "base64"],
  ["Not-OTTO/1.0", "base64"], ["Not_OTTO/1.0", "base64"], ["OTTO_XYZ/1.0", "base64"],
  ["my-otto/1.0", "base64"], ["foo_otto/1.0", "base64"], ["otto-proxy/1.0", "base64"], ["Grotto/1.0", "base64"],
  ["OTTO-Xray/1.0", "base64"], ["Other/OTTO", "base64"], ["OTTOClient/1.0", "base64"],
];

async function verifySubscription(response, format, include, only, context) {
  assert.equal(response.headers.get("vary"), "User-Agent", context);
  assert.equal(response.headers.get("cache-control"), "no-store, max-age=0", context);
  const hasOtter = include && format !== "singbox";
  assert.equal(response.headers.get("x-unsupported-nodes"), hasOtter ? null : "1", context);
  const body = await response.text();
  if (only && format === "singbox") {
    assert.equal(response.status, 501, context);
    assert.equal(JSON.parse(body).error, "format cannot represent node", context);
    assert.equal(body.includes("otter://"), false, context);
    return;
  }
  assert.equal(response.status, 200, context);
  if (format === "clash") {
    assert.equal(response.headers.get("content-type"), "text/yaml; charset=utf-8", context);
    assert.equal(body.includes("x-otter: |\n  " + NAMED_OTTER), hasOtter, context);
    assert.equal(body.includes("otter://"), hasOtter, context);
    assert.equal(body.includes("type: otter"), false, context);
    assert.equal(body.includes("type: trojan"), !only, context);
    if (only && !hasOtter) assert.equal(body, EMPTY_CLASH, context);
  } else if (format === "singbox") {
    assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8", context);
    const outbounds = JSON.parse(body).outbounds;
    assert.deepEqual(outbounds.map((node) => node.type), ["trojan"], context);
    assert.equal(body.includes("otter://"), false, context);
  } else {
    const expected = [...(only ? [] : [ORDINARY]), ...(hasOtter ? [NAMED_OTTER] : [])];
    assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8", context);
    assert.equal(format === "base64" ? unb64(body) : body, expected.join("\n") + (format === "links" && expected.length ? "\n" : ""), context);
  }
}

for (const [entry, worker] of [["source", source], ["single", bundled]]) {
  const call = (env, path, ua = "", init = {}) => worker.fetch(new Request("https://policy.example" + path, {
    ...init, headers: { "user-agent": ua, ...init.headers },
  }), env);
  const jsonCall = (env, path, data, ua = "", method = "POST") => call(env, path, ua, {
    method, headers: { authorization: "Bearer " + ADMIN, "content-type": "application/json" }, body: JSON.stringify(data),
  });

  test(entry + " Otter policy: all UAs, formats, single/aggregate/legacy paths and Otter-only inputs", async () => {
    for (const only of [false, true]) {
      const env = makeEnv(only);
      for (const [ua, include, auto] of [...ottoUas.map((ua) => [ua, true, "clash"]), ...otherUas.map(([ua, format]) => [ua, false, format])]) {
        for (const format of ["clash", "singbox", "base64", "links", "auto"]) {
          for (const path of paths) {
            const query = format === "auto" ? "" : "?format=" + format;
            await verifySubscription(await call(env, path + query, ua), format === "auto" ? auto : format, include, only, `${entry}: ${ua || "no UA"} ${path}${query} only=${only}`);
          }
        }
      }
      assert.equal(env.SUBS.puts, 0, "subscription reads must not persist UA-filtered state");
      assert.equal(env.SUBS.deletes, 0);
    }
  });

  test(entry + " Otter policy: all explicit overrides take precedence in every format", async () => {
    const overrides = [["1", true], ["on", true], ["embed", true], ["true", true], ["0", false], ["off", false], ["false", false], ["none", false], ["EMBED", true], ["OFF", false], [" true ", true]];
    for (const only of [false, true]) {
      const env = makeEnv(only);
      for (const ua of ["OTTO/0.1.1 (clash-meta)", "curl/8.0", "BottomClient/1.0"]) {
        for (const [opt, include] of [...overrides, ["foo", ua.startsWith("OTTO/")], ["unknown", ua.startsWith("OTTO/")], ["", ua.startsWith("OTTO/")]]) {
          for (const format of ["clash", "singbox", "base64", "links", "auto"]) {
            for (const path of paths) {
              const query = "?" + (format === "auto" ? "" : "format=" + format + "&") + "otter=" + encodeURIComponent(opt);
              await verifySubscription(await call(env, path + query, ua), format === "auto" ? (ua.startsWith("OTTO/") ? "clash" : "base64") : format, include, only, `${entry}: ${ua} ${path}${query} only=${only}`);
            }
          }
        }
      }
    }
  });

  test(entry + " Otter policy: legacy format aliases cannot bypass the gate", async () => {
    const env = makeEnv();
    const aliases = [
      ["format=raw", "links"], ["format=text", "links"], ["format=LINKS", "links"],
      ["format=mihomo", "clash"], ["format=yaml", "clash"], ["clash", "clash"],
      ["format=sing-box", "singbox"], ["format=json", "singbox"], ["singbox", "singbox"], ["sing-box", "singbox"],
      ["format=b64", "base64"], ["format=uri", "base64"], ["format=v2rayn", "base64"], ["b64", "base64"], ["base64", "base64"],
    ];
    for (const [query, format] of aliases) {
      for (const path of paths) {
        await verifySubscription(await call(env, path + "?" + query, "curl/8.0"), format, false, false, query);
        await verifySubscription(await call(env, path + "?" + query, "OTTO-X/1.0"), format, true, false, query);
      }
    }
    await verifySubscription(await call(env, "/sub/%70olicy/" + READ + "?format=links", "curl/8.0"), "links", false, false, "encoded machine path");
  });

  test(entry + " Otter policy: filtering never removes admin nodes or changes manual overrides", async () => {
    const env = makeEnv();
    for (const ua of ["curl/8.0", "ClashMeta", "OTTO/0.1.1 (clash-meta)"]) {
      const response = await call(env, "/api/v1/nodes/policy?otter=off", ua, { headers: { authorization: "Bearer " + ADMIN } });
      assert.equal(response.status, 200);
      const { nodes } = await response.json();
      assert.equal(nodes.length, 2);
      assert.equal(nodes.find((node) => node.protocol === "otter").link, NAMED_OTTER);
    }
    const saved = await jsonCall(env, "/api/v1/nodes/policy?otter=0", { nodes: [{ link: OTTER, name: "自定义 Otter" }, { link: ORDINARY }] }, "curl/8.0", "PUT");
    assert.equal(saved.status, 200);
    const stored = env.SUBS.map.get("manual:policy");
    const subscribed = await call(env, paths[0] + "?format=links", "curl/8.0");
    assert.equal(await subscribed.text(), ORDINARY + "\n");
    assert.equal(env.SUBS.map.get("manual:policy"), stored);
    const visible = await call(env, paths[0] + "?format=links", "OTTO/0.1.1 (clash-meta)");
    assert.ok((await visible.text()).includes("#" + encodeURIComponent("自定义 Otter")));
    const ui = await call(env, "/ui");
    assert.match(await ui.text(), /Otter 仅支持 OTTO X/);
    const capabilities = await (await call(env, "/api/v1/capabilities")).json();
    assert.equal(capabilities.conversion.otter, "otto-ua-or-explicit-opt-in");
    assert.equal(capabilities.conversion.otter_formats.singbox, false);
  });

  test(entry + " Otter policy: v2 compose preserves UA, overrides, formats and immutable artifacts", async () => {
    for (const only of [false, true]) {
      const env = makeEnv(only);
      const created = await jsonCall(env, "/api/v2/sources", { name: "Policy", type: "machine", machine: "policy" });
      assert.equal(created.status, 201);
      const { source } = await created.json();
      for (const ua of ["OTTO/0.1.1 (clash-meta)", "curl/8.0", "Risotto/1.0"]) {
        for (const [query, include] of [["", ua.startsWith("OTTO/")], ["?otter=on", true], ["?otter=off", false], ["?otter=true", true], ["?otter=none", false]]) {
          for (const format of ["clash", "singbox", "base64", "links"]) {
            const response = await jsonCall(env, "/api/v2/compose" + query, { source_ids: [source.id], format, persist: true }, ua);
            const context = `v2 ${ua} ${query} ${format} only=${only}`;
            assert.equal(response.headers.get("vary"), "User-Agent", context);
            const result = await response.json();
            if (only && format === "singbox") {
              assert.equal(response.status, 501, context);
              assert.equal(result.error, "format cannot represent node", context);
              assert.equal(result.artifact, undefined, context);
              continue;
            }
            assert.equal(response.status, 200, context);
            const { artifact } = result;
            assert.equal(artifact.unsupported_nodes, include && format !== "singbox" ? 0 : 1, context);
            await verifySubscription(new Response(artifact.body, { headers: {
              "content-type": artifact.content_type, "cache-control": "no-store, max-age=0", vary: "User-Agent",
              ...(artifact.unsupported_nodes ? { "x-unsupported-nodes": String(artifact.unsupported_nodes) } : {}),
            } }), format, include, only, context);
            const download = await call(env, "/api/v2/artifacts/" + artifact.id, "curl/8.0", { headers: { authorization: "Bearer " + ADMIN } });
            assert.equal(await download.text(), artifact.body, "saved admin artifacts remain immutable snapshots, not renegotiated subscriptions");
            assert.equal(download.headers.get("x-artifact-hash"), artifact.hash);
          }
        }
      }
    }
  });

  test(entry + " Otter policy: gated invitations do not hide genuine conversion failures", async () => {
    const env = makeEnv();
    const xhttp = "vless://11111111-2222-3333-4444-555555555555@192.0.2.53:443?security=tls&type=xhttp#XHTTP";
    env.SUBS.map.set("report:policy", JSON.stringify({ content: b64(OTTER + "\n" + xhttp) }));
    for (const path of paths) {
      for (const [ua, query] of [["curl/8.0", ""], ["OTTO/0.1.1 (clash-meta)", "&otter=off"]]) {
        const response = await call(env, path + "?format=clash" + query, ua);
        assert.equal(response.status, 501);
        assert.equal(response.headers.get("x-unsupported-nodes"), "2");
        assert.deepEqual((await response.json()).nodes, ["XHTTP"], "policy omissions are not conversion errors");
      }
      const otto = await call(env, path + "?format=clash", "OTTO/0.1.1 (clash-meta)");
      assert.equal(otto.status, 200, "an embedded invitation is usable by OTTO X even without native proxies");
      assert.equal(otto.headers.get("x-unsupported-nodes"), "1");
      assert.ok((await otto.text()).includes(NAMED_OTTER));
      const singbox = await call(env, path + "?format=singbox&otter=1", "OTTO/0.1.1 (clash-meta)");
      assert.equal(singbox.status, 501);
      assert.equal(singbox.headers.get("x-unsupported-nodes"), "2");
    }
  });

  test(entry + " Otter performance: fragment renaming reuses invitation parsing; machine compose avoids IDs and duplicate KV reads", async (t) => {
    const env = makeEnv();
    const payload = Buffer.from(JSON.stringify({ server: "192.0.2.99:443", server_name: "perf.example", token: entry + "-unique-perf" })).toString("base64url");
    env.SUBS.map.set("report:policy", JSON.stringify({ content: b64(ORDINARY + "\notter://" + payload + "#perf.example") }));
    const originalAtob = globalThis.atob;
    let inviteDecodes = 0;
    t.mock.method(globalThis, "atob", (text) => {
      if (text.replace(/=+$/, "") === payload.replace(/-/g, "+").replace(/_/g, "/")) inviteDecodes++;
      return originalAtob(text);
    });
    for (const path of paths) {
      for (const format of ["clash", "singbox", "links", "base64"]) {
        const response = await call(env, path + "?format=" + format, "OTTO/0.1.1 (clash-meta)");
        assert.equal(response.status, 200);
        await response.text();
      }
    }
    assert.equal(inviteDecodes, 1, "normalization, naming and structured converters must share the decoded invitation");
    const created = await jsonCall(env, "/api/v2/sources", { name: "Machine", type: "machine", machine: "policy" });
    const { source } = await created.json();
    env.SUBS.gets = [];
    const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
    let hashes = 0;
    t.mock.method(crypto.subtle, "digest", (...args) => { hashes++; return originalDigest(...args); });
    const response = await jsonCall(env, "/api/v2/compose", { source_ids: [source.id], format: "clash" }, "OTTO/0.1.1 (clash-meta)");
    assert.equal(response.status, 200);
    assert.equal(hashes, 1, "only the artifact body is hashed; machine node IDs are not used by composition");
    assert.deepEqual(env.SUBS.gets.sort(), ["manual:policy", "report:policy", "sw2:source:" + source.id].sort());
    assert.equal(env.SUBS.deletes, 0);
  });
}
