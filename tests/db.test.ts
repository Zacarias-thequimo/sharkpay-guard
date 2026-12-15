import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SharkPayDb, dayKey } from "../lib/db";
import { parseAssetMode, CIRCLE_USDC_CONTRACT, CIRCLE_USDC_ISSUER } from "../lib/asset-mode";
import * as StellarSdk from "@stellar/stellar-sdk";
import type { Policy } from "../lib/policy";

function tempDbPath(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "sharkpay-test-"));
  return { path: join(dir, "test.db"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const policy: Policy = {
  autoApproveUpTo: "0.10",
  hardPerTxLimit: "1.00",
  dailyLimit: "0.50",
  expiresAt: new Date(Date.now() + 86400000).toISOString(),
  revoked: true,
  allowedMerchants: ["G" + "A".repeat(55), "G" + "B".repeat(55)],
  allowedAssetContract: "C" + "C".repeat(55),
};

test("política, ledger e aprovações sobrevivem a fechar e reabrir a BD", () => {
  const { path, cleanup } = tempDbPath();
  try {
    const db = new SharkPayDb(path);
    db.savePolicy(policy);
    db.insertLedger({
      id: "l1",
      at: "2026-12-15T10:00:00.000Z",
      serviceId: "recarga-airtime",
      serviceName: "Recarga de airtime",
      amount: "0.02",
      payTo: "G" + "A".repeat(55),
      outcome: "pago",
      reasons: ["Dentro da política."],
      txHash: "abc123",
      deliverable: "Recarga (demo/simulado).",
    });
    db.insertLedger({
      id: "l2",
      at: "2026-12-15T11:00:00.000Z",
      serviceId: "dados-cambio",
      serviceName: "Cotação MZN/USD",
      amount: "0.09",
      payTo: "G" + "B".repeat(55),
      outcome: "bloqueado",
      reasons: ["Prompt injection detetado."],
    });
    db.upsertApproval({
      id: "a1",
      at: "2026-12-15T12:00:00.000Z",
      serviceId: "pesquisa-mercado",
      serviceName: "Pesquisa de mercado",
      amount: "0.25",
      amountAtomic: "2500000",
      payTo: "G" + "A".repeat(55),
      reasons: ["Acima do limite automático."],
      status: "pendente",
    });
    db.close();

    const reopened = new SharkPayDb(path);
    assert.deepEqual(reopened.loadPolicy(), policy);
    const ledger = reopened.listLedger();
    assert.equal(ledger.length, 2);
    assert.equal(ledger[0].id, "l2"); // newest first
    assert.equal(ledger[1].txHash, "abc123");
    const approvals = reopened.listApprovals();
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].status, "pendente");

    // Status update persists too.
    reopened.upsertApproval({ ...approvals[0], status: "aprovada" });
    reopened.close();
    const again = new SharkPayDb(path);
    assert.equal(again.listApprovals()[0].status, "aprovada");
    again.close();
  } finally {
    cleanup();
  }
});

test("spentToday acumula no mesmo dia e repõe quando o dia muda", () => {
  const db = new SharkPayDb(":memory:");
  const day1 = new Date("2026-12-15T08:00:00.000Z"); // 10:00 em Maputo
  const day2 = new Date("2026-12-16T08:00:00.000Z");
  assert.equal(db.spentTodayAtomic(day1), "0");
  assert.equal(db.addSpentTodayAtomic("200000", day1), "200000");
  assert.equal(db.addSpentTodayAtomic("50000", day1), "250000");
  assert.equal(db.spentTodayAtomic(day1), "250000");
  assert.equal(db.spentTodayAtomic(day2), "0"); // rollover
  assert.equal(db.addSpentTodayAtomic("100000", day2), "100000");
  db.close();
});

test("dayKey usa o dia de Maputo", () => {
  // 23:30 UTC = 01:30 do dia seguinte em Maputo (UTC+2).
  assert.equal(dayKey(new Date("2026-12-15T23:30:00.000Z")), "2026-12-16");
  assert.equal(dayKey(new Date("2026-12-15T10:00:00.000Z")), "2026-12-15");
});

test("BD vazia devolve política null e listas vazias", () => {
  const db = new SharkPayDb(":memory:");
  assert.equal(db.loadPolicy(), null);
  assert.deepEqual(db.listLedger(), []);
  assert.deepEqual(db.listApprovals(), []);
  db.close();
});

test("ASSET_MODE: demo por omissão, circle explícito, inválido falha", () => {
  assert.equal(parseAssetMode(undefined), "demo");
  assert.equal(parseAssetMode(""), "demo");
  assert.equal(parseAssetMode("demo"), "demo");
  assert.equal(parseAssetMode(" CIRCLE "), "circle");
  assert.throws(() => parseAssetMode("mainnet"), /ASSET_MODE inválido/);
});

test("issuer Circle testnet deriva o contrato SAC esperado (offline)", () => {
  const derived = new StellarSdk.Asset("USDC", CIRCLE_USDC_ISSUER).contractId(
    StellarSdk.Networks.TESTNET,
  );
  assert.equal(derived, CIRCLE_USDC_CONTRACT);
});
