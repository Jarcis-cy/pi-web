import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { ProjectTrustStore, SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const base = "http://localhost/api";
const rosterStart = "<!-- crew:roster:start -->";
const rosterEnd = "<!-- crew:roster:end -->";
const row = (id, label) => `| \`${id}\` | ${label} | 项目职责 |`;

async function file(dir, name, contents) {
  const target = join(dir, name);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, contents);
}

async function team(cwd, rows, roleIds) {
  await file(cwd, ".team/manifest.json", '{"schema_version":1,"project_id":"test"}');
  await file(cwd, ".team/TEAM.md", [
    row("outside-marker", "未登记"),
    rosterStart,
    "| 角色名 | 岗位名称 | 职责范围 |",
    "| --- | --- | --- |",
    ...rows,
    rosterEnd,
  ].join("\r\n"));
  for (const id of roleIds) await file(cwd, ".team/roles/" + id + "/ROLE.md", "# " + id);
}

async function profile(dir, id, label, prompt, options = "") {
  await file(dir, id + ".md", "---\nname: " + id + "\ndisplay_name: " + label + "\ntools: read\n" + options + "---\n" + prompt);
}

function post(route, body) {
  return new Request(base + route, { method: "POST", body: JSON.stringify(body) });
}

test("project personas use the same authorized roster for listing and real session starts", async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), "pi-web-personas-"));
  const root = await realpath(tmp);
  const agent = join(root, "agent");
  const original = process.env.PI_CODING_AGENT_DIR;
  const previousDiag = process.env.PI_WEB_DIAG;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.PI_WEB_DIAG = "0";
  /** @type {Set<import("../../../lib/rpc-manager.ts").AgentSessionWrapper>} */
  const sessions = new Set();
  t.after(async () => {
    try {
      await Promise.all([...sessions].map((session) => session.shutdown()));
    } finally {
      if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = original;
      if (previousDiag === undefined) delete process.env.PI_WEB_DIAG;
      else process.env.PI_WEB_DIAG = previousDiag;
      await rm(tmp, { recursive: true, force: true });
    }
  });

  const a = join(root, "project-a");
  const b = join(root, "project-b");
  const empty = join(root, "empty-crew");
  const legacy = join(root, "legacy");
  const outside = join(root, "unselected");
  const duplicateId = "shared";
  const globalPrompt = "GLOBAL PROJECT FACTS SENTINEL";
  await team(a, [
    row("project-only", "本项目 \\| 专属"),
    row(duplicateId, "甲方岗位"),
    row("project-only", "重复行"),
    row("file-missing", "角色说明缺失"),
    row("../project-b", "无效路径"),
  ], ["project-only", duplicateId, "vuln-review", "outside-marker"]);
  await team(b, [row(duplicateId, "乙方岗位"), row("router", "乙方统筹")], [duplicateId, "router"]);
  await team(empty, [], []);
  // A manifest without even a generated roster must also stay empty.
  await file(outside, ".team/manifest.json", "{}");
  await mkdir(legacy);
  await file(agent, "settings.json", "{}");
  for (const [id, label] of [[duplicateId, "全局岗位"], ["vuln-review", "漏洞审核"], ["fleet-ops", "运维"]]) {
    await profile(join(agent, "agents"), id, label, globalPrompt);
  }
  await profile(join(agent, "agents"), "disabled", "已关闭", "disabled prompt", "enabled: false\n");
  await profile(join(legacy, ".pi", "agents"), "Shared", "旧项目覆盖岗位", "LEGACY PROJECT PROMPT");
  await profile(join(legacy, ".pi", "agents"), "fleet-ops", "项目关闭运维", "disabled override", "enabled: false\n");
  new ProjectTrustStore(agent).set(legacy, true);

  const { GET } = /** @type {typeof import("./personas/route.ts")} */ (
    await jiti.import("./personas/route.ts")
  );
  const { POST: validate } = /** @type {typeof import("../cwd/validate/route.ts")} */ (
    await jiti.import("../cwd/validate/route.ts")
  );
  const { POST: create } = /** @type {typeof import("./new/route.ts")} */ (
    await jiti.import("./new/route.ts")
  );
  const { getRpcSession, startRpcSession } = /** @type {typeof import("../../../lib/rpc-manager.ts")} */ (
    await jiti.import("../../../lib/rpc-manager.ts")
  );
  const { PERSONA_META_TYPE, readPersonaMetadata } = /** @type {typeof import("../../../lib/persona-session.ts")} */ (
    await jiti.import("../../../lib/persona-session.ts")
  );
  const { readSessionToolSelection } = /** @type {typeof import("../../../lib/session-tool-selection.ts")} */ (
    await jiti.import("../../../lib/session-tool-selection.ts")
  );
  const { listSubagentProfiles } = /** @type {typeof import("../../../lib/subagents.ts")} */ (
    await jiti.import("../../../lib/subagents.ts")
  );

  const list = (cwd = undefined) => GET(new Request(base + "/agent/personas" + (cwd === undefined ? "" : "?cwd=" + encodeURIComponent(cwd))));
  const validateCwd = async (cwd) => {
    const response = await validate(post("/cwd/validate", { cwd }));
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).cwd, cwd);
  };
  const choices = async (cwd) => {
    const response = await list(cwd);
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).personas;
  };
  const createPersona = (cwd, personaId, options = {}) => create(post("/agent/new", { cwd, type: "ensure_session", personaId, ...options }));
  const start = async (cwd, id, options = {}) => {
    const response = await createPersona(cwd, id, options);
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json();
    const session = getRpcSession(body.sessionId);
    assert.ok(session);
    sessions.add(session);
    await session.waitUntilReady();
    const entries = session.inner.sessionManager.getEntries();
    return { session, persona: readPersonaMetadata(entries), toolNames: readSessionToolSelection(entries) };
  };

  await t.test("only allowed directories are readable; choosing a new directory grants access", async () => {
    assert.equal((await list()).status, 400);
    assert.equal((await list(a)).status, 403);
    assert.equal((await list(a)).status, 403, "GET did not grant itself access");
    assert.equal((await createPersona(a, "project-only")).status, 403);
    await validateCwd(a);
    assert.equal((await list(join(a, ".team", "TEAM.md"))).status, 400);
    assert.equal((await list(a + sep + ".." + sep + basename(a))).status, 403);
    for (const cwd of [b, empty, legacy]) await validateCwd(cwd);
    assert.equal((await list(outside)).status, 403);
  });

  await t.test("two projects follow their own roster order and labels, and empty teams do not fall back", async () => {
    assert.deepEqual(await choices(a), [
      { id: "project-only", label: "本项目 | 专属" },
      { id: duplicateId, label: "甲方岗位" },
    ]);
    assert.deepEqual(await choices(b), [
      { id: duplicateId, label: "乙方岗位" },
      { id: "router", label: "乙方统筹" },
    ]);
    assert.deepEqual(await choices(empty), []);
    assert.ok(listSubagentProfiles(a).some(({ name }) => name === "vuln-review"), "the subagent's own profiles are unchanged");
  });

  await t.test("project-only roles start real sessions; a same-name profile contributes only its tool pin", async () => {
    assert.ok(!listSubagentProfiles(a).some(({ name }) => name === "project-only"));
    const own = await start(a, "project-only");
    assert.equal(own.persona.personaId, "project-only");
    assert.equal(own.persona.displayName, "本项目 | 专属");
    assert.ok(own.session.inner.systemPrompt.includes(join(a, ".team", "roles", "project-only") + "/ROLE.md"));
    assert.equal(own.toolNames, undefined);

    const shared = await start(a, duplicateId);
    assert.equal(shared.persona.displayName, "甲方岗位");
    assert.ok(!shared.persona.appendSystemPrompt.includes(globalPrompt));
    assert.ok(!shared.session.inner.systemPrompt.includes(globalPrompt));
    assert.ok(!shared.session.inner.systemPrompt.includes(b));
    assert.deepEqual(shared.toolNames, ["read"]);

    const explicit = await start(b, duplicateId, { toolNames: [] });
    assert.equal(explicit.persona.displayName, "乙方岗位");
    assert.deepEqual(explicit.toolNames, []);
    assert.ok(explicit.session.isChatOnly());
    const router = await start(b, "router");
    assert.ok(router.persona.appendSystemPrompt.includes(join(b, ".team") + "/BRIEF.md"));
  });

  await t.test("direct new-session requests cannot select an unregistered ID; no persona still works", async () => {
    for (const [cwd, id] of [[a, "vuln-review"], [a, "outside-marker"], [a, "fleet-ops"], [b, "project-only"], [empty, duplicateId]]) {
      const response = await createPersona(cwd, id, { type: "prompt" });
      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), { error: "Unknown persona: " + id, code: "prompt_rejected", accepted: false });
    }
    assert.equal((await start(empty, undefined)).persona, null);
  });

  await t.test("a directory without a team uses enabled effective profiles only and the displayed ID starts that same role", async () => {
    const legacyChoices = await choices(legacy);
    assert.equal(legacyChoices.filter(({ id }) => id.toLowerCase() === duplicateId).length, 1);
    assert.deepEqual(legacyChoices.find(({ id }) => id.toLowerCase() === duplicateId), { id: "Shared", label: "旧项目覆盖岗位" });
    assert.ok(legacyChoices.some(({ id }) => id === "vuln-review"));
    assert.ok(legacyChoices.some(({ id }) => id === "general-purpose"));
    assert.ok(!legacyChoices.some(({ id }) => id === "disabled" || id === "fleet-ops"));
    const selected = await start(legacy, "Shared");
    assert.equal(selected.persona.displayName, "旧项目覆盖岗位");
    assert.match(selected.persona.appendSystemPrompt, /^LEGACY PROJECT PROMPT/);
    for (const id of ["disabled", "fleet-ops"]) {
      const response = await createPersona(legacy, id);
      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), { error: "Unknown persona: " + id });
    }
  });

  await t.test("an existing session with old persona metadata reopens after the role is excluded", async () => {
    const manager = SessionManager.create(a, join(agent, "sessions", "legacy-fixture"));
    const old = {
      version: 1,
      personaId: "vuln-review",
      displayName: "此前的岗位",
      appendSystemPrompt: "PREEXISTING PERSONA PROMPT",
      createdAt: "2026-01-01T00:00:00Z",
    };
    manager.appendCustomEntry(PERSONA_META_TYPE, old);
    manager.appendMessage({ role: "user", content: "prior turn", timestamp: Date.now() });
    manager.appendMessage(fauxAssistantMessage("prior answer"));
    const { session } = await startRpcSession(manager.getSessionId(), manager.getSessionFile(), undefined);
    sessions.add(session);
    await session.waitUntilReady();
    assert.deepEqual(readPersonaMetadata(session.inner.sessionManager.getEntries()), old);
    assert.ok(session.inner.systemPrompt.includes(old.appendSystemPrompt));
  });

  await t.test("the selected directory cannot inherit roles via ancestors or links", async () => {
    const nested = join(a, "nested");
    await mkdir(nested);
    assert.ok(!(await choices(nested)).some(({ id }) => id === "project-only"));

    const teamLink = join(root, "linked-team");
    const rolesLink = join(root, "linked-roles");
    const rosterLink = join(root, "linked-roster");
    const cwdLink = join(a, "linked-project");
    await mkdir(teamLink);
    await team(rolesLink, [row("project-only", "外部目录")], []);
    await team(rosterLink, [], ["project-only"]);
    await rm(join(rosterLink, ".team", "TEAM.md"));
    await symlink(join(a, ".team"), join(teamLink, ".team"), "junction");
    await symlink(join(a, ".team", "roles"), join(rolesLink, ".team", "roles"), "junction");
    await symlink(join(a, ".team", "TEAM.md"), join(rosterLink, ".team", "TEAM.md"), "file");
    await symlink(b, cwdLink, "junction");
    await symlink(join(b, ".team", "roles", "router"), join(a, ".team", "roles", "linked-role"), "junction");
    await mkdir(join(a, ".team", "roles", "linked-file"));
    await symlink(join(b, ".team", "roles", "router", "ROLE.md"), join(a, ".team", "roles", "linked-file", "ROLE.md"), "file");
    await file(a, ".team/TEAM.md", [rosterStart, row("linked-role", "外部角色"), row("linked-file", "外部角色说明"), rosterEnd].join("\n"));
    for (const cwd of [teamLink, rolesLink, rosterLink, outside]) await validateCwd(cwd);
    for (const cwd of [teamLink, rolesLink, rosterLink, outside, cwdLink, a]) {
      assert.deepEqual(await choices(cwd), []);
    }
  });
});
