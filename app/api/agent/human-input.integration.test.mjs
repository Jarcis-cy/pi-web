import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager, VERSION } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const fixture = Symbol.for("pi-web:human-submission-test");
const read = (id) => globalThis[Symbol.for("pi-web:human-submission:v1")]?.(id);
const base = "http://localhost:3000";
const marker = { "x-pi-web-composer": "1" };
const code = () => randomBytes(32).toString("base64url");

function request(path, body, headers = {}, origin = base) {
  return new Request(origin + path, {
    method: "POST",
    headers: { host: new URL(origin).host, origin, "content-type": "application/json", "sec-fetch-site": "same-origin", ...headers },
    body: JSON.stringify(body),
  });
}

function withEnv(t, vars) {
  for (const [key, value] of Object.entries(vars)) {
    const original = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
}

function cookie(response, secure) {
  const header = response.headers.get("set-cookie");
  // Never put the issued credential in assertion output.
  assert.ok(header?.includes("HttpOnly"));
  assert.ok(header.includes("SameSite=strict"));
  assert.ok(header.includes("Max-Age=2592000"));
  assert.ok(!/;\s*domain=/i.test(header));
  assert.equal(/;\s*secure\b/i.test(header), secure);
  assert.ok(header.startsWith(secure ? "__Host-pi-web-human=" : "pi-web-human-loopback="));
  assert.ok(header.includes(secure ? "Path=/;" : "Path=/api/agent;"));
  return header.split(";", 1)[0];
}

const { POST: pair } = await jiti.import("../human-input/pair/route.ts");
const pairPath = "/api/human-input/pair";

test("pairing is opt-in, same-origin, independent from login, bounded and rate limited", async (t) => {
  const secret = code();
  const login = code();
  const https = "https://pi-web.local.example";
  withEnv(t, { PI_WEB_HUMAN_PAIRING_CODE: undefined, PI_WEB_ALLOWED_HOSTS: new URL(https).host, PI_WEB_PASSWORD: login });
  assert.equal((await pair(request(pairPath, { code: secret }))).status, 404);
  process.env.PI_WEB_HUMAN_PAIRING_CODE = login;
  assert.equal((await pair(request(pairPath, { code: login }))).status, 404);
  process.env.PI_WEB_HUMAN_PAIRING_CODE = secret;
  const attempt = (headers, origin = base) => pair(request(pairPath, { code: secret }, headers, origin));
  assert.equal((await attempt({ origin: "null" })).status, 403);
  assert.equal((await attempt({ origin: "http://localhost:3001" })).status, 403);
  assert.equal((await attempt({ "sec-fetch-site": "same-site" })).status, 403);
  assert.equal((await attempt({}, "http://pi-web.local.example")).status, 403);
  assert.equal((await attempt({ "x-forwarded-proto": "https" }, "http://pi-web.local.example")).status, 403);
  assert.equal((await attempt({}, "https://untrusted.local.example")).status, 403);
  assert.equal((await attempt({ "content-type": "text/plain" })).status, 415);
  assert.equal((await pair(request(pairPath, { code: "X".repeat(2_048) }))).status, 413);

  const remote = await attempt({ "x-forwarded-proto": "https" }, https);
  assert.equal(remote.status, 200);
  assert.deepEqual(await remote.json(), { ok: true });
  assert.equal(remote.headers.get("cache-control"), "no-store");
  const sessionCookie = cookie(remote, true);
  const { consumeHumanComposerReceipt, verifyHumanComposer } = await jiti.import("../../../lib/human-pairing.ts");
  const check = () => verifyHumanComposer(request("/api/agent/id", {}, { ...marker, cookie: sessionCookie }, https), "id");
  const receipt = check();
  assert.ok(receipt);
  assert.equal(consumeHumanComposerReceipt(receipt, "different-id"), false);
  assert.equal(consumeHumanComposerReceipt(receipt, "id"), true);
  assert.equal(consumeHumanComposerReceipt(receipt, "id"), false);
  const restart = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { readFileSync } from 'node:fs';
    import { createJiti } from 'jiti';
    const [origin, cookie, code] = JSON.parse(readFileSync(0, 'utf8'));
    process.env.PI_WEB_HUMAN_PAIRING_CODE = code;
    const { verifyHumanComposer } = await createJiti(import.meta.url).import('./lib/human-pairing.ts');
    const req = new Request(origin + '/api/agent/id', {
      method: 'POST', headers: { host: new URL(origin).host, origin, 'x-pi-web-composer': '1', cookie },
    });
    process.exitCode = verifyHumanComposer(req, 'id') ? 0 : 1;
  `], { input: JSON.stringify([https, sessionCookie, secret]), timeout: 5_000 });
  assert.equal(restart.status, 0, "the same cookie verifies in a fresh process");
  process.env.PI_WEB_HUMAN_PAIRING_CODE = code();
  assert.equal(check(), undefined);
  process.env.PI_WEB_HUMAN_PAIRING_CODE = secret;

  const clock = Date.now();
  const now = t.mock.method(Date, "now", () => clock);
  const failures = await Promise.all([pair(request(pairPath, { code: login })), pair(request(pairPath, { code: login }))]);
  assert.deepEqual(failures.map((r) => r.status).sort(), [401, 429]);
  assert.ok(failures.every((r) => r.headers.get("retry-after") && !r.headers.has("set-cookie")));
  assert.equal((await attempt({})).status, 429, "the right code cannot bypass the cooldown");
  now.mock.mockImplementation(() => clock + 2_000);
  const local = await attempt({});
  assert.equal(local.status, 200);
  cookie(local, false);
  now.mock.mockImplementation(() => clock + 30 * 24 * 60 * 60 * 1_000);
  assert.equal(check(), undefined);
});

function hold() {
  let release;
  const done = new Promise((resolve) => { release = resolve; });
  return { done, release };
}

async function waitFor(check) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail("test session did not reach the expected state");
}

const answer = () => fauxAssistantMessage([fauxText("fixture answer")]);
const image = {
  type: "image", mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAE0lEQVQImWP4z8DwnwGM/zMwAAAf7gP9qS/A4gAAAABJRU5ErkJggg==",
};

test("real Pi 1.7.0 reads only an unchanged, approved user opening in its own hook", async (t) => {
  assert.equal(VERSION, "1.7.0");
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-web-human-")));
  const agent = join(root, "agent");
  const cwd = join(root, "project");
  const secret = code();
  const login = code();
  withEnv(t, { PI_CODING_AGENT_DIR: agent, PI_WEB_HUMAN_PAIRING_CODE: undefined, PI_WEB_PASSWORD: login, PI_WEB_DIAG: "0" });
  await Promise.all([mkdir(join(agent, "extensions"), { recursive: true }), mkdir(join(agent, "prompts"), { recursive: true }), mkdir(cwd)]);
  await writeFile(join(agent, "settings.json"), JSON.stringify({ compaction: { enabled: false, keepRecentTokens: 1 } }));
  await writeFile(join(agent, "prompts", "rewrite-template.md"), "template replacement\n");
  await writeFile(join(agent, "extensions", "observe.ts"), 'export default (pi) => globalThis[Symbol.for("pi-web:human-submission-test")].install(pi);');
  const starts = new Map();
  const inputs = [];
  const sessions = [];
  const nestedCallbacks = [];
  const seenImages = new Map();
  let outerSessionId;
  let nestedSessionId;
  let nested;
  let continuation;
  let before;
  let compact;
  let automaticId;
  let automaticProof;
  let loaded = 0;
  let wasReaderAvailable = false;
  t.after(async () => {
    before?.release();
    continuation?.release();
    compact?.release();
    await Promise.all(sessions.map((w) => w.shutdown()));
    delete globalThis[fixture];
    await rm(root, { recursive: true, force: true });
  });
  globalThis[fixture] = { install(pi) {
    loaded++;
    wasReaderAvailable = typeof globalThis[Symbol.for("pi-web:human-submission:v1")] === "function";
    pi.on("input", async (event, ctx) => {
      inputs.push({ text: event.text, source: event.source, proof: read(ctx.sessionManager.getSessionId()) });
      if (event.text === "rewrite") return { action: "transform", text: "plugin replacement" };
      if (event.text === "swallow") return { action: "handled" };
    });
    pi.registerCommand("plugin-prompt", { handler: async () => { pi.sendUserMessage("same text"); } });
    const sampleNested = (kind, ctx) => {
      if (ctx.sessionManager.getSessionId() === nestedSessionId) {
        nestedCallbacks.push({ kind, proof: read(outerSessionId) });
      }
    };
    pi.registerTool({
      name: "probe_nested", label: "Probe nested", description: "Sample the test run context",
      parameters: { type: "object", properties: {} },
      async execute(_id, _args, _signal, _onUpdate, ctx) {
        sampleNested("execute", ctx);
        return { content: [{ type: "text", text: "sampled" }], details: undefined };
      },
    });
    pi.on("tool_call", (_event, ctx) => { sampleNested("tool_call", ctx); });
    pi.on("message_end", (event, ctx) => {
      if (event.message.role === "assistant") sampleNested("assistant", ctx);
    });
    pi.on("session_before_compact", async (event, ctx) => {
      if (!compact) return;
      assert.equal(read(ctx.sessionManager.getSessionId()), undefined);
      compact.entered = true;
      await compact.done;
      return { compaction: { summary: "fixture summary", firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: 10 } };
    });
    pi.on("agent_settled", (_event, ctx) => {
      const id = ctx.sessionManager.getSessionId();
      if (id !== automaticId) return;
      automaticId = undefined;
      automaticProof = read(id);
      pi.sendUserMessage("automatic follow-through");
    });
    // Registered before the reader hook, like a plugin that alters shared attachments.
    pi.on("before_agent_start", (event) => {
      if (event.prompt === "plugin appends an image") event.images?.push({ ...image });
    });
    pi.on("before_agent_start", async (event, ctx) => {
      const id = ctx.sessionManager.getSessionId();
      const proof = read(id);
      if (event.images?.length) seenImages.set(event.prompt, event.images.length);
      const list = starts.get(id) ?? [];
      list.push({ text: event.prompt, type: event.messageType, proof, foreign: read("other-id"), keys: Object.keys(event).sort() });
      starts.set(id, list);
      if (event.prompt === "nested" && proof) {
        await nested();
        continuation.afterNested = read(id);
        void continuation.done.then(() => { continuation.observed = read(id); continuation.ran = true; });
      }
      if (event.prompt === "held" && before) await before.done;
    });
  } };

  const { POST: ensure } = await jiti.import("./new/route.ts");
  const { POST: send } = await jiti.import("./[id]/route.ts");
  const { getRpcSession, startRpcSession } = await jiti.import("../../../lib/rpc-manager.ts");
  const { createWebSessionToken, PI_WEB_SESSION_COOKIE } = await jiti.import("../../../lib/web-auth.ts");
  const modelContexts = [];
  const configure = async (w) => {
    sessions.push(w);
    await w.waitUntilReady();
    const faux = fauxProvider({ models: [{ id: "fake-human-input" }] });
    w.inner.modelRuntime.registerNativeProvider(faux.provider);
    await w.inner.setModel(faux.getModel("fake-human-input"));
    faux.setResponses(Array.from({ length: 40 }, () => (context) => {
      modelContexts.push(JSON.stringify(context));
      return answer();
    }));
    return { w, id: w.sessionId, faux };
  };
  const start = async () => {
    const response = await ensure(request("/api/agent/new", { cwd, type: "ensure_session" }));
    assert.equal(response.status, 200);
    const { sessionId: id } = await response.json();
    return configure(getRpcSession(id));
  };
  const a = await start();
  assert.ok(wasReaderAvailable);
  assert.equal(read(a.id), undefined, "the bridge exists even before pairing");
  const b = await start();
  process.env.PI_WEB_HUMAN_PAIRING_CODE = secret;
  const paired = { ...marker, cookie: cookie(await pair(request(pairPath, { code: secret })), false) };
  const last = ({ id }) => starts.get(id)?.at(-1);
  const settled = ({ w }) => waitFor(() => !w.isRunning() && w.inner.isIdle);
  const events = [];
  a.w.onEvent((event) => events.push(event));
  const post = async ({ id }, message, headers, fields = {}, origin = base) => {
    const path = `/api/agent/${id}`;
    const res = await send(request(path, { type: "prompt", message, ...fields }, headers, origin), { params: Promise.resolve({ id }) });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(Object.keys(body).sort(), ["data", "success"]);
    assert.equal(body.success, true);
    return body.data;
  };

  await t.test("first and resumed idle requests, reload, and unverified same-text requests", async () => {
    await post(a, "same text", paired);
    await settled(a);
    const first = last(a).proof;
    assert.deepEqual(first && { ...first, submissionId: "opaque" }, { version: 1, origin: "human", sessionId: a.id, submissionId: "opaque" });
    assert.match(first.submissionId, /^[0-9a-f-]{36}$/);
    assert.equal(last(a).foreign, undefined);
    assert.deepEqual(last(a).keys, ["images", "messageType", "prompt", "systemPrompt", "systemPromptOptions", "type"]);
    assert.ok(!JSON.stringify(events).includes(first.submissionId));
    assert.ok(!JSON.stringify(a.w.inner.sessionManager.getEntries()).includes(first.submissionId));
    assert.ok(!JSON.stringify(a.w.inner.messages).includes(first.submissionId));
    assert.equal(modelContexts.length, 1);
    assert.ok(!modelContexts[0].includes(first.submissionId));
    assert.equal(read(a.id), undefined);

    for (const [headers, origin] of [
      [{ cookie: paired.cookie }],
      [marker],
      [{ ...marker, authorization: `Basic ${Buffer.from(":" + login).toString("base64")}` }],
      [{ ...marker, cookie: `${PI_WEB_SESSION_COOKIE}=${createWebSessionToken(login)}` }],
      [{ ...paired, origin: "null" }],
      [{ ...paired, "sec-fetch-site": "same-site" }],
      [{ ...paired, cookie: paired.cookie.slice(0, -1) + (paired.cookie.endsWith("A") ? "B" : "A") }],
      [{ ...paired, cookie: `${paired.cookie}; ${paired.cookie}` }],
      [paired, "http://localhost:3001"],
    ]) {
      await post(a, "same text", headers, { origin: "human", submissionId: first.submissionId }, origin);
      await settled(a);
      assert.equal(last(a).proof, undefined);
    }
    await a.w.send({ type: "prompt", message: "same text", verifiedHuman: true, origin: "human" });
    await settled(a);
    assert.equal(last(a).proof, undefined);
    await a.w.send({ type: "prompt", message: "same text" }, true);
    await settled(a);
    assert.equal(last(a).proof, undefined, "an internal boolean cannot stand in for a verified request");

    const beforeReload = loaded;
    await a.w.inner.reload();
    assert.ok(loaded > beforeReload);
    await post(a, "same text", paired);
    await settled(a);
    assert.equal(last(a).proof?.sessionId, a.id);
    assert.notEqual(last(a).proof?.submissionId, first.submissionId);
  });

  await t.test("input changes, templates, and extension-produced prompts remain unknown", async () => {
    for (const [message, expected] of [["rewrite", "plugin replacement"], ["/rewrite-template", "template replacement"], ["/plugin-prompt", "same text"]]) {
      const count = starts.get(a.id).length;
      await post(a, message, paired);
      await waitFor(() => starts.get(a.id).length > count);
      await settled(a);
      assert.equal(last(a).text.trim(), expected);
      assert.equal(last(a).proof, undefined);
    }
    const count = starts.get(a.id).length;
    await post(a, "swallow", paired);
    await settled(a);
    assert.equal(starts.get(a.id).length, count);
  });

  await t.test("a later hook cannot attest images a plugin added after prompt preparation", async () => {
    await post(a, "original image", paired, { images: [image] });
    await settled(a);
    const proof = last(a).proof;
    assert.equal(seenImages.get("original image"), 1);
    assert.deepEqual(Object.keys(proof).sort(), ["origin", "sessionId", "submissionId", "version"]);
    assert.ok(!JSON.stringify(events).includes(proof.submissionId));
    assert.ok(!JSON.stringify(a.w.inner.sessionManager.getEntries()).includes(proof.submissionId));
    assert.ok(!modelContexts.at(-1).includes(proof.submissionId));

    await post(a, "plugin appends an image", paired, { images: [image] });
    await settled(a);
    assert.equal(seenImages.get("plugin appends an image"), 2);
    assert.equal(last(a).proof, undefined);
  });

  await t.test("nested, concurrent and detached hooks do not share context", async () => {
    continuation = hold();
    // The nested SDK call starts in the async context of A's verified hook.
    outerSessionId = a.id;
    nestedSessionId = b.id;
    b.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("probe_nested", {})], { stopReason: "toolUse" }),
      ...Array.from({ length: 10 }, answer),
    ]);
    nested = () => b.w.inner.prompt("nested script");
    await post(a, "nested", paired);
    await settled(a);
    nestedSessionId = undefined;
    const outerProof = last(a).proof;
    assert.equal(outerProof?.sessionId, a.id);
    assert.equal(last(b).proof, undefined);
    assert.equal(continuation.afterNested, outerProof);
    assert.deepEqual(new Set(nestedCallbacks.map(({ kind }) => kind)), new Set(["tool_call", "execute", "assistant"]));
    assert.ok(nestedCallbacks.every(({ proof }) => proof === undefined));
    continuation.release();
    await waitFor(() => continuation.ran);
    assert.equal(continuation.observed, undefined);

    before = hold();
    const pending = post(a, "held", paired);
    await waitFor(() => last(a).text === "held");
    await post(b, "held elsewhere", paired);
    assert.equal(last(b).proof?.sessionId, b.id);
    assert.notEqual(last(b).proof?.submissionId, last(a).proof?.submissionId);
    assert.equal(read(a.id), undefined);
    before.release();
    await pending;
    await Promise.all([settled(a), settled(b)]);
  });

  await t.test("stream steering and follow-up, and a prompt parked for compaction", async () => {
    before = hold();
    a.faux.setResponses([async () => { await before.done; return answer(); }, ...Array.from({ length: 12 }, answer)]);
    await post(a, "streaming", paired);
    await post(a, "queued human", paired, { streamingBehavior: "followUp" });
    await post(a, "steer command", paired, { type: "steer" });
    await post(a, "follow command", paired, { type: "follow_up" });
    before.release();
    await settled(a);
    for (const [text, source] of [["queued human", "rpc"], ["steer command", "interactive"], ["follow command", "interactive"]]) {
      assert.ok(inputs.some((it) => it.text === text && it.source === source && !it.proof), `expected ${text} to keep source ${source}`);
      assert.ok(!starts.get(a.id).some((it) => it.text === text && it.proof));
    }

    compact = hold();
    const compacting = a.w.send({ type: "compact" });
    await waitFor(() => compact.entered);
    assert.deepEqual(await post(a, "parked human", paired), { queued: true });
    compact.release();
    await compacting;
    await waitFor(() => last(a).text === "parked human");
    await settled(a);
    assert.equal(last(a).proof, undefined);
  });

  await t.test("automatic follow-through, quote expansion and attached chats remain unknown", async () => {
    automaticId = a.id;
    const count = starts.get(a.id).length;
    await post(a, "start automation in test plugin", paired);
    await waitFor(() => last(a).text === "automatic follow-through");
    await settled(a);
    assert.equal(automaticProof, undefined);
    assert.equal(starts.get(a.id)[count].proof?.sessionId, a.id);
    assert.equal(last(a).proof, undefined);

    await post(a, `Please consider [other conversation](#session:${b.id})`, paired);
    await settled(a);
    assert.match(last(a).text, /<session-reference /);
    assert.equal(last(a).proof, undefined);

    const { createSideSession } = await jiti.import("../../../lib/session-fork.ts");
    const { SUBAGENT_META_TYPE } = await jiti.import("../../../lib/subagents.ts");
    const side = createSideSession(a.w.sessionFile);
    const child = SessionManager.create(cwd);
    child.appendCustomEntry(SUBAGENT_META_TYPE, {
      version: 1, parentSessionId: a.id, parentSessionPath: a.w.sessionFile,
      resourceSnapshot: { version: 1, appendSystemPrompt: [], tools: ["read"], loadExtensions: true, loadSkills: false },
    });
    child.appendMessage(answer());
    for (const [id, path] of [[side.sessionId, side.path], [child.getSessionId(), child.getSessionFile()]]) {
      const chat = await configure((await startRpcSession(id, path)).session);
      await post(chat, "same text", paired);
      await settled(chat);
      assert.equal(last(chat).text, "same text");
      assert.equal(last(chat).proof, undefined);
    }
  });
});
