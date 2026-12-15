import { NextResponse } from "next/server";
import { decideApproval } from "@/lib/agent";
import { publicState } from "@/lib/store";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { approve } = (await req.json()) as { approve: boolean };
  try {
    const origin = new URL(req.url).origin;
    const result = await decideApproval(origin, id, approve);
    return NextResponse.json({ result, state: publicState() });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Falhou" },
      { status: 500 },
    );
  }
}
