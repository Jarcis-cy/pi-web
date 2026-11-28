/**
 * Session persona: a new session may start as one of the user's Agent
 * definitions (pi-web "identity switch"). The persona's system prompt is
 * appended to the session's system prompt, and a custom entry persists it so
 * restarts re-apply the identity without re-reading the profile file.
 *
 * When the session's project directory uses `agent-crew` (`.team/manifest.json`),
 * the persona points straight at `.team/` (role-scoped for specialists, team
 * overview + role for `router`, lightweight helper notice when the role is not
 * registered in `.team/`). Unmigrated projects fall back to the legacy
 * `expertBaseDir` layout seamlessly.
 */

import { existsSync, lstatSync } from "node:fs";
import * as path from "node:path";
import type { SubagentProfile } from "./subagents";

export const PERSONA_META_TYPE = "pi-web:persona";

export interface PersonaMetadata {
  version: 1;
  personaId: string;
  displayName: string;
  appendSystemPrompt: string;
  createdAt: string;
}

export type ProjectTeamPersona =
  | {
      mode: "role";
      projectDir: string;
      roleDir: string;
    }
  | {
      mode: "unregistered";
      projectDir: string;
    };

function isRealDir(target: string): boolean {
  try {
    return existsSync(target) && lstatSync(target).isDirectory();
  } catch {
    return false;
  }
}

function isRealFile(target: string): boolean {
  try {
    return existsSync(target) && lstatSync(target).isFile();
  } catch {
    return false;
  }
}

/** Detect whether `cwd` is an `agent-crew` project (`.team/manifest.json`)
 *  and whether `personaId` is a registered role with its own `ROLE.md`. */
export function resolveProjectTeamPersona(cwd: string, personaId: string): ProjectTeamPersona | null {
  const projectDir = path.resolve(cwd);
  const teamDir = path.join(projectDir, ".team");
  if (!isRealDir(teamDir) || !isRealFile(path.join(teamDir, "manifest.json"))) {
    return null;
  }
  const safeId = personaId.trim();
  if (!safeId || safeId.includes("/") || safeId.includes("\\") || safeId === "." || safeId === "..") {
    return { mode: "unregistered", projectDir };
  }
  const roleDir = path.join(teamDir, "roles", safeId);
  if (isRealDir(roleDir) && isRealFile(path.join(roleDir, "ROLE.md"))) {
    return { mode: "role", projectDir, roleDir };
  }
  return { mode: "unregistered", projectDir };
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

/** The append-prompt for a persona session: the agent definition's prompt,
 *  followed by the project-scoped `.team/` pointer (preferred) or legacy
 *  expert-memory pointer block. Pure and testable. */
export function buildPersonaAppendSystemPrompt(
  profile: Pick<SubagentProfile, "systemPrompt" | "name">,
  options: { expertBaseDir: string; projectName: string; team?: ProjectTeamPersona | null },
): string {
  if (options.team?.mode === "role") {
    const { projectDir, roleDir } = options.team;
    const teamDir = path.join(projectDir, ".team");
    const isRouter = profile.name === "router";
    const lines = isRouter
      ? [
          "",
          "--- 项目团队工作区（.team）---",
          "当前项目已启用 `.team/` 专家团队目录，以下路径为唯一事实源（不要去读旧 `.agents/` 目录）：",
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
          "当前项目已启用 `.team/` 专家团队目录，以下路径为唯一事实源（不要去读旧 `.agents/` 目录）：",
          `- 你的身份与规则：${roleDir}/ROLE.md（开工必读；不要把它误解为仓库根 AGENTS.md）`,
          `- 你的在办状态：${roleDir}/STATE.md（开工先读，收工更新，并在 ${roleDir}/LOG.md 记一行）`,
          `- 你的项目手艺：${roleDir}/CRAFT.md（如存在，踩过的坑优先复用）`,
          `聚焦自己这一摊职责即可，不必通读其他角色的状态；需要查跨角色公共事实看 ${teamDir}/FACTS.md；确实需要给别的角色提交接单时，再看 ${teamDir}/TEAM.md 确认对方角色名并走项目的 \`agent-crew\` 交接单。`,
          "",
        ];
    return `${profile.systemPrompt.trim()}\n${lines.join("\n")}`;
  }

  if (options.team?.mode === "unregistered") {
    const teamDir = path.join(options.team.projectDir, ".team");
    const lines = [
      "",
      "--- 项目团队工作区（.team）---",
      `当前项目已启用 \`.team/\` 专家团队目录，但未单独设立「${profile.name}」项目角色。`,
      `请以通用协作者身份专注完成本次任务，不要在 ${teamDir} 下新建角色状态、日志或交接单；需要核对项目公共事实时可只读参考 ${teamDir}/FACTS.md。`,
      "",
    ];
    return `${profile.systemPrompt.trim()}\n${lines.join("\n")}`;
  }

  const memoryBlock = [
    "",
    "--- 专家记忆区 ---",
    `你的身份与规则底座：${options.expertBaseDir}/${profile.name}/AGENTS.md（开工必读——职责边界、inbox 交接、收工流程都在该文件；不要把它误解为工作目录仓库里的 AGENTS.md）。`,
    `你的专家记忆区：${options.expertBaseDir}/${profile.name}/projects/${options.projectName}/STATE.md`,
    "开工先读它；文件或目录不存在时，按你人设中关于项目层的规则初始化一套",
    `（STATE/LOG/DECISIONS/refs 建在 ${options.expertBaseDir}/${profile.name}/projects/${options.projectName}/ 下）。`,
    `跨项目经验记入 ${options.expertBaseDir}/${profile.name}/CRAFT.md（每条一行并标注来源项目）。`,
    "",
  ].join("\n");
  return `${profile.systemPrompt.trim()}\n${memoryBlock}`;
}
