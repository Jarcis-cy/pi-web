import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { renderHook } from "./__fixtures__/react-hook-shim.mjs";

const shim = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shim } });
const { useAgentSession } = await jiti.import("./useAgentSession.ts");

const A = "/project A/#中文";
const B = "/project B";
const old = { id: "retired", displayName: "Recorded label" };
const frontend = { id: "frontend", label: "Project A frontend" };
const backend = { id: "backend", label: "Project B backend" };
const preferenceKey = "pi-web:newSessionPersonaId";
const json = (body, init) => Response.json(body, init);
const settle = () => new Promise((resolve) => setImmediate(resolve));

function setup(t, preferred = null) {
  const storage = new Map(preferred ? [[preferenceKey, preferred]] : []);
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  globalThis.window = Object.assign(new EventTarget(), {
    localStorage: { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage), removeItem: storage.delete.bind(storage) },
  });
  const requests = [];
  const creates = [];
  const writes = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url, "http://pi.test");
    if (pathname === "/api/agent/personas") {
      const { promise, resolve } = Promise.withResolvers();
      // Deliberately deliver replies even after abort, like a pending JSON read.
      requests.push({ cwd: searchParams.get("cwd"), signal: init.signal, reply: (personas) => resolve(json({ personas })), fail: () => resolve(json({}, { status: 503 })) });
      return promise;
    }
    if (pathname === "/api/models") return json({ models: {}, modelList: [] });
    if (pathname === "/api/agent/new") {
      creates.push(JSON.parse(init.body));
      return json({ sessionId: "new-session" });
    }
    if (pathname === "/api/sessions/history" && !init.method) return json({
      sessionId: "history", tree: [], leafId: null,
      context: { messages: [], entryIds: [], thinkingLevel: "off", persona: old },
    });
    if (pathname === "/api/sessions/history/state") return json({ running: false, state: { persona: null } });
    if (pathname === "/api/agent/history/lease") return json({ running: false });
    if (pathname === "/api/agent/new-session") return json({ success: true, data: { systemPrompt: "" } });
    if (init.method && init.method !== "GET") writes.push(pathname);
    return json({});
  });

  function mount(cwd, session = null) {
    let loadSystemInfo;
    const props = {
      newSessionCwd: session ? null : cwd, newSessionDraftKey: session ? null : "new:draft", session,
      onSystemInfoLoaderChange: (load) => { loadSystemInfo = load; },
    };
    const hook = renderHook(useAgentSession, props);
    t.after(() => hook.unmount());
    return { hook, switchTo: (next) => hook.rerender({ ...props, newSessionCwd: next }), create: () => loadSystemInfo() };
  }
  return { storage, requests, creates, writes, mount };
}

test("a new cwd hides previous choices immediately and creates without an unconfirmed persona", async (t) => {
  const { mount, requests, creates, storage } = setup(t);
  const { hook, switchTo, create } = mount(A);
  assert.equal(requests[0].cwd, A);
  requests[0].reply([frontend]);
  await settle();
  hook.flush();
  hook.result.setNewSessionPersona(frontend.id);
  hook.flush();
  assert.equal(hook.result.newSessionPersonaId, frontend.id);
  const stalePick = hook.result.setNewSessionPersona;

  switchTo(B);
  assert.equal(hook.result.personaOptions, null);
  assert.equal(hook.result.newSessionPersonaId, null);
  stalePick(frontend.id);
  await create();
  assert.equal(creates[0].cwd, B);
  assert.equal("personaId" in creates[0], false);

  assert.equal(requests[1].cwd, B);
  requests[1].reply([backend]);
  await settle();
  hook.flush();
  assert.deepEqual(hook.result.personaOptions, [backend]);
  assert.equal(hook.result.newSessionPersonaId, null);
  assert.equal(storage.has(preferenceKey), false);
});

test("late replies cannot replace the current list, even when returning to the same cwd", async (t) => {
  const { mount, requests, storage } = setup(t, frontend.id);
  const { hook, switchTo } = mount(A);
  switchTo(B);
  switchTo(A);
  assert.deepEqual(requests.map(({ cwd, signal }) => [cwd, signal.aborted]), [[A, true], [B, true], [A, false]]);
  requests[2].reply([frontend]);
  await settle();
  hook.flush();
  requests[0].reply([]);
  requests[1].reply([backend]);
  await settle();
  hook.flush();
  assert.deepEqual(hook.result.personaOptions, [frontend]);
  assert.equal(hook.result.newSessionPersonaId, frontend.id);
  assert.equal(storage.get(preferenceKey), frontend.id);
});

test("the same id is kept only when the destination confirms it; an empty list clears it", async (t) => {
  const { mount, requests, creates, storage } = setup(t, frontend.id);
  const newLabel = { ...frontend, label: "Project B frontend" };
  const { hook, create } = mount(B);
  requests[0].reply([newLabel]);
  await settle();
  hook.flush();
  assert.deepEqual(hook.result.personaOptions, [newLabel]);
  assert.equal(hook.result.newSessionPersonaId, frontend.id);
  await create();
  assert.equal(creates[0].personaId, frontend.id);
  assert.equal(creates[0].cwd, B);

  const empty = mount(A);
  requests[1].reply([]);
  await settle();
  empty.hook.flush();
  assert.deepEqual(empty.hook.result.personaOptions, []);
  assert.equal(empty.hook.result.newSessionPersonaId, null);
  assert.equal(storage.has(preferenceKey), false);
});

test("a failed list cannot authorize a stored id for the creation request", async (t) => {
  const { mount, requests, creates, storage } = setup(t, frontend.id);
  const { hook, create } = mount(B);
  requests[0].fail();
  await settle();
  hook.flush();
  assert.equal(hook.result.newSessionPersonaId, null);
  assert.equal(hook.result.personaOptions, null);
  await create();
  assert.equal("personaId" in creates[0], false);
  assert.equal(storage.get(preferenceKey), frontend.id);
});

test("changing the next identity in history leaves the removed recorded identity alone", async (t) => {
  const { mount, requests, creates, writes, storage } = setup(t);
  const history = mount(A, { id: "history", cwd: A, path: "/history.jsonl" });
  await settle();
  history.hook.flush();
  assert.deepEqual(history.hook.result.sessionPersona, old);
  assert.equal(history.hook.result.personaOptions, null);
  requests[0].reply([frontend]);
  await settle();
  history.hook.flush();
  history.hook.result.setNewSessionPersona(frontend.id);
  history.hook.flush();
  assert.equal(history.hook.result.newSessionPersonaId, frontend.id);
  assert.deepEqual(history.hook.result.sessionPersona, old);
  assert.deepEqual(creates, []);
  assert.deepEqual(writes, []);

  const next = mount(A);
  requests[1].reply([frontend]);
  await settle();
  next.hook.flush();
  assert.equal(next.hook.result.newSessionPersonaId, frontend.id);
  next.hook.result.setNewSessionPersona(null);
  await next.create();
  assert.equal("personaId" in creates[0], false);
  assert.equal(storage.has(preferenceKey), false);
});
