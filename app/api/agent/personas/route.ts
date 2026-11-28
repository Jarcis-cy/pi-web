import { statSync } from "node:fs";
import { cwdAccessRefusal } from "@/lib/file-access";
import { listSessionPersonas } from "@/lib/persona-session";

export const dynamic = "force-dynamic";

// Only reads directories already admitted by session/file access or the cwd picker.
export async function GET(req: Request) {
  const cwd = new URL(req.url).searchParams.get("cwd");
  if (!cwd) return Response.json({ error: "cwd required" }, { status: 400 });

  try {
    const refused = await cwdAccessRefusal(cwd);
    if (refused) return refused;
    if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
      return Response.json({ error: "cwd must be a directory" }, { status: 400 });
    }
    return Response.json({ personas: listSessionPersonas(cwd) }, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    return Response.json({ error: "Unable to list session personas" }, { status: 500 });
  }
}
