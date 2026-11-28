/**
 * New-session identities come from the selected directory's agent-crew
 * roster, or the effective subagent profiles in a directory without a team.
 * Reopens use the persisted prompt, independently of today's roster.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type Stats } from "node:fs";
import * as path from "node:path";
import { hasParentDirectorySegment } from "./path-security";
import { samePath } from "./paths";
import { listSubagentProfiles, resolveSubagentProfile } from "./subagents";

export const PERSONA_META_TYPE = "pi-web:persona";

export interface PersonaMetadata {
  version: 1;
  personaId: string;
  displayName: string;
  appendSystemPrompt: string;
  createdAt: string;
}

interface SessionPersonaChoice {
  id: string;
  label: string;
}

type SessionPersonaEntry = SessionPersonaChoice & (
  | { projectDir: string; roleDir: string }
  | { systemPrompt: string; tools: string[] }
);

function statEntry(target: string) {
  return lstatSync(target, { throwIfNoEntry: false });
}

const MAX_ROSTER_BYTES = 1024 * 1024;

function readRosterText(file: string, expected: Stats): string {
  if (!samePath(file, realpathSync(file))) return "";
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino) return "";
    if (opened.size > MAX_ROSTER_BYTES) throw new Error("Project persona roster is too large");
    // The extra byte also detects changes that grow the file during the read.
    const buffer = Buffer.alloc(opened.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > opened.size) throw new Error("Project persona roster changed during read");
    return buffer.toString("utf8", 0, length);
  } finally {
    closeSync(fd);
  }
}

/** Match agent-crew's marked table, including escaped pipes and backslashes. */
function parseTeamRoster(source: string): SessionPersonaChoice[] {
  const lines = source.split("\n").map((line) => line.trim());
  const start = lines.indexOf("<!-- crew:roster:start -->");
  const end = lines.indexOf("<!-- crew:roster:end -->");
  if (start < 0 || end <= start) return [];

  return lines.slice(start + 1, end).flatMap((line) => {
    if (!line.startsWith("|")) return [];
    const cells = [...line.slice(1).matchAll(/((?:\\.|[^\\|])*)(?:\||$)/g)]
      .filter(([raw]) => raw.length > 0)
      .map(([, value]) => value.replace(/\\(.)/g, "$1").trim());
    if (cells.length < 3) return [];
    const id = cells[0].replace(/^`|`$/g, "");
    const label = cells[1];
    return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) && label ? [{ id, label }] : [];
  });
}

function listPersonaEntries(cwd: string): SessionPersonaEntry[] {
  // A cwd alias can point to another project even if its target is an
  // allowed file root. The picker supplies the actual directory.
  if (hasParentDirectorySegment(cwd)) return [];
  const projectDir = realpathSync(cwd);
  if (!samePath(path.resolve(cwd), projectDir) || !statEntry(projectDir)?.isDirectory()) return [];

  const teamDir = path.join(projectDir, ".team");
  const team = statEntry(teamDir);
  if (team && !team.isDirectory()) return [];
  const manifest = team && statEntry(path.join(teamDir, "manifest.json"));
  if (!manifest) {
    return listSubagentProfiles(cwd).filter((profile) => profile.enabled).map((profile) => ({
      id: profile.name,
      label: profile.displayName || profile.name,
      systemPrompt: profile.systemPrompt,
      tools: profile.tools,
    }));
  }

  // A present but empty/unusable team never falls back to global profiles. Check
  // every level inside the project without following links to another team.
  const rosterFile = path.join(teamDir, "TEAM.md");
  const rolesDir = path.join(teamDir, "roles");
  const roster = statEntry(rosterFile);
  if (!manifest.isFile() || !roster?.isFile() || !statEntry(rolesDir)?.isDirectory()) return [];

  const entries = new Map<string, SessionPersonaEntry>();
  for (const choice of parseTeamRoster(readRosterText(rosterFile, roster))) {
    if (entries.has(choice.id)) continue;
    const roleDir = path.join(rolesDir, choice.id);
    if (!statEntry(roleDir)?.isDirectory() || !statEntry(path.join(roleDir, "ROLE.md"))?.isFile()) continue;
    entries.set(choice.id, { ...choice, projectDir, roleDir });
  }
  return [...entries.values()];
}

export function listSessionPersonas(cwd: string): SessionPersonaChoice[] {
  return listPersonaEntries(cwd).map(({ id, label }) => ({ id, label }));
}

export function resolveSessionPersona(cwd: string, personaId: string) {
  const key = personaId.trim().toLowerCase();
  const entry = listPersonaEntries(cwd).find(({ id }) => id.toLowerCase() === key);
  if (!entry) return undefined;

  const projectRole = "roleDir" in entry;
  // Only borrow the effective tool pin. The free-form profile prompt may name
  // another project's facts, so the selected team's role supplies the prompt.
  const tools = projectRole ? resolveSubagentProfile(cwd, entry.id)?.tools : entry.tools;
  return {
    persona: {
      personaId: entry.id,
      displayName: entry.label,
      appendSystemPrompt: projectRole
        ? buildTeamPersonaPrompt(entry.id, entry.projectDir, entry.roleDir)
        : buildPersonaAppendSystemPrompt({ name: entry.id, systemPrompt: entry.systemPrompt }),
    },
    toolNames: tools?.length ? [...tools] : undefined,
  };
}

/** The persona a session's entries carry, or null when it has none. */
export function readPersonaMetadata(
  entries: readonly { type: string; customType?: string; data?: unknown }[],
): PersonaMetadata | null {
  const entry = entries.find((item) => item.type === "custom" && item.customType === PERSONA_META_TYPE);
  if (!entry || typeof entry.data !== "object" || entry.data === null) return null;
  const data = entry.data as Partial<PersonaMetadata>;
  if (
    data.version !== 1
    || typeof data.personaId !== "string"
    || typeof data.displayName !== "string"
    || typeof data.appendSystemPrompt !== "string"
    || typeof data.createdAt !== "string"
  ) {
    return null;
  }
  return data as PersonaMetadata;
}

function buildTeamPersonaPrompt(id: string, projectDir: string, roleDir: string): string {
  const teamDir = path.join(projectDir, ".team");
  const lines = id === "router"
    ? [
        "",
        "--- 项目团队工作区（.team）---",
        "当前项目已启用 `.team/` 专家团队目录，以下路径为唯一事实源：",
        `- 你的身份与规则：${roleDir}/ROLE.md（开工必读；不要把它误解为仓库根 AGENTS.md）`,
        `- 项目速览与分工：先读 ${teamDir}/BRIEF.md 与 ${teamDir}/TEAM.md，了解当前重点、红线和真实角色名册`,
        `- 你的在办状态：${roleDir}/STATE.md（收工同步更新，并在 ${roleDir}/LOG.md 记一行）`,
        `- 公共事实与共通手艺：按需查阅 ${teamDir}/FACTS.md 与 ${teamDir}/CRAFT.md`,
        "派发专家前先核对 `.team/TEAM.md` 里的角色名册；跨角色交接走项目的 `agent-crew` 交接单。",
        "",
      ]
    : [
        "",
        "--- 项目团队工作区（.team）---",
        "当前项目已启用 `.team/` 专家团队目录，以下路径为唯一事实源：",
        `- 你的身份与规则：${roleDir}/ROLE.md（开工必读；不要把它误解为仓库根 AGENTS.md）`,
        `- 你的在办状态：${roleDir}/STATE.md（开工先读，收工更新，并在 ${roleDir}/LOG.md 记一行）`,
        `- 你的项目手艺：${roleDir}/CRAFT.md（如存在，踩过的坑优先复用）`,
        `聚焦自己这一摊职责即可，不必通读其他角色的状态；需要查跨角色公共事实看 ${teamDir}/FACTS.md；确实需要给别的角色提交接单时，再看 ${teamDir}/TEAM.md 确认对方角色名并走项目的 \`agent-crew\` 交接单。`,
        "",
      ];
  return `你担任当前项目的 ${id} 角色，职责以本项目名册和角色说明为准。\n${lines.join("\n")}`;
}

/** Prompt appendix for directories without `.team/`: guides `.team/` bootstrap
 *  on demand. */
export function buildPersonaAppendSystemPrompt(
  profile: { name: string; systemPrompt: string },
): string {
  const bootstrapBlock = profile.name === "router"
    ? [
        "",
        "--- 项目团队尚未初始化（.team）---",
        "当前项目还没有 `.team/` 目录。",
        "- 如果用户要求为本项目初始化专家团队、建队或启用 `agent-crew`：先快速了解当前仓库结构，按 `agent-crew` 技能与用户确认角色编制和 `.team/` 是否本地忽略（公网仓库建议写入 `.git/info/exclude`），再在当前项目下用 `crew init --with-memloom`、`crew role add`、`crew brief --write`、`crew check` 完成建队。",
        "- 如果用户只是先沟通或探索，直接围绕当前项目正常协作即可，按需再建议建队。",
        "",
      ].join("\n")
    : [
        "",
        "--- 项目团队尚未初始化（.team）---",
        "当前项目还没有 `.team/` 目录。",
        "直接专注完成本次任务即可；如果用户希望为本项目建立长期专家团队，请按 `agent-crew` 技能在当前项目初始化 `.team/`（通常建议先由总台 `router` 统筹角色编制）。",
        "",
      ].join("\n");
  return `${profile.systemPrompt.trim()}\n${bootstrapBlock}`;
}
