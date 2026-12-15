import { NextResponse } from "next/server";
import { buyService } from "@/lib/agent";
import { getService } from "@/lib/catalog";
import { publicState } from "@/lib/store";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Direct catalog purchase (dashboard button per service). Variant is always
// "normal" here — attack variants only exist in the scenario runner.
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { serviceId?: unknown };
  const serviceId = typeof body.serviceId === "string" ? body.serviceId : "";
  if (!getService(serviceId)) {
    return NextResponse.json({ error: "Serviço desconhecido" }, { status: 400 });
  }
  try {
    const origin = new URL(req.url).origin;
    const result = await buyService(origin, serviceId, "normal");
    return NextResponse.json({ result, state: publicState() });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Falhou", state: publicState() },
      { status: 500 },
    );
  }
}
