import assert from "node:assert/strict";
import test from "node:test";

import { ApiError, createSingleFlight, fetchJSON } from "../src/api.js";

test("fetchJSON returns parsed JSON on 200 OK", async () => {
  let seenUrl = "";
  const fetchImpl = async (url, init) => {
    seenUrl = url;
    assert.equal(init.method, "GET");
    assert.equal(init.cache, "no-store");
    return new Response(JSON.stringify({ status: "Healthy" }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };

  const result = await fetchJSON("http://127.0.0.1:8000", "/health", { fetchImpl });
  assert.equal(seenUrl, "http://127.0.0.1:8000/health");
  assert.deepEqual(result, { status: "Healthy" });
});

test("fetchJSON extracts FastAPI detail and Retry-After on HTTP 503", async () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ detail: "CelesTrak unavailable" }), {
      status: 503,
      headers: { "Content-Type": "application/json", "Retry-After": "30" }
    });

  await assert.rejects(
    () => fetchJSON("http://127.0.0.1:8000", "/satellite/iss", { fetchImpl }),
    (error) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 503);
      assert.equal(error.message, "CelesTrak unavailable");
      assert.equal(error.retryAfterSeconds, 30);
      assert.equal(error.isNetworkError, false);
      return true;
    }
  );
});

test("fetchJSON reports network errors and timeouts cleanly", async () => {
  const failingFetch = async () => {
    throw new TypeError("Failed to fetch");
  };

  await assert.rejects(
    () => fetchJSON("http://127.0.0.1:8000", "/health", { fetchImpl: failingFetch }),
    (error) => error instanceof ApiError && error.isNetworkError && !error.isTimeout
  );

  const hangingFetch = (_url, { signal }) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        const err = new Error("aborted");
        err.name = "AbortError";
        reject(err);
      });
    });

  await assert.rejects(
    () => fetchJSON("http://127.0.0.1:8000", "/health", { timeoutMs: 25, fetchImpl: hangingFetch }),
    (error) => error instanceof ApiError && error.isTimeout && error.isNetworkError
  );
});

test("fetchJSON honors external abort signals", async () => {
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    () =>
      fetchJSON("http://127.0.0.1:8000", "/health", {
        signal: controller.signal,
        fetchImpl: async () => new Response("{}")
      }),
    (error) => error instanceof ApiError && error.isAbort
  );
});

test("createSingleFlight deduplicates concurrent calls and allows subsequent calls", async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });

  const task = createSingleFlight(async () => {
    calls += 1;
    await gate;
    return `run-${calls}`;
  });

  const p1 = task.run();
  const p2 = task.run();
  assert.equal(task.isRunning(), true);
  assert.equal(p1, p2);

  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, "run-1");
  assert.equal(r2, "run-1");
  assert.equal(calls, 1);
  assert.equal(task.isRunning(), false);

  const r3 = await task.run();
  assert.equal(r3, "run-2");
  assert.equal(calls, 2);
});
