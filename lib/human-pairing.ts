import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  createAuthThrottleState,
  getAuthRetryAfterMs,
  recordAuthFailure,
  recordAuthSuccess,
  retryAfterSeconds,
} from "./auth-throttle";
import { isApiRequestHostAllowed } from "./request-security";

const MAX_AGE = 30 * 24 * 60 * 60;
const SECURE_COOKIE = "__Host-pi-web-human";
const LOOPBACK_COOKIE = "pi-web-human-loopback";
const STATE = Symbol.for("pi-web:human-pairing:v1");
const RECEIPTS = Symbol.for("pi-web:human-pairing-receipts:v1");
declare const receiptBrand: unique symbol;
export type HumanComposerReceipt = { readonly [receiptBrand]: true };
const shared = globalThis as typeof globalThis & {
  [STATE]?: ReturnType<typeof createAuthThrottleState>;
  [RECEIPTS]?: WeakMap<HumanComposerReceipt, string>;
};
const receipts = shared[RECEIPTS] ??= new WeakMap();

export function humanPairingCode(): string | undefined {
  const code = process.env.PI_WEB_HUMAN_PAIRING_CODE;
  return code && /^[!-~]{32,256}$/.test(code) && code !== process.env.PI_WEB_PASSWORD ? code : undefined;
}

/** A browser POST must name this exact approved origin, including its scheme and port. */
export function humanRequestOrigin(request: Request): URL | undefined {
  const host = request.headers.get("host");
  const origin = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  if (!host || !origin || (fetchSite !== null && fetchSite !== "same-origin")
    || !isApiRequestHostAllowed(request)) return;

  // Next's request URL provides the protocol, including TLS at a trusted reverse proxy.
  // The proxy must preserve Host and overwrite forwarding headers at ingress.
  const protocol = new URL(request.url).protocol;
  if (protocol !== "https:" && protocol !== "http:") return;
  const forwardedProto = request.headers.get("x-forwarded-proto");
  if (forwardedProto !== null && `${forwardedProto}:` !== protocol) return;
  const expected = new URL(`${protocol}//${host}`);
  if (origin !== expected.origin) return;
  if (protocol === "https:" || (protocol === "http:" && (
    expected.hostname === "localhost" || expected.hostname === "[::1]" || /^127\.(?:\d+\.){2}\d+$/.test(expected.hostname)
  ))) return expected;
}

function signature(code: string, origin: URL, payload: string): Buffer {
  // A separate signing domain and the private pairing code keep cookies valid
  // across process restarts without sharing any key with normal Web login.
  const signer = createHmac("sha256", code).update("pi-web:human-cookie:v1").digest();
  return createHmac("sha256", signer).update(origin.origin).update("\0").update(payload).digest();
}

export function verifyHumanPairingCode(code: string, guess: unknown) {
  // Single operator, independent from the main login. No client-controlled IP
  // keys. No await between checking and updating this process-wide throttle.
  const throttle = shared[STATE] ??= createAuthThrottleState();
  const now = Date.now();
  const wait = getAuthRetryAfterMs(now, throttle);
  if (wait > 0) return { status: 429, retryAfter: retryAfterSeconds(wait) } as const;
  const hash = (value: string) => createHash("sha256").update(value).digest();
  if (typeof guess !== "string" || !timingSafeEqual(hash(code), hash(guess))) {
    return { status: 401, retryAfter: retryAfterSeconds(recordAuthFailure(now, throttle)) } as const;
  }
  recordAuthSuccess(throttle);
  return { status: 200 } as const;
}

export function issueHumanCookie(code: string, origin: URL) {
  const secure = origin.protocol === "https:";
  const expires = Math.floor(Date.now() / 1_000) + MAX_AGE;
  const payload = `${expires}.${randomBytes(16).toString("base64url")}`;
  return {
    name: secure ? SECURE_COOKIE : LOOPBACK_COOKIE,
    value: `${payload}.${signature(code, origin, payload).toString("base64url")}`,
    httpOnly: true,
    sameSite: "strict" as const,
    secure,
    path: secure ? "/" : "/api/agent",
    maxAge: MAX_AGE,
  };
}

export function verifyHumanComposer(request: Request, sessionId: string): HumanComposerReceipt | undefined {
  if (request.headers.get("x-pi-web-composer") !== "1") return;
  const code = humanPairingCode();
  if (!code) return;
  const origin = humanRequestOrigin(request);
  if (!origin) return;

  const name = origin.protocol === "https:" ? SECURE_COOKIE : LOOPBACK_COOKIE;
  const prefix = `${name}=`;
  const candidates = (request.headers.get("cookie") ?? "").split(";").map((part) => part.trim())
    .filter((part) => part.startsWith(prefix));
  if (candidates.length !== 1) return;
  const token = /^([1-9]\d{0,11})\.([\w-]{22})\.([\w-]{43})$/.exec(candidates[0].slice(prefix.length));
  if (!token) return;
  const [, expiry, nonce, mac] = token;
  const now = Math.floor(Date.now() / 1_000);
  if (Number(expiry) <= now || Number(expiry) > now + MAX_AGE) return;
  const expected = signature(code, origin, `${expiry}.${nonce}`).toString("base64url");
  if (!timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return;
  const receipt = Object.freeze({}) as HumanComposerReceipt;
  receipts.set(receipt, sessionId);
  return receipt;
}

/** Only a live receipt from the verified route, for this exact session, can be used. */
export function consumeHumanComposerReceipt(receipt: HumanComposerReceipt | undefined, sessionId: string): boolean {
  return receipt !== undefined && receipts.get(receipt) === sessionId && receipts.delete(receipt);
}
