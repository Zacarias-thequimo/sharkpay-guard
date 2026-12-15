import { NextResponse } from "next/server";
import { runScenario, type Scenario } from "@/lib/agent";
import { publicState } from "@/lib/store";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(req: Request) {
  const { scenario } = (await req.json()) as { scenario: Scenario };
  if (!["legitimo", "caro", "injecao", "desconhecido"].includes(scenario)) {
    return NextResponse.json({ error: "Cenário inválido" }, { status: 400 });
  }
  try {
    const origin = new URL(req.url).origin;
    const result = await runScenario(origin, scenario);
    return NextResponse.json({ result, state: publicState() });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Falhou" },
      { status: 500 },
    );
  }
}
