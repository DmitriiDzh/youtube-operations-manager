// BL-292 (COMPETITOR_THUMBNAILS_PLAN.md AC-CT-06/08/10): the public thumbnail image read. Expected values come from the plan and
// from the file formats themselves (JPEG starts FF D8 FF; WEBP is a RIFF container with the form type "WEBP"), never from a run.
import assert from "node:assert/strict";
import test from "node:test";
import { setDataApiReadsEnabled } from "@/lib/db";
import { detectThumbnailImageType, fetchPublicVideoThumbnail, publicThumbnailUrl } from "@/lib/youtube-read-gateway";

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WEBPVP8 ")]);
const VIDEO = "abcDEF12345";

type Call = { url: string; init: RequestInit | undefined };

function fakeFetch(answer: (url: string, init: RequestInit | undefined) => Promise<Response> | Response) {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return answer(url, init);
  }) as typeof fetch;
  return { impl, calls };
}

test("AC-CT-06: the fixed URLs are YouTube's image host by video id; maxres is tried first and an image answer stops there", async () => {
  assert.equal(publicThumbnailUrl(VIDEO, "maxres"), "https://i.ytimg.com/vi/abcDEF12345/maxresdefault.jpg");
  assert.equal(publicThumbnailUrl(VIDEO, "hq"), "https://i.ytimg.com/vi/abcDEF12345/hqdefault.jpg");
  const { impl, calls } = fakeFetch(() => new Response(JPEG, { status: 200 }));
  const result = await fetchPublicVideoThumbnail(VIDEO, { fetchImpl: impl });
  assert.equal(result.ok, true);
  assert.ok(result.ok);
  assert.equal(result.variant, "maxres");
  assert.equal(result.type, "jpeg");
  assert.deepEqual([...result.bytes], [...JPEG]);
  assert.deepEqual(calls.map((c) => c.url), ["https://i.ytimg.com/vi/abcDEF12345/maxresdefault.jpg"]);
  assert.equal(calls[0].init?.redirect, "error", "redirects are not followed");
});

test("AC-CT-06: a missing maxres (404, even with a placeholder image body) falls back to hq; both missing is not_found", async () => {
  const fallback = fakeFetch((url) => (url.endsWith("maxresdefault.jpg") ? new Response(JPEG, { status: 404 }) : new Response(WEBP, { status: 200 })));
  const result = await fetchPublicVideoThumbnail(VIDEO, { fetchImpl: fallback.impl });
  assert.ok(result.ok);
  assert.equal(result.variant, "hq");
  assert.equal(result.type, "webp");
  assert.equal(fallback.calls.length, 2);

  const missing = fakeFetch(() => new Response("gone", { status: 404 }));
  const none = await fetchPublicVideoThumbnail(VIDEO, { fetchImpl: missing.impl });
  assert.equal(none.ok, false);
  assert.ok(!none.ok);
  assert.equal(none.error, "not_found");
});

test("AC-CT-06: a body that is not a JPEG or WEBP is not_an_image (an HTML page, an empty body, a PNG)", async () => {
  for (const body of [Buffer.from("<html>blocked</html>"), Buffer.alloc(0), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])]) {
    const { impl } = fakeFetch(() => new Response(body, { status: 200 }));
    const result = await fetchPublicVideoThumbnail(VIDEO, { fetchImpl: impl });
    assert.ok(!result.ok);
    assert.equal(result.error, "not_an_image");
  }
  assert.equal(detectThumbnailImageType(JPEG), "jpeg");
  assert.equal(detectThumbnailImageType(WEBP), "webp");
  assert.equal(detectThumbnailImageType(Buffer.from("RIFF0000WAVE")), null);
});

test("AC-CT-06: the byte cap is enforced while reading, with no Content-Length, and by a declared Content-Length", async () => {
  const big = Buffer.concat([JPEG, Buffer.alloc(5000)]);
  const streamed = fakeFetch(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (let i = 0; i < 5; i += 1) controller.enqueue(new Uint8Array(big.subarray(i * 1000, (i + 1) * 1000)));
            controller.enqueue(new Uint8Array(big.subarray(5000)));
            controller.close();
          },
        }),
        { status: 200 }
      )
  );
  const overStream = await fetchPublicVideoThumbnail(VIDEO, { fetchImpl: streamed.impl, maxBytes: 4096 });
  assert.ok(!overStream.ok);
  assert.equal(overStream.error, "too_large");

  const declared = fakeFetch(() => new Response(JPEG, { status: 200, headers: { "content-length": "999999999" } }));
  const overDeclared = await fetchPublicVideoThumbnail(VIDEO, { fetchImpl: declared.impl, maxBytes: 4096 });
  assert.ok(!overDeclared.ok);
  assert.equal(overDeclared.error, "too_large");

  const exact = fakeFetch(() => new Response(Buffer.concat([JPEG, Buffer.alloc(4096 - JPEG.length)]), { status: 200 }));
  assert.equal((await fetchPublicVideoThumbnail(VIDEO, { fetchImpl: exact.impl, maxBytes: 4096 })).ok, true, "exactly the cap is allowed");
});

test("AC-CT-06: a request that does not answer within the timeout is timeout; a network failure is network_error", async () => {
  const hanging = fakeFetch(
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("aborted", "AbortError")));
      })
  );
  const started = Date.now();
  const slow = await fetchPublicVideoThumbnail(VIDEO, { fetchImpl: hanging.impl, timeoutMs: 30 });
  assert.ok(!slow.ok);
  assert.equal(slow.error, "timeout");
  assert.ok(Date.now() - started < 5000);
  assert.equal(hanging.calls.length, 1, "a timeout does not try the next variant");

  const broken = fakeFetch(() => {
    throw new TypeError("fetch failed");
  });
  const failed = await fetchPublicVideoThumbnail(VIDEO, { fetchImpl: broken.impl });
  assert.ok(!failed.ok);
  assert.equal(failed.error, "network_error");
});

test("AC-CT-10: an id that is not an 11-character video id never reaches a URL", async () => {
  const { impl, calls } = fakeFetch(() => new Response(JPEG, { status: 200 }));
  for (const bad of ["../../etc/pa", "abc", "abcDEF12345/", "abcDEF1234%", "abcDEF12345x", "a/b\\c..d.e."]) {
    const result = await fetchPublicVideoThumbnail(bad, { fetchImpl: impl });
    assert.ok(!result.ok);
    assert.equal(result.error, "invalid_video_id");
    assert.throws(() => publicThumbnailUrl(bad, "hq"));
  }
  assert.equal(calls.length, 0);
});

test("AC-CT-08: with Data API reads off nothing is fetched (reads_disabled)", async () => {
  const { impl, calls } = fakeFetch(() => new Response(JPEG, { status: 200 }));
  await setDataApiReadsEnabled(false);
  try {
    const result = await fetchPublicVideoThumbnail(VIDEO, { fetchImpl: impl });
    assert.ok(!result.ok);
    assert.equal(result.error, "reads_disabled");
    assert.equal(calls.length, 0);
  } finally {
    await setDataApiReadsEnabled(true);
  }
});
