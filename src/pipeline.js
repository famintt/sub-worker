/** Synchronous, data-only node transformations. No link parsing or I/O. */
const MAX_NODES = 500;
const MAX_OPERATORS = 32;
const MAX_NAME_LENGTH = 256;

export class PipelineError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "PipelineError";
    this.code = code;
    this.status = 422;
  }
}

function fail(code, message) {
  throw new PipelineError(code, message);
}

function record(value, path, code, allowed) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail(code, path + " must be an object");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    fail(code, path + " must be a plain object");
  }
  for (const key of Reflect.ownKeys(value)) {
    if (allowed && !allowed.includes(key)) {
      fail(code, path + " has an unknown field");
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) {
      fail(code, path + " must contain enumerable string-keyed data fields only");
    }
  }
}

// Inspect descriptors before cloning: structuredClone would otherwise invoke
// nested getters, and array iteration could execute a supplied iterator.
function dataOnly(root, code) {
  const pending = [root];
  const seen = new Set();
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === "function" || typeof value === "symbol") fail(code, "input must contain plain data only");
    if (value === null || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    const isArray = Array.isArray(value);
    if (isArray) {
      if (Object.getPrototypeOf(value) !== Array.prototype) fail(code, "input must contain plain arrays only");
    } else {
      record(value, "input data", code);
    }
    let entries = 0;
    for (const key of Reflect.ownKeys(value)) {
      if (isArray && key === "length") continue;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key !== "string" || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) {
        fail(code, "input must contain enumerable string-keyed data fields only");
      }
      if (isArray && (!Number.isSafeInteger(Number(key)) || Number(key) < 0 ||
        Number(key) >= value.length || String(Number(key)) !== key)) fail(code, "array has an unknown field");
      entries++;
      pending.push(descriptor.value);
    }
    if (isArray && entries !== value.length) fail(code, "input arrays must not contain holes");
  }
}

function required(value, keys, path) {
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) fail("invalid_operator", path + "." + key + " is required");
  }
}

function choice(value, options, path) {
  if (!options.includes(value)) fail("invalid_operator", path + " is invalid");
}

function string(value, path, code = "invalid_operator") {
  if (typeof value !== "string") fail(code, path + " must be a string");
}

function nameLength(name, path) {
  if (name.length > MAX_NAME_LENGTH) {
    fail("name_too_long", path + " exceeds 256 characters");
  }
}

function validateOperator(operator, index) {
  const path = "operators[" + index + "]";
  record(operator, path, "invalid_operator");
  required(operator, ["type"], path);
  switch (operator.type) {
    case "filter":
      record(operator, path, "invalid_operator", ["type", "field", "mode", "values"]);
      required(operator, ["field", "mode", "values"], path);
      choice(operator.field, ["name", "protocol"], path + ".field");
      choice(operator.mode, ["include", "exclude"], path + ".mode");
      if (!Array.isArray(operator.values)) fail("invalid_operator", path + ".values must be an array");
      for (let i = 0; i < operator.values.length; i++) {
        string(operator.values[i], path + ".values[" + i + "]");
      }
      break;
    case "rename":
      record(operator, path, "invalid_operator", ["type", "prefix", "suffix", "replace"]);
      for (const key of ["prefix", "suffix"]) {
        if (Object.hasOwn(operator, key)) string(operator[key], path + "." + key);
      }
      if (Object.hasOwn(operator, "replace")) {
        record(operator.replace, path + ".replace", "invalid_operator", ["from", "to"]);
        required(operator.replace, ["from", "to"], path + ".replace");
        string(operator.replace.from, path + ".replace.from");
        string(operator.replace.to, path + ".replace.to");
        if (operator.replace.from.length === 0) fail("invalid_operator", path + ".replace.from must not be empty");
      }
      break;
    case "sort":
      record(operator, path, "invalid_operator", ["type", "by", "descending"]);
      required(operator, ["by"], path);
      choice(operator.by, ["name", "protocol"], path + ".by");
      if (Object.hasOwn(operator, "descending") && typeof operator.descending !== "boolean") {
        fail("invalid_operator", path + ".descending must be a boolean");
      }
      break;
    case "dedupe":
      record(operator, path, "invalid_operator", ["type", "by"]);
      required(operator, ["by"], path);
      choice(operator.by, ["link", "name"], path + ".by");
      break;
    default:
      fail("invalid_operator", path + ".type is invalid");
  }
}

/**
 * Apply validated operators in declaration order and return independent node data.
 * Names use JavaScript's string length limit; sorting uses case-sensitive UTF-16
 * lexical order, independent of host locale. Replacement runs before affixes.
 * Plain node metadata is retained by structuredClone; only name and order change.
 */
export function applyPipeline(nodes, operators = []) {
  if (!Array.isArray(nodes)) fail("invalid_nodes", "nodes must be an array");
  if (!Array.isArray(operators)) fail("invalid_operator", "operators must be an array");
  if (nodes.length > MAX_NODES) fail("pipeline_limit", "nodes exceeds 500 entries");
  if (operators.length > MAX_OPERATORS) fail("pipeline_limit", "operators exceeds 32 entries");
  dataOnly(nodes, "invalid_nodes");
  dataOnly(operators, "invalid_operator");

  for (let i = 0; i < nodes.length; i++) {
    const path = "nodes[" + i + "]";
    record(nodes[i], path, "invalid_nodes");
    for (const key of ["name", "protocol", "link"]) {
      if (!Object.hasOwn(nodes[i], key)) fail("invalid_nodes", path + "." + key + " is required");
      string(nodes[i][key], path + "." + key, "invalid_nodes");
    }
    nameLength(nodes[i].name, path + ".name");
  }
  // Validate every operator even when earlier filtering leaves no nodes.
  for (let i = 0; i < operators.length; i++) validateOperator(operators[i], i);

  let result;
  try {
    result = structuredClone(nodes);
  } catch {
    fail("invalid_nodes", "nodes must contain cloneable data");
  }
  for (const operator of operators) {
    switch (operator.type) {
      case "filter": {
        const protocols = operator.field === "protocol" ? new Set(operator.values) : null;
        result = result.filter((node) => {
          const matches = protocols ? protocols.has(node.protocol)
            : operator.values.some((value) => node.name.includes(value));
          return operator.mode === "include" ? matches : !matches;
        });
        break;
      }
      case "rename":
        for (const node of result) {
          const prefix = operator.prefix ?? "";
          const suffix = operator.suffix ?? "";
          // split/join treats both search and replacement literally, including $.
          const parts = operator.replace ? node.name.split(operator.replace.from) : [node.name];
          const replacement = operator.replace?.to ?? "";
          const length = prefix.length + suffix.length +
            parts.reduce((total, part) => total + part.length, 0) +
            (parts.length - 1) * replacement.length;
          // Check before allocating an expanded replacement/affix string.
          if (length > MAX_NAME_LENGTH) fail("name_too_long", "renamed node.name exceeds 256 characters");
          node.name = prefix + parts.join(replacement) + suffix;
        }
        break;
      case "sort":
        // ES2019+ sorting is stable; the independently cloned array can be sorted
        // directly without allocating a wrapper and index for every node.
        result.sort((a, b) => {
          const left = a[operator.by];
          const right = b[operator.by];
          const comparison = left < right ? -1 : left > right ? 1 : 0;
          return operator.descending ? -comparison : comparison;
        });
        break;
      case "dedupe": {
        const seen = new Set();
        result = result.filter((node) => {
          const value = node[operator.by];
          if (seen.has(value)) return false;
          seen.add(value);
          return true;
        });
        break;
      }
    }
  }
  return result.map((node, order) => ({ ...node, order }));
}
