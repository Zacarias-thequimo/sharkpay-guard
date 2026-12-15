import { NextResponse } from "next/server";
import { state, publicState, setPolicy } from "@/lib/store";
import { syncPolicyOnchain } from "@/lib/policy-onchain-app";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (!state.policy) return NextResponse.json({ error: "Demo não inicializada" }, { status: 409 });
  const body = (await req.json()) as Record<string, unknown>;
  const p = { ...state.policy };
  for (const key of ["autoApproveUpTo", "hardPerTxLimit", "dailyLimit", "expiresAt"] as const) {
    if (typeof body[key] === "string" && body[key]) p[key] = body[key] as string;
  }
  if (typeof body.revoked === "boolean") p.revoked = body.revoked;
  // Push the edit to the Soroban policy contract first (owner-signed); only
  // persist off-chain once the contract accepted it, so they never diverge.
  try {
    await syncPolicyOnchain(state.accounts, state.policy, p);
  } catch (err) {
    return NextResponse.json(
      { error: `Política on-chain recusou a alteração: ${err instanceof Error ? err.message : "erro"}` },
      { status: 502 },
    );
  }
  setPolicy(p); // persisted in SQLite — survives restarts
  return NextResponse.json(publicState());
}
