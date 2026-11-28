import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readPersonaMetadata,
  buildPersonaAppendSystemPrompt,
  resolveProjectTeamPersona,
  PERSONA_META_TYPE,
} from "./persona-session.ts";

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

test("resolveProjectTeamPersona and buildPersonaAppendSystemPrompt support .team/ roles, router, and unregistered helpers", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-web-team-"));
  try {
    // Plain directory without .team -> returns null (legacy fallback)
    assert.equal(resolveProjectTeamPersona(root, "router"), null);

    // Enable .team/ with router and reviewer roles
    mkdirSync(join(root, ".team", "roles", "router"), { recursive: true });
    mkdirSync(join(root, ".team", "roles", "reviewer"), { recursive: true });
    writeFileSync(join(root, ".team", "manifest.json"), '{"schema_version":1,"project_id":"demo"}\n');
    writeFileSync(join(root, ".team", "roles", "router", "ROLE.md"), "# router\n");
    writeFileSync(join(root, ".team", "roles", "reviewer", "ROLE.md"), "# reviewer\n");

    const routerTeam = resolveProjectTeamPersona(root, "router");
    assert.equal(routerTeam?.mode, "role");
    const routerPrompt = buildPersonaAppendSystemPrompt(
      { name: "router", systemPrompt: "你是总台。" },
      { expertBaseDir: "/ws/.agents", projectName: "demo", team: routerTeam },
    );
    assert.match(routerPrompt, /\.team\/roles\/router\/ROLE\.md/);
    assert.match(routerPrompt, /\.team\/BRIEF\.md/);
    assert.match(routerPrompt, /\.team\/TEAM\.md/);
    assert.ok(!routerPrompt.includes("/ws/.agents/router/AGENTS.md"));

    const specialistTeam = resolveProjectTeamPersona(root, "reviewer");
    assert.equal(specialistTeam?.mode, "role");
    const specialistPrompt = buildPersonaAppendSystemPrompt(
      { name: "reviewer", systemPrompt: "你是审核专家。" },
      { expertBaseDir: "/ws/.agents", projectName: "demo", team: specialistTeam },
    );
    assert.match(specialistPrompt, /\.team\/roles\/reviewer\/ROLE\.md/);
    assert.match(specialistPrompt, /\.team\/roles\/reviewer\/STATE\.md/);
    assert.match(specialistPrompt, /\.team\/roles\/reviewer\/CRAFT\.md/);
    assert.match(specialistPrompt, /不必通读其他角色的状态/);
    assert.ok(!specialistPrompt.includes(".team/BRIEF.md"));

    const helperTeam = resolveProjectTeamPersona(root, "utility");
    assert.equal(helperTeam?.mode, "unregistered");
    const helperPrompt = buildPersonaAppendSystemPrompt(
      { name: "utility", systemPrompt: "你是通用助理。" },
      { expertBaseDir: "/ws/.agents", projectName: "demo", team: helperTeam },
    );
    assert.match(helperPrompt, /未单独设立「utility」项目角色/);
    assert.match(helperPrompt, /\.team\/FACTS\.md/);
    assert.ok(!helperPrompt.includes("/ws/.agents/"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
