// App-level wiring for the Soroban policy contract (lib/onchain-policy.ts).
//
// Setup deploys + initializes a fresh policy contract instance owned by the
// demo owner account, mirroring the off-chain policy (limits, allowlist,
// expiry, kill-switch). Every purchase then calls authorize_spend on-chain
// BEFORE the x402 payload is signed: if the contract refuses (revoked,
// expired, merchant not allowed, hard/daily limit), nothing is signed.
//
// Honest limit (docs/ONCHAIN.md): this is an authorization gate + audit
// registry, not custody. The x402 payment remains a transfer from the agent
// account; a compromised agent key could bypass the contract. What the
// contract guarantees on the honest app path is that limits/allowlist/
// revoke/expiry are enforced and recorded by owner-controlled on-chain code.

import { readFile } from "node:fs/promises";
import path from "node:path";
import * as StellarSdk from "@stellar/stellar-sdk";
import { OnchainPolicyClient, currentDay } from "./onchain-policy";
import { toAtomic, type Policy } from "./policy";
import type { DemoAccounts } from "./store";

/** Prebuilt contract WASM shipped with the repo (rebuild: docs/ONCHAIN.md). */
export function policyWasmPath(): string {
  return (
    process.env.POLICY_WASM_PATH ??
    path.join(process.cwd(), "contracts", "policy", "policy.wasm")
  );
}

function expiresAtUnix(policy: Policy): number {
  const t = Math.floor(new Date(policy.expiresAt).getTime() / 1000);
  return Number.isFinite(t) && t > 0 ? t : 0;
}

/**
 * Deploy + initialize the policy contract for a fresh demo setup.
 * Mutates `accounts` with policyContractId/policyTxHashes. Throws on failure
 * so setup can report it instead of silently running off-chain only.
 */
export async function deployPolicyForSetup(
  accounts: DemoAccounts,
  policy: Policy,
): Promise<void> {
  let wasm: Buffer;
  try {
    wasm = await readFile(/*turbopackIgnore: true*/ policyWasmPath());
  } catch {
    // Public repo ships the prebuilt WASM base64-encoded (policy.wasm.b64)
    // so the demo runs without a Rust toolchain.
    const b64 = await readFile(
      /*turbopackIgnore: true*/ `${policyWasmPath()}.b64`,
      "utf8",
    );
    wasm = Buffer.from(b64.replace(/\s+/g, ""), "base64");
  }
  const ownerKp = StellarSdk.Keypair.fromSecret(accounts.owner.secret);
  const deployed = await OnchainPolicyClient.deploy(ownerKp, wasm);
  const client = new OnchainPolicyClient(deployed.contractId);
  const init = await client.initialize(ownerKp, {
    owner: accounts.owner.publicKey,
    agent: accounts.agent.publicKey,
    assetContract: policy.allowedAssetContract,
    autoLimit: toAtomic(policy.autoApproveUpTo),
    hardLimit: toAtomic(policy.hardPerTxLimit),
    dailyLimit: toAtomic(policy.dailyLimit),
    expiresAt: expiresAtUnix(policy),
    allowedMerchants: policy.allowedMerchants,
  });
  const hashes = [deployed.uploadTxHash, deployed.deployTxHash, init.hash];
  if (policy.revoked) {
    const revoked = await client.revoke(ownerKp);
    hashes.push(revoked.hash);
  }
  accounts.policyContractId = deployed.contractId;
  accounts.policyTxHashes = hashes;
}

/**
 * Push an owner policy edit on-chain (limits/expiry/agent/asset + kill-switch)
 * before persisting it off-chain, so the contract never lags the dashboard.
 * No-op when no contract is deployed (e.g. policy edited before setup).
 */
export async function syncPolicyOnchain(
  accounts: DemoAccounts | null,
  previous: Policy,
  next: Policy,
): Promise<string[]> {
  if (!accounts?.policyContractId) return [];
  const ownerKp = StellarSdk.Keypair.fromSecret(accounts.owner.secret);
  const client = new OnchainPolicyClient(accounts.policyContractId);
  const hashes: string[] = [];
  const updated = await client.updatePolicy(ownerKp, {
    agent: accounts.agent.publicKey,
    assetContract: next.allowedAssetContract,
    autoLimit: toAtomic(next.autoApproveUpTo),
    hardLimit: toAtomic(next.hardPerTxLimit),
    dailyLimit: toAtomic(next.dailyLimit),
    expiresAt: expiresAtUnix(next),
  });
  hashes.push(updated.hash);
  if (next.revoked !== previous.revoked) {
    const toggled = next.revoked
      ? await client.revoke(ownerKp)
      : await client.unrevoke(ownerKp);
    hashes.push(toggled.hash);
  }
  accounts.policyTxHashes = [...accounts.policyTxHashes, ...hashes];
  return hashes;
}

/**
 * On-chain gate before signing: records the spend in the policy contract or
 * throws (OnchainPolicyError) without recording. Returns the authorize tx
 * hash, or null when no contract is deployed for this demo.
 */
export async function authorizeSpendOnchain(
  accounts: DemoAccounts,
  merchant: string,
  amountAtomic: string,
): Promise<string | null> {
  if (!accounts.policyContractId) return null;
  const agentKp = StellarSdk.Keypair.fromSecret(accounts.agent.secret);
  const client = new OnchainPolicyClient(accounts.policyContractId);
  const res = await client.authorizeSpend(
    agentKp,
    merchant,
    BigInt(amountAtomic),
    currentDay(),
  );
  return res.hash;
}
