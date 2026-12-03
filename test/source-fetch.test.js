import assert from "node:assert/strict";
import test from "node:test";
import { fetchRemoteSubscription, RemoteSourceError, validateRemoteUrl } from "../src/source-fetch.js";

const HOST = "feeds.example.net";
const allowlist = [HOST];
const originalFetch = globalThis.fetch;

async function withFetch(mock, run) {
  globalThis.fetch = mock;
  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function readLimitedText(response, maxBytes) {
  if (!response.body) return { text: "", tooLarge: false };
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const item = await reader.read();
    if (item.done) break;
    size += item.value.byteLength;
    if (size > maxBytes) {
      try { await reader.cancel(); } catch { /* stream already closed */ }
      return { text: "", tooLarge: true };
    }
    chunks.push(item.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return { text: new TextDecoder().decode(bytes), tooLarge: false };
}

function expectRemoteError(action, status, code) {
  return assert.rejects(action, (error) => {
    assert.ok(error instanceof RemoteSourceError);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });
}

test("validates exact allowlist hosts and returns normalized HTTPS URL", () => {
  assert.equal(validateRemoteUrl("https://FEEDS.example.net:443/list", "feeds.example.net,other.example.net"), "https://feeds.example.net/list");
  assert.equal(validateRemoteUrl("https://feeds.example.net", [HOST]), "https://feeds.example.net/");
  assert.throws(() => validateRemoteUrl("https://sub.feeds.example.net/", allowlist), { code: "remote_host_not_allowed" });
  assert.throws(() => validateRemoteUrl("https://feeds.example.net.evil/", allowlist), { code: "remote_host_not_allowed" });
});

test("missing and malformed allowlists are rejected", () => {
  for (const value of [undefined, null, "", "  ", []]) {
    assert.throws(() => validateRemoteUrl("https://feeds.example.net/", value), { status: 403, code: "remote_disabled" });
  }
  for (const value of [",", [""], [4], "feeds.example.net,", "*.example.net", "https://feeds.example.net", "host:443", "bad_name.example", "localhost", "127.0.0.1", "0x7f000001", "0x7f.0.0.1", "example.net.", ["feeds.example.net", 4]]) {
    assert.throws(() => validateRemoteUrl("https://feeds.example.net/", value), { status: 403, code: "invalid_remote_allowlist" });
  }
});

test("rejects non-HTTPS, credentials, fragments, trailing dots and non-default ports", () => {
  const urls = [
    "http://feeds.example.net/",
    "https://user:password@feeds.example.net/path",
    "https://@feeds.example.net/path",
    "https://feeds.example.net/path#fragment",
    "https://feeds.example.net/#",
    "https://feeds.example.net./",
    "https://feeds.example.net:8443/",
    "https://feeds.example.net\t/path",
    "https://feeds.example.net/%2e#",
    "https://feeds.example.net\\@evil.example/",
    "not a URL",
  ];
  for (const url of urls) {
    assert.throws(() => validateRemoteUrl(url, allowlist), { code: "invalid_remote_url" });
  }
});

test("rejects IPv4, IPv6, alternate numeric IPs and encoded IP hosts", () => {
  const urls = [
    "https://127.0.0.1/",
    "https://127.1/",
    "https://0x7f.0.0.1/",
    "https://0/",
    "https://[::ffff:127.0.0.1]/",
    "https://2130706433/",
    "https://0177.0.0.1/",
    "https://0x7f000001/",
    "https://[::1]/",
    "https://[2001:db8::1]/",
    "https://%31%32%37.0.0.1/",
  ];
  for (const url of urls) {
    assert.throws(() => validateRemoteUrl(url, [HOST]), (error) => error instanceof RemoteSourceError && error.status >= 400);
  }
});

test("rejects localhost and sensitive local suffixes even when not allowlisted", () => {
  for (const host of ["localhost", "a.localhost", "a.local", "a.internal", "a.home", "a.onion"]) {
    assert.throws(() => validateRemoteUrl("https://" + host + "/", [host]), { code: "invalid_remote_allowlist" });
  }
});

test("fetches plain text with only explicit non-secret headers and manual redirects", async () => {
  let calls = 0;
  await withFetch(async (input, init) => {
    calls++;
    assert.equal(input, "https://feeds.example.net/list");
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "manual");
    assert.equal(init.credentials, "omit");
    assert.equal(init.body, undefined);
    assert.deepEqual(init.headers, { Accept: "text/plain,application/octet-stream" });
    assert.equal("authorization" in init.headers, false);
    assert.equal("cookie" in init.headers, false);
    assert.ok(init.signal instanceof AbortSignal);
    return new Response("node-a\n", { headers: { "content-type": "text/plain; charset=utf-8" } });
  }, async () => {
    assert.equal(await fetchRemoteSubscription("https://feeds.example.net/list", allowlist, {
      readLimitedText,
      headers: { authorization: "Bearer admin-secret", cookie: "secret-cookie" },
      ADMIN_TOKEN: "admin-secret",
    }), "node-a\n");
  });
  assert.equal(calls, 1);
});

test("allows absent and octet-stream content types; rejects HTML, JSON and YAML", async () => {
  for (const headers of [{}, { "content-type": "application/octet-stream" }]) {
    await withFetch(async () => new Response(new TextEncoder().encode("ok"), { headers }), async () => {
      assert.equal(await fetchRemoteSubscription("https://feeds.example.net/", allowlist, { readLimitedText }), "ok");
    });
  }
  for (const contentType of ["", ";charset=utf-8", "text/html", "application/json", "application/yaml", "text/yaml", "text/plain, text/html"]) {
    await withFetch(async () => new Response("secret body", { headers: { "content-type": contentType } }), async () => {
      await expectRemoteError(fetchRemoteSubscription("https://feeds.example.net/", allowlist, { readLimitedText }), 422, "unsupported_source_format");
    });
  }
});

test("does not follow any 3xx response and never retries other non-2xx responses", async () => {
  for (const status of [300, 301, 302, 303, 304, 305, 307, 308, 399, 400, 401, 403, 404, 429, 500, 503]) {
    let calls = 0;
    let read = false;
    await withFetch(async (_input, init) => {
      calls++;
      assert.equal(init.redirect, "manual");
      return new Response(null, { status, headers: { location: "https://elsewhere.example/secret" } });
    }, async () => {
      await expectRemoteError(fetchRemoteSubscription("https://feeds.example.net/", allowlist, {
        readLimitedText: () => { read = true; return { text: "bad", tooLarge: false }; },
      }), 502, "remote_fetch_failed");
    });
    assert.equal(calls, 1);
    assert.equal(read, false);
  }
});

test("enforces the streaming byte limit and maps fetch failures without leaking details", async () => {
  await withFetch(async () => new Response("0123456789", { headers: { "content-type": "text/plain" } }), async () => {
    await expectRemoteError(fetchRemoteSubscription("https://feeds.example.net/", allowlist, { readLimitedText, maxBytes: 4 }), 413, "source_too_large");
  });
  const secret = "token-secret-123";
  await withFetch(async () => { throw new Error("network error for " + secret); }, async () => {
    await assert.rejects(fetchRemoteSubscription("https://feeds.example.net/path?key=" + secret, allowlist, { readLimitedText }), (error) => {
      assert.equal(error.status, 502);
      assert.equal(error.code, "remote_fetch_failed");
      assert.equal(error.message.includes(secret), false);
      assert.equal(error.message.includes("feeds.example.net"), false);
      return true;
    });
  });
});

test("byte limits apply across chunks with multibyte text and a false content-length", async () => {
  const chunk = new TextEncoder().encode("中");
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(chunk); controller.enqueue(chunk); },
    cancel() { cancelled = true; },
  });
  await withFetch(async () => new Response(stream, { headers: { "content-length": "1" } }), async () => {
    await expectRemoteError(fetchRemoteSubscription("https://feeds.example.net/", allowlist, { readLimitedText, maxBytes: 4 }), 413, "source_too_large");
  });
  assert.equal(cancelled, true);

  await withFetch(async () => new Response(chunk), async () => {
    assert.equal(await fetchRemoteSubscription("https://feeds.example.net/", allowlist, { readLimitedText, maxBytes: 3 }), "中");
  });
});

test("disabled or invalid sources never issue network requests", async () => {
  let calls = 0;
  await withFetch(async () => { calls++; return new Response("bad"); }, async () => {
    await expectRemoteError(fetchRemoteSubscription("https://feeds.example.net/", undefined, { readLimitedText }), 403, "remote_disabled");
    await expectRemoteError(fetchRemoteSubscription("https://elsewhere.example/", allowlist, { readLimitedText }), 403, "remote_host_not_allowed");
    await expectRemoteError(fetchRemoteSubscription("http://feeds.example.net/", allowlist, { readLimitedText }), 400, "invalid_remote_url");
    await expectRemoteError(fetchRemoteSubscription("https://feeds.example.net/", "*.example.net", { readLimitedText }), 403, "invalid_remote_allowlist");
  });
  assert.equal(calls, 0);
});

test("all dependency exceptions use fixed messages and all outcomes clear their timer", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const active = new Set();
  let installed = 0;
  let cleared = 0;
  globalThis.setTimeout = (...args) => {
    const timer = originalSetTimeout(...args);
    installed++;
    active.add(timer);
    return timer;
  };
  globalThis.clearTimeout = (timer) => {
    if (active.delete(timer)) cleared++;
    originalClearTimeout(timer);
  };
  try {
    await withFetch(async () => new Response("ok"), async () => {
      assert.equal(await fetchRemoteSubscription("https://feeds.example.net/", allowlist, {
        readLimitedText: (_response, maxBytes) => {
          assert.equal(maxBytes, 524288);
          return { text: "ok", tooLarge: false };
        },
      }), "ok");
      assert.equal(active.size, 0);
      for (const error of [new Error("token-secret"), new RemoteSourceError(418, "token-secret")]) {
        await expectRemoteError(fetchRemoteSubscription("https://feeds.example.net/?token=token-secret", allowlist, {
          readLimitedText: () => { throw error; },
        }), 502, "remote_fetch_failed");
        assert.equal(active.size, 0);
      }
      await expectRemoteError(fetchRemoteSubscription("https://feeds.example.net/", allowlist, {
        readLimitedText: () => ({ text: "", tooLarge: true }),
      }), 413, "source_too_large");
      assert.equal(active.size, 0);
    });
    await withFetch(() => { throw new RemoteSourceError(418, "private upstream URL"); }, async () => {
      await expectRemoteError(fetchRemoteSubscription("https://feeds.example.net/", allowlist, { readLimitedText }), 502, "remote_fetch_failed");
    });
    await withFetch(async () => new Response(null, { status: 302 }), async () => {
      await expectRemoteError(fetchRemoteSubscription("https://feeds.example.net/", allowlist, { readLimitedText }), 502, "remote_fetch_failed");
    });
    await withFetch(async () => new Response("bad", { headers: { "content-type": "text/html" } }), async () => {
      await expectRemoteError(fetchRemoteSubscription("https://feeds.example.net/", allowlist, { readLimitedText }), 422, "unsupported_source_format");
    });
    await withFetch(() => new Promise(() => {}), async () => {
      await expectRemoteError(fetchRemoteSubscription("https://feeds.example.net/", allowlist, { readLimitedText, timeoutMs: 5 }), 504, "source_timeout");
    });
    assert.equal(installed, 8);
    assert.equal(cleared, installed);
    assert.equal(active.size, 0);
  } finally {
    for (const timer of active) originalClearTimeout(timer);
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});

test("Promise.race times out a fetch even when it ignores abort", async () => {
  let signal;
  await withFetch((_input, init) => {
    signal = init.signal;
    return new Promise(() => {});
  }, async () => {
    await expectRemoteError(fetchRemoteSubscription("https://feeds.example.net/", allowlist, { readLimitedText, timeoutMs: 15 }), 504, "source_timeout");
  });
  assert.equal(signal.aborted, true);
});

test("deadline covers an actual never-ending response stream", async () => {
  let signal;
  let streamController;
  const response = new Response(new ReadableStream({ start(controller) { streamController = controller; } }));
  await withFetch(async (_input, init) => { signal = init.signal; return response; }, async () => {
    try {
      await expectRemoteError(fetchRemoteSubscription("https://feeds.example.net/", allowlist, { readLimitedText, timeoutMs: 15 }), 504, "source_timeout");
      assert.equal(signal.aborted, true);
    } finally {
      streamController.close();
    }
  });
});

test("fetch and body share a single deadline instead of two timeout budgets", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  let deadline;
  let clearCount = 0;
  let signal;
  globalThis.setTimeout = (callback, delay, ...args) => {
    assert.equal(deadline, undefined, "only one deadline may be installed");
    assert.equal(delay, 5000);
    deadline = { callback, args };
    return deadline;
  };
  globalThis.clearTimeout = (handle) => {
    assert.equal(handle, deadline);
    clearCount++;
  };
  try {
    await withFetch(async (_input, init) => {
      signal = init.signal;
      assert.ok(deadline, "deadline must start before fetch");
      return new Response("ok");
    }, async () => {
      await expectRemoteError(fetchRemoteSubscription("https://feeds.example.net/", allowlist, {
        readLimitedText: () => {
          deadline.callback(...deadline.args);
          return new Promise(() => {});
        },
      }), 504, "source_timeout");
    });
    assert.equal(signal.aborted, true);
    assert.equal(clearCount, 1);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});
