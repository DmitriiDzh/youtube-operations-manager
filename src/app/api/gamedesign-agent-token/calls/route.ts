import { getServerSession } from "next-auth";
import { NextResponse } from "next/server";
import { authOptions } from "@/lib/auth";
import { listGamedesignCallLogEntries } from "@/lib/db";

/** How many of the newest GameDesign calls the Settings card shows. */
const GAMEDESIGN_CALLS_SHOWN = 30;

type GamedesignCallsRouteDeps = {
  getSession: () => Promise<{ user?: { id?: string | null } } | null>;
  listCalls: (limit: number) => Promise<Array<{ at: Date; tool: string; outcome: "ok" | "error"; errorCode: string | null; target: string | null }>>;
};

const defaultDeps: GamedesignCallsRouteDeps = {
  getSession: () => getServerSession(authOptions),
  listCalls: (limit) => listGamedesignCallLogEntries(limit),
};

// BL-300 (ADR 0083) -- operator-only: what the GameDesign agent did on this device (newest first): its tool calls and file
// downloads, refused or not, and the sound job each named. A read; the log is written by the GameDesign endpoint and download route.
export function createGamedesignCallsGetHandler(deps: GamedesignCallsRouteDeps = defaultDeps) {
  return async function GET() {
    const session = await deps.getSession();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    try {
      const calls = await deps.listCalls(GAMEDESIGN_CALLS_SHOWN);
      return NextResponse.json({
        calls: calls.map((call) => ({ at: call.at.toISOString(), tool: call.tool, outcome: call.outcome, errorCode: call.errorCode, target: call.target })),
      });
    } catch (error) {
      return NextResponse.json({ error: "internal_error", message: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
    }
  };
}

export const GET = createGamedesignCallsGetHandler();
