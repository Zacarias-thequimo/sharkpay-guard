// Demo state (server-only). Policy, ledger, approvals and the daily-spend
// counter persist in SQLite (lib/db.ts) and survive restarts. Account
// SECRETS live only in process memory, generated fresh by /api/setup —
// never written to disk or sent to the client. After a restart `accounts`
// is null (dashboard asks for setup again) while history/policy persist.

import type { Policy } from "./policy";
import { getDb } from "./db";
import type { AssetMode } from "./asset-mode";

export type { AssetMode };

export interface DemoAccounts {
  owner: { publicKey: string; secret: string };
  issuer: { publicKey: string; secret: string };
  agent: { publicKey: string; secret: string };
  merchantSms: { publicKey: string; secret: string };
  merchantData: { publicKey: string; secret: string };
  attacker: { publicKey: string; secret: string };
  assetCode: string;
  assetIssuer: string;
  assetContract: string;
  assetMode: AssetMode;
  setupTxHashes: string[];
  /** Soroban policy contract deployed+initialized during setup. */
  policyContractId: string | null;
  policyTxHashes: string[];
}

export interface LedgerEntry {
  id: string;
  at: string;
  serviceId: string;
  serviceName: string;
  amount: string;
  payTo: string;
  outcome:
    | "pago"
    | "bloqueado"
    | "aprovacao_pendente"
    | "aprovado_e_pago"
    | "recusado"
    | "falhou";
  reasons: string[];
  txHash?: string;
  deliverable?: string;
}

export interface Approval {
  id: string;
  at: string;
  serviceId: string;
  serviceName: string;
  amount: string;
  amountAtomic: string;
  payTo: string;
  reasons: string[];
  status: "pendente" | "aprovada" | "recusada";
}

interface State {
  accounts: DemoAccounts | null;
  policy: Policy | null;
  ledger: LedgerEntry[];
  approvals: Approval[];
  spentTodayAtomic: string; // bigint serialized
  setupInProgress: boolean;
}

const globalForState = globalThis as unknown as { __sharkpay?: State };

function hydrate(): State {
  const db = getDb();
  return {
    accounts: null, // secrets never persist — setup is required after restart
    policy: db.loadPolicy(),
    ledger: db.listLedger(),
    approvals: db.listApprovals(),
    spentTodayAtomic: db.spentTodayAtomic(), // resets itself on a new day
    setupInProgress: false,
  };
}

export const state: State = globalForState.__sharkpay ?? (globalForState.__sharkpay = hydrate());

// --- persistence-aware mutators (routes/agent use these, not raw assigns) ---

export function setPolicy(policy: Policy): void {
  state.policy = policy;
  getDb().savePolicy(policy);
}

export function addLedgerEntry(entry: LedgerEntry): LedgerEntry {
  state.ledger.unshift(entry);
  getDb().insertLedger(entry);
  return entry;
}

export function addApproval(approval: Approval): Approval {
  state.approvals.unshift(approval);
  getDb().upsertApproval(approval);
  return approval;
}

export function updateApprovalStatus(approval: Approval, status: Approval["status"]): void {
  approval.status = status;
  getDb().upsertApproval(approval);
}

/** Refresh the in-memory counter from the DB (handles day rollover). */
export function refreshSpentToday(): string {
  state.spentTodayAtomic = getDb().spentTodayAtomic();
  return state.spentTodayAtomic;
}

export function addSpentToday(amountAtomic: string): string {
  state.spentTodayAtomic = getDb().addSpentTodayAtomic(amountAtomic);
  return state.spentTodayAtomic;
}

export function defaultPolicy(accounts: DemoAccounts): Policy {
  const expires = new Date(Date.now() + 7 * 24 * 3600 * 1000);
  return {
    autoApproveUpTo: "0.10",
    hardPerTxLimit: "1.00",
    dailyLimit: "0.50",
    expiresAt: expires.toISOString(),
    revoked: false,
    allowedMerchants: [accounts.merchantSms.publicKey, accounts.merchantData.publicKey],
    allowedAssetContract: accounts.assetContract,
  };
}

/**
 * Policy for a fresh setup: keep the owner's persisted limits/kill-switch,
 * but point merchants/asset at the newly created demo accounts (the old
 * ones' secrets are gone after a restart). An expired policy is renewed.
 */
export function policyForSetup(accounts: DemoAccounts): Policy {
  const fresh = defaultPolicy(accounts);
  const existing = state.policy;
  if (!existing) return fresh;
  return {
    ...existing,
    expiresAt:
      new Date(existing.expiresAt).getTime() > Date.now() ? existing.expiresAt : fresh.expiresAt,
    allowedMerchants: fresh.allowedMerchants,
    allowedAssetContract: fresh.allowedAssetContract,
  };
}

export function publicState() {
  refreshSpentToday();
  return {
    ready: !!state.accounts,
    setupInProgress: state.setupInProgress,
    // True when history/policy survived a restart but accounts (secrets)
    // did not — the dashboard asks for setup again without losing history.
    needsSetupWithHistory: !state.accounts && (state.ledger.length > 0 || !!state.policy),
    accounts: state.accounts
      ? {
          agent: state.accounts.agent.publicKey,
          merchantSms: state.accounts.merchantSms.publicKey,
          merchantData: state.accounts.merchantData.publicKey,
          attacker: state.accounts.attacker.publicKey,
          assetCode: state.accounts.assetCode,
          assetIssuer: state.accounts.assetIssuer,
          assetContract: state.accounts.assetContract,
          assetMode: state.accounts.assetMode,
          setupTxHashes: state.accounts.setupTxHashes,
          owner: state.accounts.owner.publicKey,
          policyContractId: state.accounts.policyContractId,
          policyTxHashes: state.accounts.policyTxHashes,
        }
      : null,
    policy: state.policy,
    ledger: state.ledger,
    approvals: state.approvals,
    spentTodayAtomic: state.spentTodayAtomic,
  };
}
