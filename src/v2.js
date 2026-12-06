import { applyPipeline, PipelineError } from "./pipeline.js";
import { fetchRemoteSubscription, validateRemoteUrl, RemoteSourceError } from "./source-fetch.js";

// v2 owns only sw2:* records. Legacy report/manual/token records are never migrated.
const PREFIX = "sw2:";
const SCHEMA = 1;
const MAX_BODY = 512 * 1024;
const MAX_ARTIFACT = 1024 * 1024;
const MAX_NODES = 500;
const MAX_SOURCES = 16;
const MAX_LINK = 8192;
const ARTIFACT_TTL = 7 * 24 * 60 * 60;
const ID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const MACHINE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
async function mapLimit(items, limit, fn) {
  const length = items.length;
  if (!length) return [];
  const out = new Array(length);
  let next = 0;
  const workers = Math.min(limit > 0 ? limit : 8, length);
  async function run() {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= length) return;
      out[index] = await fn(items[index], index);
    }
  }
  const tasks = [];
  for (let i = 0; i < workers; i += 1) tasks.push(run());
  await Promise.all(tasks);
  return out;
}
const HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store, max-age=0",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "access-control-allow-origin": "*",
};

class ApiError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
function reply(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...HEADERS, ...headers } });
}
function fail(status, code) { throw new ApiError(status, code); }
function method(allow) { return reply({ ok: false, error: "method_not_allowed" }, 405, { allow }); }
function object(value, fields) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(422, "invalid_object");
  if (Object.keys(value).some((key) => !fields.includes(key))) fail(422, "unknown_field");
}
function label(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 128 || /[\x00-\x1f\x7f]/.test(value)) fail(422, "invalid_name");
  return value.trim();
}
function id(value) {
  if (typeof value !== "string" || !ID_RE.test(value)) fail(422, "invalid_id");
  return value;
}
function validName(value) {
  return typeof value === "string" && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value) && value.isWellFormed();
}
function validLink(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_LINK && !/[\x00-\x20\x7f]/.test(value) && value.isWellFormed();
}
function sourceIds(value) {
  if (!Array.isArray(value) || !value.length || value.length > MAX_SOURCES || new Set(value).size !== value.length) fail(422, "invalid_source_ids");
  return value.map(id);
}
function getStore(env) {
  const kv = env.SUB_STORE_DATA === undefined ? env.SUBS : env.SUB_STORE_DATA;
  if (!kv || !["get", "put", "list", "delete"].every((key) => typeof kv[key] === "function")) fail(503, "storage_not_configured");
  return kv;
}
async function readJson(request, deps) {
  const type = (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") fail(415, "json_required");
  const limited = await deps.readLimitedText(request, MAX_BODY);
  if (limited.tooLarge) fail(413, "body_too_large");
  try { return JSON.parse(limited.text); } catch { fail(400, "invalid_json"); }
}
async function get(kv, kind, key) {
  const record = await kv.get(PREFIX + kind + ":" + id(key), { type: "json" });
  if (!record || record.deleted_at) fail(404, kind + "_not_found");
  if (record.schema_version !== SCHEMA || record.id !== key) fail(503, "invalid_stored_record");
  return record;
}
async function put(kv, kind, record, opts) {
  await kv.put(PREFIX + kind + ":" + record.id, JSON.stringify(record), opts);
}
function metadata(record) {
  // Deliberate whitelist: no URL, inline links, node credentials, headers or secret env.
  const out = { id: record.id, name: record.name, type: record.type, schema_version: SCHEMA, created_at: record.created_at, updated_at: record.updated_at };
  if (record.type === "inline") out.node_count = record.nodes.length;
  if (record.type === "machine") out.machine = record.machine;
  if (record.source_ids) { out.source_ids = record.source_ids; out.operators = record.operators; }
  return out;
}
async function list(kv, kind, url) {
  const rawLimit = url.searchParams.get("limit") || "25";
  if (!/^(?:[1-9]|[1-4][0-9]|50)$/.test(rawLimit)) fail(400, "invalid_limit");
  const cursor = url.searchParams.get("cursor") || undefined;
  if (cursor && cursor.length > 2048) fail(400, "invalid_cursor");
  // Bound each request to one KV page; do not enumerate all tenant records.
  const page = await kv.list({ prefix: PREFIX + kind + ":", limit: Number(rawLimit), ...(cursor ? { cursor } : {}) });
  const records = await mapLimit(page.keys, 8, (key) => kv.get(key.name, { type: "json" }));
  const items = records.filter((r) => r && r.schema_version === SCHEMA && !r.deleted_at).map(metadata);
  return reply({ ok: true, items, cursor: page.list_complete ? null : page.cursor, consistency: "eventual" });
}
async function normalizeInput(value, deps) {
  if (!Array.isArray(value) || !value.length || value.length > MAX_NODES) fail(422, "invalid_nodes");
  const inputs = value.map((entry) => {
    if (typeof entry === "string") return { link: entry.trim() };
    object(entry, ["link", "name"]);
    if (entry.name !== undefined && (!validName(entry.name) || !entry.name)) fail(422, "invalid_node_name");
    return { link: typeof entry.link === "string" ? entry.link.trim() : entry.link, ...(entry.name !== undefined ? { name: entry.name } : {}) };
  });
  if (inputs.some((entry) => !validLink(entry.link))) fail(422, "invalid_node_link");
  const nodes = await deps.normalizeNodes(inputs.map((n) => n.link), [], inputs);
  // The legacy parser skips unknown inputs. v2 rejects a partially invalid source.
  if (nodes.length !== new Set(inputs.map((n) => n.link)).size) fail(422, "unsupported_node_link");
  if (nodes.some((n) => !validName(n.name))) fail(422, "invalid_node_name");
  return nodes;
}
async function sourceRecord(data, env, deps, old) {
  object(data, ["name", "type", "nodes", "machine", "url"]);
  const name = label(data.name);
  if (!["inline", "machine", "remote"].includes(data.type)) fail(422, "invalid_source_type");
  const fields = data.type === "inline" ? ["nodes"] : data.type === "machine" ? ["machine"] : ["url"];
  if (["nodes", "machine", "url"].some((key) => data[key] !== undefined && !fields.includes(key))) fail(422, "invalid_source_fields");
  if (old && old.type !== data.type) fail(422, "source_type_immutable");
  const now = new Date().toISOString();
  const record = { schema_version: SCHEMA, id: old?.id || crypto.randomUUID(), name, type: data.type, created_at: old?.created_at || now, updated_at: now };
  if (data.type === "inline") record.nodes = await normalizeInput(data.nodes, deps);
  if (data.type === "machine") {
    if (typeof data.machine !== "string" || !MACHINE_RE.test(data.machine)) fail(422, "invalid_machine");
    record.machine = data.machine;
  }
  if (data.type === "remote") record.url = validateRemoteUrl(data.url, env.SOURCE_ALLOWED_HOSTS);
  return record;
}
async function sourceNodes(record, env, kv, deps) {
  let nodes;
  if (record.type === "inline") nodes = record.nodes;
  else if (record.type === "machine") {
    if (!env.SUBS || typeof env.SUBS.get !== "function") fail(503, "legacy_storage_not_configured");
    nodes = await deps.machineNodes(env, record.machine);
  } else {
    const snapshot = await kv.get(PREFIX + "snapshot:" + record.id, { type: "json" });
    // Never serve a snapshot for an older URL after editing a source.
    if (!snapshot || snapshot.schema_version !== SCHEMA || snapshot.source_hash !== await deps.sha256Hex(record.url)) fail(409, "source_refresh_required");
    nodes = snapshot.nodes;
  }
  if (!Array.isArray(nodes) || nodes.length > MAX_NODES) fail(422, "source_node_limit");
  if (nodes.some((node) => !node || !validLink(node.link))) fail(422, "invalid_node_link");
  if (nodes.some((node) => !validName(node.name))) fail(422, "invalid_node_name");
  return nodes.map((node) => ({ ...node, origin: { source_id: record.id, type: record.type, ...(record.type === "machine" ? { machine: record.machine } : {}) } }));
}
async function refresh(record, env, kv, deps) {
  if (record.type !== "remote") fail(422, "refresh_not_supported");
  let nodes;
  {
    const text = await fetchRemoteSubscription(record.url, env.SOURCE_ALLOWED_HOSTS, { readLimitedText: deps.readLimitedText, maxBytes: MAX_BODY, timeoutMs: 5000 });
    let decoded = text.trim();
    // Only URI lists or UTF-8 base64 URI lists are supported in the first slice.
    if (!decoded.includes("://")) {
      const compact = decoded.replace(/\s+/g, "");
      if (!compact || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) fail(422, "unsupported_source_format");
      try {
        decoded = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(compact), (c) => c.charCodeAt(0)));
      } catch { fail(422, "unsupported_source_format"); }
    }
    nodes = await normalizeInput(decoded.split(/\r?\n/).map((s) => s.trim()).filter(Boolean), deps);
  }
  const hash = await deps.sha256Hex(JSON.stringify(nodes.map(({ link, name }) => ({ link, name }))));
  const snapshot = { schema_version: SCHEMA, source_id: record.id, source_hash: record.type === "remote" ? await deps.sha256Hex(record.url) : null, hash, node_count: nodes.length, updated_at: new Date().toISOString(), nodes };
  // Failed fetch/parse/write leaves the last successful snapshot intact.
  const current = await get(kv, "source", record.id);
  if (current.updated_at !== record.updated_at || current.type !== "remote" || current.url !== record.url) fail(409, "source_changed");
  await kv.put(PREFIX + "snapshot:" + record.id, JSON.stringify(snapshot), { expirationTtl: ARTIFACT_TTL });
  return reply({ ok: true, source_id: record.id, hash, node_count: nodes.length, updated_at: snapshot.updated_at });
}
async function pipelineRecord(data, kv, old) {
  object(data, ["name", "source_ids", "operators"]);
  const record = { name: label(data.name), source_ids: sourceIds(data.source_ids), operators: data.operators ?? [] };
  applyPipeline([], record.operators); // Validate operators even if sources are empty.
  const checks = await mapLimit(record.source_ids, 8, async (key) => {
    try { await get(kv, "source", key); return null; }
    catch (error) { return error; }
  });
  for (const error of checks) if (error) throw error;
  const now = new Date().toISOString();
  return { ...record, schema_version: SCHEMA, id: old?.id || crypto.randomUUID(), created_at: old?.created_at || now, updated_at: now };
}
function renamedLink(node) {
  // The legacy base64 formatter reads link directly; reflect renamed tags in all formats.
  if (/^vmess:\/\//i.test(node.link)) return node.link; // VMess uses JSON ps; handled below.
  const fragment = node.link.indexOf("#");
  return (fragment === -1 ? node.link : node.link.slice(0, fragment)) + "#" + encodeURIComponent(node.name);
}
function outputNodes(nodes) {
  return nodes.map((node) => {
    if (!validName(node.name)) fail(422, "invalid_node_name");
    if (!validLink(node.link)) fail(422, "invalid_node_link");
    if (/^vmess:\/\//i.test(node.link)) {
      // Do not alter VMess transport fields. Only update the display name.
      try {
        const body = node.link.slice(8).split("#")[0].replace(/-/g, "+").replace(/_/g, "/");
        const parsed = JSON.parse(decoder.decode(Uint8Array.from(atob(body), (c) => c.charCodeAt(0))));
        parsed.ps = node.name;
        const encoded = encoder.encode(JSON.stringify(parsed));
        let outB64 = "";
        for (let i = 0; i < encoded.length; i += 0x6000) {
          outB64 += btoa(String.fromCharCode.apply(null, encoded.subarray(i, Math.min(i + 0x6000, encoded.length))));
        }
        return { ...node, link: "vmess://" + outB64 };
      } catch { fail(422, "invalid_vmess_link"); }
    }
    return { ...node, link: renamedLink(node) };
  });
}
async function compose(data, request, env, kv, deps) {
  object(data, ["pipeline_id", "source_ids", "operators", "format", "persist"]);
  if (data.persist !== undefined && typeof data.persist !== "boolean") fail(422, "invalid_persist");
  let config;
  if (data.pipeline_id !== undefined) {
    if (data.source_ids !== undefined || data.operators !== undefined) fail(422, "ambiguous_pipeline");
    config = await get(kv, "pipeline", id(data.pipeline_id));
  } else {
    config = { source_ids: sourceIds(data.source_ids), operators: data.operators ?? [] };
    applyPipeline([], config.operators);
  }
  const format = data.format ?? "base64";
  if (!["base64", "clash", "singbox"].includes(format)) fail(422, "invalid_format");
  const sourceResults = await mapLimit(config.source_ids, 8, async (key) => {
    try {
      const source = await get(kv, "source", key);
      return { ok: true, nodes: await sourceNodes(source, env, kv, deps) };
    } catch (error) {
      return { ok: false, error };
    }
  });
  let nodes = [];
  for (const result of sourceResults) {
    if (!result.ok) throw result.error;
    nodes.push(...result.nodes);
    if (nodes.length > MAX_NODES) fail(413, "combined_node_limit");
  }
  nodes = outputNodes(applyPipeline(nodes, config.operators));
  const url = new URL(request.url);
  url.search = "";
  url.searchParams.set("format", format);
  const response = deps.subResponse(nodes, new Request(url, { method: "GET" }), { "x-nodes": String(nodes.length) });
  // Formatter errors remain an explicit error, never a successful artifact.
  if (!response.ok) return reply(await response.json(), response.status);
  const body = await response.text();
  const bytes = encoder.encode(body).byteLength;
  if (bytes > MAX_ARTIFACT) fail(413, "artifact_too_large");
  const hash = await deps.sha256Hex(body);
  const artifact = { schema_version: SCHEMA, id: crypto.randomUUID(), format, hash, bytes, node_count: nodes.length, source_ids: config.source_ids, created_at: new Date().toISOString(), content_type: response.headers.get("content-type"), unsupported_nodes: Number(response.headers.get("x-unsupported-nodes") || 0), body };
  if (data.persist) await put(kv, "artifact", artifact, { expirationTtl: ARTIFACT_TTL });
  return reply({ ok: true, persisted: Boolean(data.persist), artifact: { ...artifact, expires_in: data.persist ? ARTIFACT_TTL : null } });
}

export async function handleV2(request, env, deps) {
  // Feature gating never changes a legacy path and can be disabled without migration.
  if (String(env.ENABLE_V2) !== "1") return reply({ ok: false, error: "not_found" }, 404);
  try {
    if (typeof env.ADMIN_TOKEN !== "string" || !env.ADMIN_TOKEN) fail(503, "admin_not_configured");
    // Legacy shared TOKEN, READ_TOKEN and per-machine tokens cannot administer v2.
    if (!deps.checkToken(deps.bearerOf(request), env.ADMIN_TOKEN)) fail(401, "unauthorized");
    const url = new URL(request.url);
    const path = url.pathname;
    const kv = getStore(env);
    if (path === "/api/v2/status") {
      if (request.method !== "GET") return method("GET");
      return reply({ ok: true, version: deps.version, schema_version: SCHEMA, storage: { binding: env.SUB_STORE_DATA === undefined ? "SUBS" : "SUB_STORE_DATA", prefix: PREFIX, consistency: "eventual", write_model: "last-write-wins" }, capabilities: { inline_sources: true, machine_sources: true, remote_sources: Boolean(env.SOURCE_ALLOWED_HOSTS), saved_pipelines: true, artifacts: true, operators: ["filter", "rename", "sort", "dedupe"], share_tokens: false, jobs: false, scripts: false, external_engine: false }, limits: { body_bytes: MAX_BODY, nodes: MAX_NODES, sources_per_pipeline: MAX_SOURCES, artifact_bytes: MAX_ARTIFACT, artifact_ttl_seconds: ARTIFACT_TTL } });
    }
    if (path === "/api/v2/sources") {
      if (request.method === "GET") return await list(kv, "source", url);
      if (request.method !== "POST") return method("GET, POST");
      const record = await sourceRecord(await readJson(request, deps), env, deps);
      await put(kv, "source", record);
      return reply({ ok: true, source: metadata(record) }, 201);
    }
    let match = path.match(/^\/api\/v2\/sources\/([^/]+)(\/refresh)?$/);
    if (match) {
      const key = id(match[1]);
      const source = await get(kv, "source", key);
      if (match[2]) {
        if (request.method !== "POST") return method("POST");
        return await refresh(source, env, kv, deps);
      }
      if (request.method === "GET") return reply({ ok: true, source: metadata(source) });
      if (request.method === "PUT") {
        const record = await sourceRecord(await readJson(request, deps), env, deps, source);
        await put(kv, "source", record);
        return reply({ ok: true, source: metadata(record) });
      }
      if (request.method === "DELETE") {
        // Tombstones make deletion explicit; in-flight readers and KV replicas can lag.
        await put(kv, "source", { schema_version: SCHEMA, id: key, deleted_at: new Date().toISOString() });
        await kv.delete(PREFIX + "snapshot:" + key);
        return reply({ ok: true });
      }
      return method("GET, PUT, DELETE");
    }
    if (path === "/api/v2/pipelines") {
      if (request.method === "GET") return await list(kv, "pipeline", url);
      if (request.method !== "POST") return method("GET, POST");
      const record = await pipelineRecord(await readJson(request, deps), kv);
      await put(kv, "pipeline", record);
      return reply({ ok: true, pipeline: metadata(record) }, 201);
    }
    match = path.match(/^\/api\/v2\/pipelines\/([^/]+)$/);
    if (match) {
      const key = id(match[1]);
      const pipeline = await get(kv, "pipeline", key);
      if (request.method === "GET") return reply({ ok: true, pipeline: metadata(pipeline) });
      if (request.method === "PUT") {
        const record = await pipelineRecord(await readJson(request, deps), kv, pipeline);
        await put(kv, "pipeline", record);
        return reply({ ok: true, pipeline: metadata(record) });
      }
      if (request.method === "DELETE") {
        await put(kv, "pipeline", { schema_version: SCHEMA, id: key, deleted_at: new Date().toISOString() });
        return reply({ ok: true });
      }
      return method("GET, PUT, DELETE");
    }
    if (path === "/api/v2/compose") {
      if (request.method !== "POST") return method("POST");
      return await compose(await readJson(request, deps), request, env, kv, deps);
    }
    match = path.match(/^\/api\/v2\/artifacts\/([^/]+)$/);
    if (match) {
      if (request.method !== "GET") return method("GET");
      const artifact = await get(kv, "artifact", id(match[1]));
      return new Response(artifact.body, { headers: { ...HEADERS, "content-type": artifact.content_type, "x-artifact-hash": artifact.hash, "x-nodes": String(artifact.node_count), ...(artifact.unsupported_nodes ? { "x-unsupported-nodes": String(artifact.unsupported_nodes) } : {}) } });
    }
    return reply({ ok: false, error: "not_found" }, 404);
  } catch (error) {
    if (error instanceof ApiError || error instanceof PipelineError || error instanceof RemoteSourceError) return reply({ ok: false, error: error.code }, error.status);
    // Binding failures and malformed stored state must not leak URLs, credentials or stack traces.
    return reply({ ok: false, error: "internal_error" }, 500);
  }
}
