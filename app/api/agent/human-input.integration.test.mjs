import assert from "node:assert/strict";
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

function request(path, body, headers = {}) {
  return new Request(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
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

test("real Pi 1.7.0 reads the origin of an unchanged web composer prompt only in its own hook", async (t) => {
  assert.equal(VERSION, "1.7.0");
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-web-human-")));
  const agent = join(root, "agent");
  const cwd = join(root, "project");
  withEnv(t, { PI_CODING_AGENT_DIR: agent, PI_WEB_DIAG: "0" });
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
  assert.equal(read(a.id), undefined, "the bridge is already available before any send");
  const b = await start();
  const last = ({ id }) => starts.get(id)?.at(-1);
  const settled = ({ w }) => waitFor(() => !w.isRunning() && w.inner.isIdle);
  const events = [];
  a.w.onEvent((event) => events.push(event));
  const post = async ({ id }, message, headers, fields = {}) => {
    const path = `/api/agent/${id}`;
    const res = await send(request(path, { type: "prompt", message, ...fields }, headers), { params: Promise.resolve({ id }) });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(Object.keys(body).sort(), ["data", "success"]);
    assert.equal(body.success, true);
    return body.data;
  };

  await t.test("first and resumed idle requests, reload, and unverified same-text requests", async () => {
    await post(a, "same text", marker);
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

    for (const headers of [{}, { "X-Pi-Web-Composer": "0" }]) {
      await post(a, "same text", headers, { fromWebComposer: true, origin: "human", submissionId: first.submissionId });
      await settled(a);
      assert.equal(last(a).proof, undefined);
    }
    await a.w.send({ type: "prompt", message: "same text", fromWebComposer: true, origin: "human" });
    await settled(a);
    assert.equal(last(a).proof, undefined);

    const beforeReload = loaded;
    await a.w.inner.reload();
    assert.ok(loaded > beforeReload);
    await post(a, "same text", marker);
    await settled(a);
    assert.equal(last(a).proof?.sessionId, a.id);
    assert.notEqual(last(a).proof?.submissionId, first.submissionId);
  });

  await t.test("input changes, templates, and extension-produced prompts remain unknown", async () => {
    for (const [message, expected] of [["rewrite", "plugin replacement"], ["/rewrite-template", "template replacement"], ["/plugin-prompt", "same text"]]) {
      const count = starts.get(a.id).length;
      await post(a, message, marker);
      await waitFor(() => starts.get(a.id).length > count);
      await settled(a);
      assert.equal(last(a).text.trim(), expected);
      assert.equal(last(a).proof, undefined);
    }
    const count = starts.get(a.id).length;
    await post(a, "swallow", marker);
    await settled(a);
    assert.equal(starts.get(a.id).length, count);
  });

  await t.test("a later hook cannot attest images a plugin added after prompt preparation", async () => {
    await post(a, "original image", marker, { images: [image] });
    await settled(a);
    const proof = last(a).proof;
    assert.equal(seenImages.get("original image"), 1);
    assert.deepEqual(Object.keys(proof).sort(), ["origin", "sessionId", "submissionId", "version"]);
    assert.ok(!JSON.stringify(events).includes(proof.submissionId));
    assert.ok(!JSON.stringify(a.w.inner.sessionManager.getEntries()).includes(proof.submissionId));
    assert.ok(!modelContexts.at(-1).includes(proof.submissionId));

    await post(a, "plugin appends an image", marker, { images: [image] });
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
    await post(a, "nested", marker);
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
    const pending = post(a, "held", marker);
    await waitFor(() => last(a).text === "held");
    await post(b, "held elsewhere", marker);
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
    await post(a, "streaming", marker);
    await post(a, "queued human", marker, { streamingBehavior: "followUp" });
    await post(a, "steer command", marker, { type: "steer" });
    await post(a, "follow command", marker, { type: "follow_up" });
    before.release();
    await settled(a);
    for (const [text, source] of [["queued human", "rpc"], ["steer command", "interactive"], ["follow command", "interactive"]]) {
      assert.ok(inputs.some((it) => it.text === text && it.source === source && !it.proof), `expected ${text} to keep source ${source}`);
      assert.ok(!starts.get(a.id).some((it) => it.text === text && it.proof));
    }

    compact = hold();
    const compacting = a.w.send({ type: "compact" });
    await waitFor(() => compact.entered);
    assert.deepEqual(await post(a, "parked human", marker), { queued: true });
    compact.release();
    await compacting;
    await waitFor(() => last(a).text === "parked human");
    await settled(a);
    assert.equal(last(a).proof, undefined);
  });

  await t.test("automatic follow-through, quote expansion and attached chats remain unknown", async () => {
    automaticId = a.id;
    const count = starts.get(a.id).length;
    await post(a, "start automation in test plugin", marker);
    await waitFor(() => last(a).text === "automatic follow-through");
    await settled(a);
    assert.equal(automaticProof, undefined);
    assert.equal(starts.get(a.id)[count].proof?.sessionId, a.id);
    assert.equal(last(a).proof, undefined);

    await post(a, `Please consider [other conversation](#session:${b.id})`, marker);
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
      await post(chat, "same text", marker);
      await settled(chat);
      assert.equal(last(chat).text, "same text");
      assert.equal(last(chat).proof, undefined);
    }
  });
});
