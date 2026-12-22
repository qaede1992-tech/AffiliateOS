import assert from "node:assert/strict";
import test from "node:test";
import { BoundedJsonResponseError, readBoundedJsonResponse } from "../src/domain/bounded-json-response.js";

test("reads bounded JSON responses", async () => {
  const response = new Response(JSON.stringify({ ok: true }));
  assert.deepEqual(await readBoundedJsonResponse<{ ok: boolean }>(response, 128), { ok: true });
});

test("rejects a response when Content-Length exceeds the byte ceiling", async () => {
  const response = new Response(JSON.stringify({ ok: true }), {
    headers: { "content-length": "1024" }
  });
  await assert.rejects(() => readBoundedJsonResponse(response, 64), BoundedJsonResponseError);
});

test("cancels a streamed response when its actual size exceeds the byte ceiling", async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ payload: "x".repeat(128) })));
      controller.enqueue(new TextEncoder().encode("more"));
    },
    cancel() { cancelled = true; }
  }));
  await assert.rejects(() => readBoundedJsonResponse(response, 32), BoundedJsonResponseError);
  assert.equal(cancelled, true);
});
