import { NextResponse } from "next/server";
import { humanPairingCode, humanRequestOrigin, issueHumanCookie, verifyHumanPairingCode } from "@/lib/human-pairing";
import { hasJsonContentType } from "@/lib/request-security";

const MAX_BODY_BYTES = 2_048;

function response(status: number, body: { ok: true } | { error: string }, retryAfter?: number) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store", ...(retryAfter ? { "Retry-After": String(retryAfter) } : {}) },
  });
}

export async function POST(request: Request) {
  const code = humanPairingCode();
  if (!code) return response(404, { error: "Browser pairing is disabled" });
  const origin = humanRequestOrigin(request);
  if (!origin) return response(403, { error: "Browser pairing requires a trusted same-origin request" });
  if (!hasJsonContentType(request)) return response(415, { error: "Expected application/json" });

  // Bound this small payload even when Content-Length is not available.
  const reader = request.body?.getReader();
  if (!reader) return response(400, { error: "Expected a JSON body" });
  const buffer = new Uint8Array(MAX_BODY_BYTES);
  let size = 0;
  let guess: unknown;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > buffer.length - size) {
        void reader.cancel().catch(() => {});
        return response(413, { error: "Pairing request is too large" });
      }
      buffer.set(value, size);
      size += value.byteLength;
    }
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
    guess = JSON.parse(decoded)?.code;
  } catch {
    return response(400, { error: "Expected a JSON body" });
  } finally {
    reader.releaseLock();
  }

  const result = verifyHumanPairingCode(code, guess);
  if (result.status === 429) return response(429, { error: "Too many attempts" }, result.retryAfter);
  if (result.status === 401) return response(401, { error: "Invalid pairing code" }, result.retryAfter);
  const paired = response(200, { ok: true });
  paired.cookies.set(issueHumanCookie(code, origin));
  return paired;
}
