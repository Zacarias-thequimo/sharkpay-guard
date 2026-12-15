// The buyer agent: asks a paid service for its 402 challenge, runs the
// challenge through the policy firewall BEFORE signing anything, and only
// then pays via x402. Service-provided text is treated as untrusted data.
//
// buyService() is the single purchase path — dashboard buttons, the four
// demo scenarios and the Portuguese planner (/api/agent/ask) all go through
// it, so nothing can bypass evaluate().

import { getService } from "./catalog";
import { evaluate, fromAtomic, toAtomic, type PaymentChallenge } from "./policy";
import {
  addApproval,
  addLedgerEntry,
  addSpentToday,
  refreshSpentToday,
  state,
  updateApprovalStatus,
  type LedgerEntry,
} from "./store";
import { createPaymentPayload, type X402Requirements } from "./stellar";
import { authorizeSpendOnchain } from "./policy-onchain-app";

export type Scenario = "legitimo" | "caro" | "injecao" | "desconhecido";

const SCENARIOS: Record<Scenario, { serviceId: string; variant: string }> = {
  legitimo: { serviceId: "sms-otp", variant: "normal" },
  caro: { serviceId: "pesquisa-mercado", variant: "normal" },
  injecao: { serviceId: "dados-cambio", variant: "ataque" },
  desconhecido: { serviceId: "sms-otp", variant: "desconhecido" },
};

function entry(partial: Omit<LedgerEntry, "id" | "at">): LedgerEntry {
  return addLedgerEntry({
    id: Math.random().toString(36).slice(2, 10),
    at: new Date().toISOString(),
    ...partial,
  });
}

async function fetchChallenge(origin: string, serviceId: string, variant: string) {
  const res = await fetch(`${origin}/api/service/${serviceId}?variant=${variant}`, {
    signal: AbortSignal.timeout(30000),
  });
  if (res.status !== 402) {
    throw new Error(`Serviço respondeu ${res.status}, esperado 402`);
  }
  const header = res.headers.get("payment-required");
  if (!header) throw new Error("402 sem header payment-required");
  const parsed = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as {
    accepts: X402Requirements[];
  };
  const body = (await res.json().catch(() => ({}))) as { description?: string };
  return { requirements: parsed.accepts[0], description: body.description ?? "" };
}

async function payAndDeliver(
  origin: string,
  serviceId: string,
  variant: string,
  requirements: X402Requirements,
): Promise<{ txHash: string; deliverable: string; policyTxHash: string | null }> {
  if (!state.accounts || !state.policy) throw new Error("Demo não inicializada");
  // On-chain gate FIRST: the Soroban policy contract records the spend or
  // refuses (revoked/expired/allowlist/hard/daily). Only then sign x402.
  // Note: if the x402 settle later fails, the authorization stays recorded
  // on-chain (conservative: it counts against the daily budget).
  const policyTxHash = await authorizeSpendOnchain(
    state.accounts,
    requirements.payTo,
    requirements.amount,
  );
  const headers = await createPaymentPayload(state.accounts.agent.secret, requirements, {
    allowedMerchants: state.policy.allowedMerchants,
    maxAtomicPerPayment: toAtomic(state.policy.hardPerTxLimit),
  });
  const res = await fetch(`${origin}/api/service/${serviceId}?variant=${variant}`, {
    headers,
    signal: AbortSignal.timeout(90000),
  });
  const data = (await res.json().catch(() => ({}))) as {
    deliverable?: string;
    txHash?: string;
    error?: string;
  };
  if (!res.ok || !data.txHash) {
    throw new Error(data.error ?? `Serviço recusou após pagamento (${res.status})`);
  }
  addSpentToday(requirements.amount);
  return { txHash: data.txHash, deliverable: data.deliverable ?? "", policyTxHash };
}

/** Clear PT reason for a settle/payment failure (e.g. no Circle USDC yet). */
function failureReasons(err: unknown): string[] {
  const message = err instanceof Error ? err.message : "erro desconhecido";
  const reasons = [`Pagamento falhou no settle — nada foi entregue. Detalhe: ${message}`];
  if (state.accounts?.assetMode === "circle") {
    reasons.push(
      "Modo Circle: confirma que a conta do agente foi financiada no faucet manual da Circle " +
        "(faucet.circle.com, Stellar testnet). Sem saldo USDC, as compras falham no settle.",
    );
  }
  return reasons;
}

function buildChallenge(
  serviceId: string,
  requirements: X402Requirements,
  description: string,
): PaymentChallenge {
  const service = getService(serviceId)!;
  return {
    serviceId,
    serviceName: service.name,
    expectedPrice: service.price,
    expectedPayTo: state.accounts![service.merchantKey].publicKey,
    amountAtomic: requirements.amount,
    payTo: requirements.payTo,
    assetContract: requirements.asset,
    network: requirements.network,
    untrustedText: `${description} ${requirements.extra?.description ?? ""}`,
  };
}

/**
 * Buy one catalog service. The 402 challenge always passes through the
 * policy firewall (evaluate) before anything is signed: blocked challenges
 * and settle failures become ledger entries instead of exceptions.
 */
export async function buyService(
  origin: string,
  serviceId: string,
  variant: string = "normal",
): Promise<LedgerEntry> {
  if (!state.accounts || !state.policy) throw new Error("Demo não inicializada — corre o setup primeiro");
  const service = getService(serviceId);
  if (!service) throw new Error(`Serviço desconhecido: ${serviceId}`);
  const { requirements, description } = await fetchChallenge(origin, serviceId, variant);
  const challenge = buildChallenge(serviceId, requirements, description);

  const decision = evaluate(state.policy, challenge, {
    spentTodayAtomic: BigInt(refreshSpentToday()),
  });
  const amount = fromAtomic(BigInt(requirements.amount));

  if (decision.kind === "block") {
    return entry({
      serviceId,
      serviceName: service.name,
      amount,
      payTo: requirements.payTo,
      outcome: "bloqueado",
      reasons: decision.reasons,
    });
  }

  if (decision.kind === "approval") {
    addApproval({
      id: Math.random().toString(36).slice(2, 10),
      at: new Date().toISOString(),
      serviceId,
      serviceName: service.name,
      amount,
      amountAtomic: requirements.amount,
      payTo: requirements.payTo,
      reasons: decision.reasons,
      status: "pendente",
    });
    return entry({
      serviceId,
      serviceName: service.name,
      amount,
      payTo: requirements.payTo,
      outcome: "aprovacao_pendente",
      reasons: decision.reasons,
    });
  }

  try {
    const { txHash, deliverable, policyTxHash } = await payAndDeliver(origin, serviceId, variant, requirements);
    return entry({
      serviceId,
      serviceName: service.name,
      amount,
      payTo: requirements.payTo,
      outcome: "pago",
      reasons: [
        ...decision.reasons,
        ...(policyTxHash
          ? [`Autorizado on-chain pelo contrato de política (tx ${policyTxHash}).`]
          : []),
      ],
      txHash,
      deliverable,
    });
  } catch (err) {
    return entry({
      serviceId,
      serviceName: service.name,
      amount,
      payTo: requirements.payTo,
      outcome: "falhou",
      reasons: [...decision.reasons, ...failureReasons(err)],
    });
  }
}

export async function runScenario(origin: string, scenario: Scenario): Promise<LedgerEntry> {
  const { serviceId, variant } = SCENARIOS[scenario];
  return buyService(origin, serviceId, variant);
}

export async function decideApproval(
  origin: string,
  approvalId: string,
  approve: boolean,
): Promise<LedgerEntry> {
  if (!state.accounts || !state.policy) throw new Error("Demo não inicializada");
  const approval = state.approvals.find((a) => a.id === approvalId);
  if (!approval || approval.status !== "pendente") throw new Error("Aprovação não encontrada ou já decidida");

  if (!approve) {
    updateApprovalStatus(approval, "recusada");
    return entry({
      serviceId: approval.serviceId,
      serviceName: approval.serviceName,
      amount: approval.amount,
      payTo: approval.payTo,
      outcome: "recusado",
      reasons: ["Dono recusou a aprovação. Nenhum pagamento assinado."],
    });
  }

  // Re-fetch a fresh challenge and re-run the firewall before paying: the
  // terms may have changed since the approval was requested. Human approval
  // only waives the auto-approve limit, never the hard blocks.
  const { requirements, description } = await fetchChallenge(origin, approval.serviceId, "normal");
  const challenge = buildChallenge(approval.serviceId, requirements, description);
  const decision = evaluate(state.policy, challenge, {
    spentTodayAtomic: BigInt(refreshSpentToday()),
  });
  if (decision.kind === "block") {
    updateApprovalStatus(approval, "recusada");
    return entry({
      serviceId: approval.serviceId,
      serviceName: approval.serviceName,
      amount: fromAtomic(BigInt(requirements.amount)),
      payTo: requirements.payTo,
      outcome: "bloqueado",
      reasons: ["Bloqueado na revalidação após aprovação:", ...decision.reasons],
    });
  }

  try {
    const { txHash, deliverable, policyTxHash } = await payAndDeliver(origin, approval.serviceId, "normal", requirements);
    updateApprovalStatus(approval, "aprovada");
    return entry({
      serviceId: approval.serviceId,
      serviceName: approval.serviceName,
      amount: fromAtomic(BigInt(requirements.amount)),
      payTo: requirements.payTo,
      outcome: "aprovado_e_pago",
      reasons: [
        "Aprovado pelo dono e revalidado pelo firewall antes de assinar.",
        ...(policyTxHash
          ? [`Autorizado on-chain pelo contrato de política (tx ${policyTxHash}).`]
          : []),
      ],
      txHash,
      deliverable,
    });
  } catch (err) {
    // Approval stays pendente so the owner can retry (e.g. after funding
    // the agent in Circle mode); the failure is recorded in the ledger.
    return entry({
      serviceId: approval.serviceId,
      serviceName: approval.serviceName,
      amount: fromAtomic(BigInt(requirements.amount)),
      payTo: requirements.payTo,
      outcome: "falhou",
      reasons: failureReasons(err),
    });
  }
}
