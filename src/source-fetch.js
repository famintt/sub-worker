const DEFAULT_MAX_BYTES = 524288;
const DEFAULT_TIMEOUT_MS = 5000;
const ACCEPT_HEADER = "text/plain,application/octet-stream";
const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".home", ".onion"];
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export class RemoteSourceError extends Error {
  constructor(status, code) {
    super(code);
    this.name = "RemoteSourceError";
    this.status = status;
    this.code = code;
  }
}

function fail(status, code) {
  throw new RemoteSourceError(status, code);
}

function isIpLiteral(host) {
  if (host.startsWith("[") && host.endsWith("]")) return true;
  // WHATWG URL parsing canonicalizes legacy IPv4 forms (integer, octal, hex,
  // and shortened dotted forms) to dotted decimal before this check.
  return /^(?:[0-9]+\.)*[0-9]+$/.test(host);
}

function isBlockedDnsName(host) {
  return host === "localhost" || BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function parseAllowedHosts(allowedHosts) {
  if (allowedHosts == null) return null;
  let entries;
  if (typeof allowedHosts === "string") {
    if (!allowedHosts.trim()) return null;
    entries = allowedHosts.split(",");
  } else if (Array.isArray(allowedHosts)) {
    if (allowedHosts.length === 0) return null;
    entries = allowedHosts;
  } else {
    fail(403, "invalid_remote_allowlist");
  }

  const hosts = new Set();
  for (const entry of entries) {
    if (typeof entry !== "string" || !entry.trim()) fail(403, "invalid_remote_allowlist");
    const host = entry.trim().toLowerCase();
    if (host.length > 253 || host.endsWith(".") || isIpLiteral(host) || isBlockedDnsName(host)) {
      fail(403, "invalid_remote_allowlist");
    }
    const labels = host.split(".");
    if (labels.some((label) => label.length > 63 || !DNS_LABEL.test(label))) {
      fail(403, "invalid_remote_allowlist");
    }
    // A DNS-looking spelling such as 0x7f000001 may still be an IPv4 URL host.
    let normalized;
    try { normalized = new URL("https://" + host + "/").hostname; }
    catch { fail(403, "invalid_remote_allowlist"); }
    if (normalized !== host || isIpLiteral(normalized)) fail(403, "invalid_remote_allowlist");
    hosts.add(host);
  }
  return hosts;
}

export function validateRemoteUrl(input, allowedHosts) {
  const allowlist = parseAllowedHosts(allowedHosts);
  if (!allowlist || allowlist.size === 0) fail(403, "remote_disabled");
  if (typeof input !== "string" || !input || input.length > 4096 || /[\u0000-\u0020\u007f]/.test(input) ||
      input.includes("#") || input.includes("\\")) {
    fail(400, "invalid_remote_url");
  }

  let parsed;
  try {
    const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(input);
    if (!match || match[1].includes("@")) fail(400, "invalid_remote_url");
    parsed = new URL(input);
  } catch (error) {
    if (error instanceof RemoteSourceError) throw error;
    fail(400, "invalid_remote_url");
  }

  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash ||
      (parsed.port && parsed.port !== "443") || !host || host.endsWith(".")) {
    fail(400, "invalid_remote_url");
  }
  if (isIpLiteral(host) || isBlockedDnsName(host) || allowlist.has(host) === false) {
    fail(403, "remote_host_not_allowed");
  }
  // DNS resolution is delegated to the runtime. Administrators must trust the
  // configured hostnames and their DNS; this module does not pin DNS answers.
  return parsed.href;
}

function mediaType(response) {
  const value = response.headers.get("content-type");
  return value === null ? null : value.split(";", 1)[0].trim().toLowerCase();
}

function cancelBody(response) {
  // Rejected/late responses must not keep a remote stream alive. Never wait for
  // an untrusted stream's cancel hook, and do not disturb an injected reader.
  try {
    if (response?.body && !response.body.locked) response.body.cancel().catch(() => {});
  } catch { /* cleanup must never replace the fixed, non-secret error */ }
}

export async function fetchRemoteSubscription(url, allowedHosts, options = {}) {
  const validatedUrl = validateRemoteUrl(url, allowedHosts);
  const settings = options ?? {};
  const readLimitedText = settings.readLimitedText;
  const maxBytes = settings.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = settings.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (typeof readLimitedText !== "function" || !Number.isSafeInteger(maxBytes) || maxBytes < 0 ||
      typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    fail(502, "remote_fetch_failed");
  }
  if (typeof globalThis.fetch !== "function" || typeof AbortController !== "function") {
    fail(502, "remote_fetch_failed");
  }

  const controller = new AbortController();
  let timedOut = false;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new RemoteSourceError(504, "source_timeout"));
      controller.abort();
    }, timeoutMs);
  });

  let response;
  let outcome;
  try {
    const operation = (async () => {
      response = await globalThis.fetch(validatedUrl, {
        method: "GET",
        redirect: "manual",
        credentials: "omit",
        headers: { Accept: ACCEPT_HEADER },
        signal: controller.signal,
      });
      if (timedOut) {
        cancelBody(response);
        return { status: 504, code: "source_timeout" };
      }
      if (!response || !Number.isInteger(response.status) || response.status < 200 || response.status >= 300) {
        return { status: 502, code: "remote_fetch_failed" };
      }
      const type = mediaType(response);
      if (type !== null && type !== "text/plain" && type !== "application/octet-stream") {
        return { status: 422, code: "unsupported_source_format" };
      }
      // The reader also receives the deadline signal so it can cancel a locked
      // stream and release its reader when the single fetch/body budget expires.
      const result = await readLimitedText(response, maxBytes, controller.signal);
      if (result && result.tooLarge) return { status: 413, code: "source_too_large" };
      if (result && typeof result.text === "string") return { text: result.text };
      return { status: 502, code: "remote_fetch_failed" };
    })();
    outcome = await Promise.race([operation, timeout]);
  } catch {
    controller.abort();
    cancelBody(response);
    // Never pass through dependency errors, even RemoteSourceError instances:
    // an upstream exception may contain a private URL or subscription token.
    if (timedOut) fail(504, "source_timeout");
    fail(502, "remote_fetch_failed");
  } finally {
    clearTimeout(timer);
  }

  if (outcome.code) {
    controller.abort();
    cancelBody(response);
    fail(outcome.status, outcome.code);
  }
  return outcome.text;
}
