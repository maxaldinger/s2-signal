import { NextRequest, NextResponse } from "next/server";
import { wakeStatus } from "@/lib/s2/wake";

// GET  /api/wake — is the SingleStore cluster up? Never starts it.
// POST /api/wake — the same, and resumes the cluster if it is suspended.
// Open in middleware: the login and the public proposal pages need the
// database too. See lib/s2/wake.ts for what limits a wake.
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const noStore = { headers: { "Cache-Control": "no-store" } };

export async function GET() {
  return NextResponse.json(await wakeStatus(false), noStore);
}

export async function POST(req: NextRequest) {
  // Browsers always send Origin on a POST; another site's page can't forge it.
  const origin = req.headers.get("origin");
  let sameOrigin = false;
  try {
    sameOrigin = !!origin && new URL(origin).host === req.headers.get("host");
  } catch {
    /* malformed Origin */
  }
  if (!sameOrigin) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  return NextResponse.json(await wakeStatus(true), noStore);
}
