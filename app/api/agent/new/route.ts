import { NextResponse } from "next/server";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { existsSync } from "fs";
import { randomUUID } from "crypto";
import { allowFileRoot, cwdAccessRefusal } from "@/lib/file-access";
import { invalidateSessionListCache } from "@/lib/session-reader";
import * as os from "node:os";
import * as path from "node:path";
import { readFileSync } from "node:fs";
import { startRpcSession } from "@/lib/rpc-manager";
import { resolveSessionPersona } from "@/lib/persona-session";
import { cwdMissingBody } from "@/lib/missing-cwd";
import { isThinkingLevel } from "@/lib/thinking-levels";
import { errorMessage } from "@/lib/errors";


/** Expert memory base dir: the memory plugin's configured expertBaseDir when
 *  present, else <agentRoot>/experts. Wrong bases degrade gracefully (the
 *  appended prompt says to self-initialize when the path is missing). */
function personaExpertBaseDir(): string {
  const agentRoot = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
  try {
    const config = JSON.parse(readFileSync(path.join(agentRoot, "hermes-memory-config.json"), "utf-8")) as { expertBaseDir?: string };
    if (typeof config.expertBaseDir === "string" && config.expertBaseDir) return config.expertBaseDir;
  } catch {
    // no config or unreadable: fall through to the default
  }
  return path.join(agentRoot, "experts");
}

function parseThinkingLevel(value: unknown): ThinkingLevel | undefined {
  if (value === undefined) return undefined;
  if (isThinkingLevel(value)) return value;
  throw new Error(`Invalid thinking level: ${String(value)}`);
}
// POST /api/agent/new  body: { cwd: string; type: string; message?: string; ... }
// Spawns a brand-new pi session. Most calls immediately send the first command;
// type:"ensure_session" only creates the runtime so clients can query commands.
// Returns pi's real session id plus the model/thinking state selected at startup.
export async function POST(req: Request) {
  let commandType: string | undefined;
  let promptAccepted = false;
  try {
    const body = await req.json() as { cwd?: string; [key: string]: unknown };
    const { cwd, ...command } = body;
    commandType = typeof command.type === "string" ? command.type : undefined;

    if (!cwd || typeof cwd !== "string") {
      return NextResponse.json({
        error: "cwd is required",
        ...(commandType === "prompt"
          ? { code: "prompt_rejected", accepted: false }
          : {}),
      }, { status: 400 });
    }
    if (!existsSync(cwd)) {
      return NextResponse.json({
        ...cwdMissingBody(cwd),
        ...(commandType === "prompt"
          ? { code: "prompt_rejected", accepted: false }
          : {}),
      }, { status: 400 });
    }

    // Use a one-time key so startRpcSession's lock doesn't conflict with real session ids
    const { provider, modelId, toolNames, thinkingLevel, personaId, ...promptCommand } = command as { provider?: string; modelId?: string; toolNames?: string[]; thinkingLevel?: unknown; personaId?: unknown; [key: string]: unknown };
    if ((provider && !modelId) || (!provider && modelId)) {
      throw new Error("provider and modelId must be provided together");
    }
    const explicitThinkingLevel = parseThinkingLevel(thinkingLevel);

    // Only a fresh, explicit identity selection consults the current roster.
    let identity: ReturnType<typeof resolveSessionPersona>;
    if (personaId !== undefined && personaId !== null && personaId !== "") {
      if (typeof personaId !== "string") throw new Error("personaId must be a string");
      const refused = await cwdAccessRefusal(cwd);
      if (refused) {
        return NextResponse.json({
          ...await refused.json(),
          ...(commandType === "prompt" ? { code: "prompt_rejected", accepted: false } : {}),
        }, { status: refused.status });
      }
      identity = resolveSessionPersona(cwd, personaId, personaExpertBaseDir);
      if (!identity) throw new Error(`Unknown persona: ${personaId}`);
    }
    // An explicitly pinned empty array (Chat only) also wins over the persona.
    const selectedTools = toolNames ?? identity?.toolNames;

    // Must be unique per request: startRpcSession coalesces concurrent callers
    // that share a key onto one session. Date.now() (ms resolution) collides for
    // requests in the same millisecond, merging two new sessions into one.
    const tempKey = `__new__${randomUUID()}`;
    const { session, realSessionId } = await startRpcSession(tempKey, "", cwd, {
      ...(selectedTools ? { toolNames: selectedTools } : {}),
      ...(provider && modelId ? { initialModel: { provider, modelId } } : {}),
      ...(explicitThinkingLevel ? { thinkingLevel: explicitThinkingLevel } : {}),
      ...(identity ? { persona: identity.persona } : {}),
    });

    // Keep the files-route allowed-roots cache (see app/api/files/[...path]/route.ts)
    // in sync so the new cwd is immediately readable via /api/files. Without this,
    // a file request under a brand-new cwd would 403 for up to the cache TTL.
    allowFileRoot(cwd);
    invalidateSessionListCache();

    // Answers before session_start has finished when it waits on an extension dialog (#1678):
    // the page opens the event stream that shows the dialog only once this reply names the id.
    const state = await session.send({ type: "get_state" }) as {
      model?: { id: string; provider: string };
      thinkingLevel?: string;
    };

    if (promptCommand.type === "ensure_session") {
      return NextResponse.json({
        success: true,
        sessionId: realSessionId,
        data: null,
        model: state.model
          ? { provider: state.model.provider, modelId: state.model.id }
          : null,
        thinkingLevel: state.thinkingLevel,
      });
    }

    const result = await session.send(promptCommand);
    promptAccepted = promptCommand.type === "prompt";

    return NextResponse.json({
      success: true,
      sessionId: realSessionId,
      data: result,
      model: state.model
        ? { provider: state.model.provider, modelId: state.model.id }
        : null,
      thinkingLevel: state.thinkingLevel,
    });
  } catch (error) {
    return NextResponse.json({
      error: errorMessage(error),
      ...(commandType === "prompt" && !promptAccepted
        ? { code: "prompt_rejected", accepted: false }
        : {}),
    }, { status: 500 });
  }
}
