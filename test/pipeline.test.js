import assert from "node:assert/strict";
import test from "node:test";

import { applyPipeline, PipelineError } from "../src/pipeline.js";

function node(id, name = "node", protocol = "vless", extra = {}) {
  return { id, name, protocol, link: "vless://" + id + "#original", order: 99,
    origin: { source: "source-a", index: id }, ...extra };
}

function rejects(nodes, operators, code) {
  assert.throws(() => applyPipeline(nodes, operators), (error) => {
    assert.ok(error instanceof PipelineError);
    assert.equal(error.status, 422);
    assert.equal(error.code, code);
    return true;
  });
}

function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

test("PipelineError exposes a code, default message and HTTP status", () => {
  const error = new PipelineError("invalid_operator", "bad operator");
  assert.ok(error instanceof Error);
  assert.equal(error.name, "PipelineError");
  assert.equal(error.message, "bad operator");
  assert.equal(error.code, "invalid_operator");
  assert.equal(error.status, 422);
  assert.equal(new PipelineError("example").message, "example");
});

test("operators compose in declaration order and retain the first current duplicate", () => {
  const nodes = [node("a", "HK.1"), node("b", "HK.2", "trojan"),
    node("c", "SG.1"), node("d", "HK.1")];
  const out = applyPipeline(nodes, [
    { type: "filter", field: "name", mode: "include", values: ["HK"] },
    { type: "rename", prefix: "[", suffix: "]", replace: { from: ".", to: "-" } },
    { type: "sort", by: "name", descending: true },
    { type: "dedupe", by: "name" },
  ]);
  assert.deepEqual(out.map(({ id, name, order }) => ({ id, name, order })), [
    { id: "b", name: "[HK-2]", order: 0 }, { id: "a", name: "[HK-1]", order: 1 },
  ]);
  for (const item of out) {
    const source = nodes.find(({ id }) => id === item.id);
    assert.equal(item.link, source.link);
    assert.deepEqual(item.origin, source.origin);
  }

  const duplicateNames = [node("a", "A"), node("b", "B")];
  const rename = { type: "rename", replace: { from: "B", to: "A" } };
  const dedupe = { type: "dedupe", by: "name" };
  assert.equal(applyPipeline(duplicateNames, [rename, dedupe]).length, 1);
  assert.equal(applyPipeline(duplicateNames, [dedupe, rename]).length, 2);
});

test("name filtering uses case-sensitive literal Unicode substrings and OR values", () => {
  const nodes = [node("a", "香港🇭🇰.*"), node("b", "香港 hk"),
    node("c", "Hong Kong HK"), node("d", "香港 HK"), node("e", "e\u0301")];
  const filter = (values, mode = "include") => applyPipeline(nodes,
    [{ type: "filter", field: "name", mode, values }]).map(({ id }) => id);
  assert.deepEqual(filter(["🇭🇰", "HK"]), ["a", "c", "d"]);
  assert.deepEqual(filter(["hk"]), ["b"]);
  assert.deepEqual(filter([".*"]), ["a"]);
  assert.deepEqual(filter(["香港"], "exclude"), ["c", "e"]);
  assert.deepEqual(filter(["é"]), []);
  assert.deepEqual(filter([]), []);
  assert.deepEqual(filter([], "exclude"), ["a", "b", "c", "d", "e"]);
  assert.equal(filter([""]).length, nodes.length);
});

test("protocol filtering requires exact, case-sensitive equality", () => {
  const nodes = [node("a", "x", "vless"), node("b", "x", "VLESS"),
    node("c", "x", "vless-extra"), node("d", "x", "trojan")];
  assert.deepEqual(applyPipeline(nodes, [{ type: "filter", field: "protocol",
    mode: "include", values: ["vless", "trojan"] }]).map(({ id }) => id), ["a", "d"]);
  assert.deepEqual(applyPipeline(nodes, [{ type: "filter", field: "protocol",
    mode: "exclude", values: ["vless"] }]).map(({ id }) => id), ["b", "c", "d"]);
});

test("rename replaces all literal occurrences before affixes without special replacement syntax", () => {
  const source = node("a", ".*香港.*香港.*");
  const [out] = applyPipeline([source], [{ type: "rename", prefix: ".*", suffix: "🇭🇰",
    replace: { from: ".*", to: "$&$1$'" } }]);
  assert.equal(out.name, ".*$&$1$'香港$&$1$'香港$&$1$'🇭🇰");
  assert.equal(out.link, source.link);
  assert.equal(applyPipeline([node("a", "aaaaa")], [{ type: "rename",
    replace: { from: "aa", to: "b" } }])[0].name, "bba");
  assert.equal(applyPipeline([node("a", "🇭🇰香港🇭🇰")], [{ type: "rename",
    replace: { from: "🇭🇰", to: "" } }])[0].name, "香港");
  assert.equal(applyPipeline([source], [{ type: "rename", prefix: "", suffix: "" }])[0].name, source.name);
  assert.equal(applyPipeline([source], [{ type: "rename" }])[0].name, source.name);
});

test("sort is stable in either direction and independent of locale or input order fields", () => {
  const nodes = [node("a", "same", "vless"), node("b", "Z", "trojan"),
    node("c", "same", "vless"), node("d", "a", "trojan"), node("e", "A", "VLESS")];
  const ids = (by, descending = false) => applyPipeline(nodes,
    [{ type: "sort", by, descending }]).map(({ id }) => id);
  assert.deepEqual(ids("name"), ["e", "b", "d", "a", "c"]);
  assert.deepEqual(ids("name", true), ["a", "c", "d", "b", "e"]);
  assert.deepEqual(ids("protocol"), ["e", "b", "d", "a", "c"]);
  assert.deepEqual(ids("protocol", true), ["a", "c", "b", "d", "e"]);
  const multi = applyPipeline(nodes, [{ type: "sort", by: "name", descending: true },
    { type: "sort", by: "protocol" }]);
  assert.deepEqual(multi.map(({ id }) => id), ["e", "d", "b", "a", "c"]);
});

test("dedupe uses exact link/name values and retains the first full node", () => {
  const nodes = [node("a", "HK"), node("b", "hk", "trojan", { link: "duplicate" }),
    node("c", "HK", "vless", { link: "duplicate" }), node("d", "HK ")];
  assert.deepEqual(applyPipeline(nodes, [{ type: "dedupe", by: "link" }])
    .map(({ id }) => id), ["a", "b", "d"]);
  assert.deepEqual(applyPipeline(nodes, [{ type: "dedupe", by: "name" }])
    .map(({ id }) => id), ["a", "b", "d"]);
  assert.deepEqual(applyPipeline(nodes, [{ type: "sort", by: "name" },
    { type: "dedupe", by: "link" }]).map(({ id }) => id), ["a", "c", "d"]);
});

test("default/empty pipelines return independent nodes, preserve metadata, and reindex order", () => {
  const nodes = freeze([node("a", "香港", "vless", { metadata: { tags: ["one"] }, enabled: false }),
    node("b", "Tokyo", "trojan", { region: "JP", weight: 0 })]);
  const out = applyPipeline(nodes);
  assert.notStrictEqual(out, nodes);
  assert.deepEqual(out.map(({ order }) => order), [0, 1]);
  for (let i = 0; i < nodes.length; i++) {
    assert.notStrictEqual(out[i], nodes[i]);
    assert.notStrictEqual(out[i].origin, nodes[i].origin);
    assert.deepEqual({ ...out[i], order: nodes[i].order }, nodes[i]);
  }
  out[0].origin.source = "changed";
  out[0].metadata.tags.push("two");
  assert.equal(nodes[0].origin.source, "source-a");
  assert.deepEqual(nodes[0].metadata.tags, ["one"]);
  assert.deepEqual(applyPipeline([]), []);
});

test("all operations leave deeply frozen inputs and operator configuration unchanged", () => {
  const nodes = freeze([node("a", "B"), node("b", "A"), node("c", "A")]);
  const operators = freeze([{ type: "filter", field: "protocol", mode: "include", values: ["vless"] },
    { type: "rename", prefix: "x", replace: { from: "A", to: "C" } },
    { type: "sort", by: "name", descending: true }, { type: "dedupe", by: "name" }]);
  const snapshot = structuredClone({ nodes, operators });
  assert.deepEqual(applyPipeline(nodes, operators).map(({ id }) => id), ["b", "a"]);
  assert.deepEqual({ nodes, operators }, snapshot);
  rejects(nodes, [{ type: "rename", prefix: "x".repeat(256) }], "name_too_long");
  assert.deepEqual(nodes, snapshot.nodes);
});

test("node and operator count limits accept boundaries and reject excess before filtering", () => {
  const nodes = Array.from({ length: 500 }, (_, i) => node(String(i)));
  const operators = Array.from({ length: 32 }, () => ({ type: "rename" }));
  assert.equal(applyPipeline(nodes, operators).length, 500);
  rejects([...nodes, node("extra")], [{ type: "filter", field: "name", mode: "include", values: [] }], "pipeline_limit");
  rejects([], [...operators, { type: "rename" }], "pipeline_limit");
});

test("names accept 256 UTF-16 units and reject overflow from input or any rename step", () => {
  assert.equal(applyPipeline([node("a", "中".repeat(256))])[0].name.length, 256);
  assert.equal(applyPipeline([node("a", "😀".repeat(128))])[0].name.length, 256);
  rejects([node("a", "中".repeat(257))], [], "name_too_long");
  rejects([node("a", "😀".repeat(129))], [], "name_too_long");
  assert.equal(applyPipeline([node("a", "a")], [{ type: "rename", prefix: "x".repeat(254), suffix: "y" }])[0].name.length, 256);
  rejects([node("a", "a")], [{ type: "rename", suffix: "x".repeat(256) }], "name_too_long");
  rejects([node("a", "aa")], [{ type: "rename", replace: { from: "a", to: "x".repeat(129) } }], "name_too_long");
  assert.equal(applyPipeline([node("a", "a")], [{ type: "rename",
    replace: { from: "missing", to: "x".repeat(10000) } }])[0].name, "a");
  assert.equal(applyPipeline([node("a", "a".repeat(256))], [{ type: "rename",
    replace: { from: "aa", to: "" }, prefix: "中".repeat(256) }])[0].name.length, 256);
  rejects([node("a", "a")], [{ type: "rename", prefix: "x".repeat(256) },
    { type: "rename", replace: { from: "x", to: "" } }], "name_too_long");
});

test("invalid node shapes and field types produce PipelineError instead of coercion", () => {
  for (const value of [undefined, null, {}, "nodes", 0, true, new Set()]) rejects(value, [], "invalid_nodes");
  for (const value of [null, [], "node", 1, new Date(), new Array(1)]) rejects([value], [], "invalid_nodes");
  rejects(new Array(1), [], "invalid_nodes");
  for (const field of ["name", "protocol", "link"]) {
    for (const value of [undefined, null, 2, false, {}, [], new String("x")]) {
      rejects([{ ...node("a"), [field]: value }], [], "invalid_nodes");
    }
    const missing = node("a");
    delete missing[field];
    rejects([missing], [], "invalid_nodes");
  }
  rejects([node("a", "x", "vless", { script() { throw new Error("must not execute"); } })], [], "invalid_nodes");
});

test("invalid operator containers, types and unknown fields are rejected even with zero nodes", () => {
  for (const value of [null, {}, "operators", 0, true]) rejects([], value, "invalid_operator");
  for (const value of [null, [], "rename", 7, {}, new Date(), { type: "script", code: "1+1" },
    { type: "Rename" }, { type: 1 }, { type: "rename", unexpected: true },
    { type: "sort", by: "name", extra: false }, { type: "dedupe", by: "name", mode: "first" },
    { type: "filter", field: "name", mode: "include", values: [], regex: true }]) {
    rejects([], [value], "invalid_operator");
  }
  rejects([], new Array(1), "invalid_operator");
  rejects([], [{ type: "rename", [Symbol("hidden")]: true }], "invalid_operator");
  rejects([], [JSON.parse('{"type":"rename","__proto__":{"polluted":true}}')], "invalid_operator");
});

test("filter enforces required enums and string arrays", () => {
  const valid = { type: "filter", field: "name", mode: "include", values: ["x"] };
  for (const field of ["field", "mode", "values"]) {
    const missing = { ...valid };
    delete missing[field];
    rejects([], [missing], "invalid_operator");
  }
  for (const field of ["link", "Name", null, 0]) rejects([], [{ ...valid, field }], "invalid_operator");
  for (const mode of ["INCLUDE", "match", null, false]) rejects([], [{ ...valid, mode }], "invalid_operator");
  for (const values of ["x", null, {}, ["x", 0], [false], [null], [new String("x")], new Array(1)]) {
    rejects([], [{ ...valid, values }], "invalid_operator");
  }
});

test("rename enforces literal string fields and a nonempty from", () => {
  for (const key of ["prefix", "suffix"]) {
    for (const value of [undefined, null, 1, false, {}, []]) rejects([], [{ type: "rename", [key]: value }], "invalid_operator");
  }
  for (const replace of [undefined, null, "a", [], {}, { from: "x" }, { to: "y" },
    { from: "", to: "y" }, { from: /x/, to: "y" }, { from: "x", to: 1 },
    { from: "x", to: "y", flags: "g" }]) rejects([], [{ type: "rename", replace }], "invalid_operator");
});

test("sort and dedupe reject invalid fields and boolean coercion", () => {
  for (const by of [undefined, "link", "Name", null, false, 1]) rejects([], [{ type: "sort", by }], "invalid_operator");
  for (const descending of [undefined, null, "false", 0, 1, []]) {
    rejects([], [{ type: "sort", by: "name", descending }], "invalid_operator");
  }
  for (const by of [undefined, "protocol", "Name", null, false, 1]) rejects([], [{ type: "dedupe", by }], "invalid_operator");
});

test("validation never executes operator/node accessors or supplied scripts", () => {
  let calls = 0;
  const operator = { get type() { calls++; return "rename"; } };
  rejects([], [operator], "invalid_operator");
  const item = node("a");
  Object.defineProperty(item, "name", { get() { calls++; return "changed"; } });
  rejects([item], [], "invalid_nodes");
  rejects([], [{ type: "script", script() { calls++; } }], "invalid_operator");
  rejects([node("a", "x", "vless", { metadata: { get value() { calls++; return 1; } } })], [], "invalid_nodes");
  const operators = [{ type: "rename" }];
  operators[Symbol.iterator] = function* () { calls++; yield { type: "rename" }; };
  rejects([], operators, "invalid_operator");
  const values = ["x"];
  Object.defineProperty(values, "0", { get() { calls++; return "x"; }, enumerable: true });
  rejects([], [{ type: "filter", field: "name", mode: "include", values }], "invalid_operator");
  const hidden = node("a");
  Object.defineProperty(hidden, "name", { value: "x", enumerable: false });
  rejects([hidden], [], "invalid_nodes");
  assert.equal(calls, 0);
});

test("later invalid operators are checked after a filter that would empty the pipeline", () => {
  rejects([node("a")], [{ type: "filter", field: "name", mode: "include", values: [] },
    { type: "rename", replace: { from: "", to: "x" } }], "invalid_operator");
});

test("large exact-protocol filters preserve duplicate-value semantics and stable sorting", () => {
  const nodes = Array.from({ length: 500 }, (_, i) => node(String(i), i % 2 ? "Same" : "Other", i % 3 ? "trojan" : "vless"));
  const values = [...Array.from({ length: 10000 }, (_, i) => "missing-" + i), "trojan", "trojan", "Trojan"];
  const operators = freeze([{ type: "filter", field: "protocol", mode: "include", values }, { type: "sort", by: "name", descending: true }]);
  const out = applyPipeline(nodes, operators);
  const expected = nodes.filter((item) => item.protocol === "trojan").sort((a, b) => a.name < b.name ? 1 : a.name > b.name ? -1 : 0);
  assert.deepEqual(out.map((item) => item.id), expected.map((item) => item.id));
  assert.deepEqual(out.map((item) => item.order), out.map((_, i) => i));
  assert.equal(values.length, 10003);
});
