// SQLite persistence (node:sqlite, no new dependency) for policy, ledger,
// approvals and the daily-spend counter. Demo account SECRETS are never
// stored here — they live only in process memory (lib/store.ts), so after a
// restart the owner re-runs setup while history and policy survive.

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Policy } from "./policy";
import type { Approval, LedgerEntry } from "./store";

export function defaultDbPath(): string {
  return process.env.SHARKPAY_DB_PATH ?? resolve(/*turbopackIgnore: true*/ process.cwd(), "data/sharkpay.db");
}

/** Calendar day (Africa/Maputo) used for the daily-limit counter. */
export function dayKey(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Maputo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS policy (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  auto_approve_up_to TEXT NOT NULL,
  hard_per_tx_limit TEXT NOT NULL,
  daily_limit TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  allowed_merchants TEXT NOT NULL,
  allowed_asset_contract TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ledger (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  service_id TEXT NOT NULL,
  service_name TEXT NOT NULL,
  amount TEXT NOT NULL,
  pay_to TEXT NOT NULL,
  outcome TEXT NOT NULL,
  reasons TEXT NOT NULL,
  tx_hash TEXT,
  deliverable TEXT
);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  service_id TEXT NOT NULL,
  service_name TEXT NOT NULL,
  amount TEXT NOT NULL,
  amount_atomic TEXT NOT NULL,
  pay_to TEXT NOT NULL,
  reasons TEXT NOT NULL,
  status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

type Row = Record<string, unknown>;

export class SharkPayDb {
  private db: DatabaseSync;

  constructor(path: string = defaultDbPath()) {
    if (path !== ":memory:") mkdirSync(dirname(resolve(/*turbopackIgnore: true*/ path)), { recursive: true });
    this.db = new DatabaseSync(path);
    // Next.js build workers import routes in parallel and may open the DB
    // concurrently on a fresh clone; wait for the lock instead of failing.
    this.db.exec("PRAGMA busy_timeout = 10000;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  // --- policy (single row, id = 1) ---
  savePolicy(policy: Policy): void {
    this.db
      .prepare(
        `INSERT INTO policy (id, auto_approve_up_to, hard_per_tx_limit, daily_limit,
           expires_at, revoked, allowed_merchants, allowed_asset_contract, updated_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           auto_approve_up_to = excluded.auto_approve_up_to,
           hard_per_tx_limit = excluded.hard_per_tx_limit,
           daily_limit = excluded.daily_limit,
           expires_at = excluded.expires_at,
           revoked = excluded.revoked,
           allowed_merchants = excluded.allowed_merchants,
           allowed_asset_contract = excluded.allowed_asset_contract,
           updated_at = excluded.updated_at`,
      )
      .run(
        policy.autoApproveUpTo,
        policy.hardPerTxLimit,
        policy.dailyLimit,
        policy.expiresAt,
        policy.revoked ? 1 : 0,
        JSON.stringify(policy.allowedMerchants),
        policy.allowedAssetContract,
        new Date().toISOString(),
      );
  }

  loadPolicy(): Policy | null {
    const row = this.db.prepare("SELECT * FROM policy WHERE id = 1").get() as Row | undefined;
    if (!row) return null;
    return {
      autoApproveUpTo: row.auto_approve_up_to as string,
      hardPerTxLimit: row.hard_per_tx_limit as string,
      dailyLimit: row.daily_limit as string,
      expiresAt: row.expires_at as string,
      revoked: row.revoked === 1,
      allowedMerchants: JSON.parse(row.allowed_merchants as string) as string[],
      allowedAssetContract: row.allowed_asset_contract as string,
    };
  }

  // --- ledger (newest first) ---
  insertLedger(entry: LedgerEntry): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO ledger
           (id, at, service_id, service_name, amount, pay_to, outcome, reasons, tx_hash, deliverable)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.at,
        entry.serviceId,
        entry.serviceName,
        entry.amount,
        entry.payTo,
        entry.outcome,
        JSON.stringify(entry.reasons),
        entry.txHash ?? null,
        entry.deliverable ?? null,
      );
  }

  listLedger(limit = 200): LedgerEntry[] {
    const rows = this.db
      .prepare("SELECT * FROM ledger ORDER BY at DESC, rowid DESC LIMIT ?")
      .all(limit) as Row[];
    return rows.map((row) => ({
      id: row.id as string,
      at: row.at as string,
      serviceId: row.service_id as string,
      serviceName: row.service_name as string,
      amount: row.amount as string,
      payTo: row.pay_to as string,
      outcome: row.outcome as LedgerEntry["outcome"],
      reasons: JSON.parse(row.reasons as string) as string[],
      ...(row.tx_hash ? { txHash: row.tx_hash as string } : {}),
      ...(row.deliverable ? { deliverable: row.deliverable as string } : {}),
    }));
  }

  // --- approvals (newest first) ---
  upsertApproval(approval: Approval): void {
    this.db
      .prepare(
        `INSERT INTO approvals
           (id, at, service_id, service_name, amount, amount_atomic, pay_to, reasons, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status = excluded.status`,
      )
      .run(
        approval.id,
        approval.at,
        approval.serviceId,
        approval.serviceName,
        approval.amount,
        approval.amountAtomic,
        approval.payTo,
        JSON.stringify(approval.reasons),
        approval.status,
      );
  }

  listApprovals(limit = 200): Approval[] {
    const rows = this.db
      .prepare("SELECT * FROM approvals ORDER BY at DESC, rowid DESC LIMIT ?")
      .all(limit) as Row[];
    return rows.map((row) => ({
      id: row.id as string,
      at: row.at as string,
      serviceId: row.service_id as string,
      serviceName: row.service_name as string,
      amount: row.amount as string,
      amountAtomic: row.amount_atomic as string,
      payTo: row.pay_to as string,
      reasons: JSON.parse(row.reasons as string) as string[],
      status: row.status as Approval["status"],
    }));
  }

  // --- meta: daily spend counter with day rollover ---
  private getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
      | Row
      | undefined;
    return row ? (row.value as string) : null;
  }

  private setMeta(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  /** Atomic amount spent today; resets to 0 when the calendar day changes. */
  spentTodayAtomic(now: Date = new Date()): string {
    const today = dayKey(now);
    if (this.getMeta("spentDay") !== today) {
      this.setMeta("spentDay", today);
      this.setMeta("spentTodayAtomic", "0");
      return "0";
    }
    return this.getMeta("spentTodayAtomic") ?? "0";
  }

  addSpentTodayAtomic(amountAtomic: string, now: Date = new Date()): string {
    const current = BigInt(this.spentTodayAtomic(now));
    const next = (current + BigInt(amountAtomic)).toString();
    this.setMeta("spentDay", dayKey(now));
    this.setMeta("spentTodayAtomic", next);
    return next;
  }
}

const globalForDb = globalThis as unknown as { __sharkpayDb?: SharkPayDb };

export function getDb(): SharkPayDb {
  return (globalForDb.__sharkpayDb ??= new SharkPayDb());
}
