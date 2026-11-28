import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
const {
  readPersonaMetadata,
  buildPersonaAppendSystemPrompt,
  hasLegacyProjectArchive,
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

test("buildPersonaAppendSystemPrompt carries the persona prompt and legacy pointer when project has no .team", () => {
  const append = buildPersonaAppendSystemPrompt(
    { name: "storage", systemPrompt: "你是存储治理专家。开工先读项目层 STATE。" },
    { expertBaseDir: "/ws/.agents", projectName: "demo-legacy" },
  );
  assert.match(append, /^你是存储治理专家/);
  assert.match(append, /\/ws\/\.agents\/storage\/AGENTS\.md/);
  assert.match(append, /\/ws\/\.agents\/storage\/projects\/demo-legacy\/STATE\.md/);
  assert.match(append, /CRAFT\.md/);
  assert.ok(!append.includes("<当前项目>"), "project name must be interpolated, not left as a placeholder");
});

test("persona memory pointer is per-project: a different project yields a different path", () => {
  const base = { name: "storage", systemPrompt: "x" };
  const a = buildPersonaAppendSystemPrompt(base, { expertBaseDir: "/ws/.agents", projectName: "project-a" });
  const b = buildPersonaAppendSystemPrompt(base, { expertBaseDir: "/ws/.agents", projectName: "project-b" });
  assert.ok(a.includes("projects/project-a/"));
  assert.ok(b.includes("projects/project-b/"));
  assert.notEqual(a, b);
});

test("buildPersonaAppendSystemPrompt bootstrap mode guides .team initialization without legacy paths", () => {
  const routerAppend = buildPersonaAppendSystemPrompt(
    { name: "router", systemPrompt: "你是总台。" },
    { expertBaseDir: "/ws/.agents", projectName: "brand-new", mode: "bootstrap" },
  );
  assert.match(routerAppend, /^你是总台。/);
  assert.ok(routerAppend.includes("agent-crew"));
  assert.ok(routerAppend.includes("crew init --with-memloom"));
  assert.ok(!routerAppend.includes("/ws/.agents/"));
  assert.ok(!routerAppend.includes("projects/brand-new/STATE.md"));

  const specialistAppend = buildPersonaAppendSystemPrompt(
    { name: "backend-rnd", systemPrompt: "你是后端研发。" },
    { expertBaseDir: "/ws/.agents", projectName: "brand-new", mode: "bootstrap" },
  );
  assert.ok(specialistAppend.includes("项目团队尚未初始化"));
  assert.ok(!specialistAppend.includes("/ws/.agents/"));
});

test("hasLegacyProjectArchive and resolveSessionPersona distinguish legacy projects from brand-new projects", async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), "pi-web-persona-state-"));
  const root = await realpath(tmp);
  const agent = join(root, "agent");
  const expertBase = join(root, "legacy-agents");
  const legacyProj = join(root, "old-app");
  const sharedOnlyProj = join(root, "shared-app");
  const brandNewProj = join(root, "new-app");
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
  await mkdir(join(expertBase, "router", "projects", "old-app"), { recursive: true });
  await writeFile(join(expertBase, "router", "AGENTS.md"), "# router");
  await mkdir(join(expertBase, "_shared", "projects", "shared-app"), { recursive: true });
  await mkdir(legacyProj, { recursive: true });
  await mkdir(sharedOnlyProj, { recursive: true });
  await mkdir(brandNewProj, { recursive: true });

  // Symlinked project dir inside legacy expertBase must not be trusted.
  const linkedProj = join(root, "linked-app");
  await mkdir(linkedProj, { recursive: true });
  await symlink(legacyProj, join(expertBase, "router", "projects", "linked-app"), "junction");

  assert.equal(hasLegacyProjectArchive(expertBase, "router", "old-app"), true);
  assert.equal(hasLegacyProjectArchive(expertBase, "router", "shared-app"), true);
  assert.equal(hasLegacyProjectArchive(expertBase, "router", "new-app"), false);
  assert.equal(hasLegacyProjectArchive(expertBase, "router", "linked-app"), false);
  assert.equal(hasLegacyProjectArchive(expertBase, "general-purpose", "old-app"), false);
  assert.equal(hasLegacyProjectArchive(expertBase, "../router", "old-app"), false);

  const oldResolved = resolveSessionPersona(legacyProj, "router", () => expertBase);
  assert.ok(oldResolved?.persona.appendSystemPrompt.includes("过渡期旧专家记忆区"));
  assert.ok(oldResolved?.persona.appendSystemPrompt.includes(join(expertBase, "router", "projects", "old-app", "STATE.md")));
  assert.ok(oldResolved?.persona.appendSystemPrompt.includes("agent-crew"));

  const newResolved = resolveSessionPersona(brandNewProj, "router", () => expertBase);
  assert.ok(newResolved?.persona.appendSystemPrompt.includes("项目团队尚未初始化"));
  assert.ok(newResolved?.persona.appendSystemPrompt.includes("crew init --with-memloom"));
  assert.ok(!newResolved?.persona.appendSystemPrompt.includes(expertBase));
});
