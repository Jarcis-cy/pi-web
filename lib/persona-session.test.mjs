import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
const {
  readPersonaMetadata,
  buildPersonaAppendSystemPrompt,
  resolveSessionPersona,
  PERSONA_META_TYPE,
} = /** @type {typeof import("./persona-session.ts")} */ (
  await createJiti(import.meta.url).import("./persona-session.ts")
);

test("readPersonaMetadata round-trips a valid entry and rejects malformed ones", () => {
  const valid = {
    type: "custom",
    customType: PERSONA_META_TYPE,
    data: { version: 1, personaId: "steward", displayName: "Steward", appendSystemPrompt: "prompt", createdAt: "2026-11-02T00:00:00Z" },
  };
  assert.equal(readPersonaMetadata([valid])?.personaId, "steward");
  assert.equal(readPersonaMetadata([]), null);
  assert.equal(readPersonaMetadata([{ type: "custom", customType: "other", data: valid.data }]), null);
  assert.equal(readPersonaMetadata([{ type: "custom", customType: PERSONA_META_TYPE, data: { version: 2 } }]), null);
  assert.equal(readPersonaMetadata([{ type: "custom", customType: PERSONA_META_TYPE, data: { version: 1, personaId: 5 } }]), null);
});

test("buildPersonaAppendSystemPrompt guides .team initialization for uninitialized directories", () => {
  const routerAppend = buildPersonaAppendSystemPrompt(
    { name: "router", systemPrompt: "你是总台。" },
  );
  assert.match(routerAppend, /^你是总台。/);
  assert.ok(routerAppend.includes("项目团队尚未初始化"));
  assert.ok(routerAppend.includes("agent-crew"));
  assert.ok(routerAppend.includes("crew init --with-memloom"));
  assert.ok(!routerAppend.includes(".agents/"));
  assert.ok(!routerAppend.includes("过渡期旧专家记忆区"));

  const specialistAppend = buildPersonaAppendSystemPrompt(
    { name: "backend-rnd", systemPrompt: "你是后端研发。" },
  );
  assert.match(specialistAppend, /^你是后端研发。/);
  assert.ok(specialistAppend.includes("项目团队尚未初始化"));
  assert.ok(specialistAppend.includes("agent-crew"));
  assert.ok(!specialistAppend.includes(".agents/"));
});

test("resolveSessionPersona uses project .team roles when present and bootstrap guidance otherwise", async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), "pi-web-persona-state-"));
  const root = await realpath(tmp);
  const agent = join(root, "agent");
  const teamProj = join(root, "team-app");
  const bareProj = join(root, "bare-app");
  const original = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  t.after(async () => {
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = original;
    await rm(tmp, { recursive: true, force: true });
  });

  await mkdir(join(agent, "agents"), { recursive: true });
  await writeFile(
    join(agent, "agents", "router.md"),
    "---\nname: router\ndisplay_name: 总台\ntools: read\n---\n你是总台。\n",
  );
  await mkdir(join(teamProj, ".team", "roles", "router"), { recursive: true });
  await writeFile(join(teamProj, ".team", "manifest.json"), '{"schema_version":1,"project_id":"demo"}');
  await writeFile(
    join(teamProj, ".team", "TEAM.md"),
    [
      "<!-- crew:roster:start -->",
      "| 角色名 | 岗位名称 | 职责范围 |",
      "| --- | --- | --- |",
      "| `router` | 总台统筹 | 分派协调 |",
      "<!-- crew:roster:end -->",
    ].join("\n"),
  );
  await writeFile(join(teamProj, ".team", "roles", "router", "ROLE.md"), "# router");
  await mkdir(bareProj, { recursive: true });

  const teamResolved = resolveSessionPersona(teamProj, "router");
  assert.equal(teamResolved?.persona.displayName, "总台统筹");
  assert.ok(teamResolved?.persona.appendSystemPrompt.includes(join(teamProj, ".team", "BRIEF.md")));
  assert.ok(teamResolved?.persona.appendSystemPrompt.includes(join(teamProj, ".team", "roles", "router", "ROLE.md")));
  assert.ok(!teamResolved?.persona.appendSystemPrompt.includes(".agents/"));
  assert.deepEqual(teamResolved?.toolNames, ["read"]);

  const bareResolved = resolveSessionPersona(bareProj, "router");
  assert.ok(bareResolved?.persona.appendSystemPrompt.includes("项目团队尚未初始化"));
  assert.ok(bareResolved?.persona.appendSystemPrompt.includes("crew init --with-memloom"));
  assert.ok(!bareResolved?.persona.appendSystemPrompt.includes("过渡期旧专家记忆区"));
  assert.ok(!bareResolved?.persona.appendSystemPrompt.includes(".agents/"));
});
