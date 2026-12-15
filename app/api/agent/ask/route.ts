import { NextResponse } from "next/server";
import { buyService } from "@/lib/agent";
import { planRequest } from "@/lib/planner";
import { publicState, state } from "@/lib/store";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Portuguese free-text request -> planner chooses a catalog service (or asks
// for clarification, buying nothing) -> buyService runs the firewall.
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { prompt?: unknown };
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt) {
    return NextResponse.json({ error: "Pedido vazio — escreve o que queres comprar." }, { status: 400 });
  }
  if (prompt.length > 500) {
    return NextResponse.json({ error: "Pedido demasiado longo (máx. 500 caracteres)." }, { status: 400 });
  }

  const plan = await planRequest(prompt);
  if (plan.kind === "clarify") {
    return NextResponse.json({ plan, result: null, state: publicState() });
  }
  if (!state.accounts || !state.policy) {
    return NextResponse.json(
      { plan, result: null, error: "Demo não inicializada — corre o setup primeiro.", state: publicState() },
      { status: 409 },
    );
  }
  try {
    const origin = new URL(req.url).origin;
    const result = await buyService(origin, plan.serviceId, "normal");
    return NextResponse.json({ plan, result, state: publicState() });
  } catch (err) {
    return NextResponse.json(
      { plan, error: err instanceof Error ? err.message : "Falhou", state: publicState() },
      { status: 500 },
    );
  }
}
