import { NextResponse } from "next/server";
import { state, policyForSetup, publicState, refreshSpentToday, setPolicy } from "@/lib/store";
import { setupDemoAccounts } from "@/lib/stellar";
import { deployPolicyForSetup } from "@/lib/policy-onchain-app";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST() {
  if (state.accounts) return NextResponse.json(publicState());
  if (state.setupInProgress) {
    return NextResponse.json({ error: "Setup já em curso" }, { status: 409 });
  }
  state.setupInProgress = true;
  try {
    const accounts = await setupDemoAccounts();
    // History, approvals and today's spend persist across restarts; the
    // owner's limits/kill-switch are kept, merchants/asset point at the
    // new demo accounts (see policyForSetup).
    const policy = policyForSetup(accounts);
    // Deploy + initialize the Soroban policy contract mirroring this policy.
    // If it fails, setup fails loudly (accounts are dropped so the owner can
    // retry) instead of silently running with off-chain policy only.
    await deployPolicyForSetup(accounts, policy);
    state.accounts = accounts;
    setPolicy(policy);
    refreshSpentToday();
    return NextResponse.json(publicState());
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Setup falhou" },
      { status: 500 },
    );
  } finally {
    state.setupInProgress = false;
  }
}
