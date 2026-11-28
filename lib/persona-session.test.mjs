import { test } from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";
const {
  readPersonaMetadata,
  buildPersonaAppendSystemPrompt,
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
