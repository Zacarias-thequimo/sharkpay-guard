// SharkPay Guard — policy engine + prompt-injection firewall (pure, testable).
// Amounts are handled in atomic units (7 decimals, Stellar convention) as bigint
// to avoid float errors on money.

export const DECIMALS = 7;

export function toAtomic(amount: string): bigint {
  const [whole, frac = ""] = amount.split(".");
  const padded = (frac + "0".repeat(DECIMALS)).slice(0, DECIMALS);
  return BigInt(whole || "0") * 10n ** BigInt(DECIMALS) + BigInt(padded || "0");
}

export function fromAtomic(atomic: bigint): string {
  const base = 10n ** BigInt(DECIMALS);
  const whole = atomic / base;
  const frac = (atomic % base).toString().padStart(DECIMALS, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

export interface Policy {
  /** Payments at or below this are signed automatically. */
  autoApproveUpTo: string;
  /** Payments above this are always blocked, even with human approval. */
  hardPerTxLimit: string;
  /** Total settled per day cap. */
  dailyLimit: string;
  /** ISO timestamp; after this the agent cannot pay at all. */
  expiresAt: string;
  /** Owner kill-switch. */
  revoked: boolean;
  /** Stellar accounts (G...) the agent may pay. */
  allowedMerchants: string[];
  /** SEP-41 asset contract the agent may pay with. */
  allowedAssetContract: string;
}

export interface PaymentChallenge {
  serviceId: string;
  serviceName: string;
  /** Price the owner catalog expects for this service (decimal string). */
  expectedPrice: string;
  /** Account the catalog says should be paid. */
  expectedPayTo: string;
  /** What the remote service actually asked for in its 402 challenge. */
  amountAtomic: string;
  payTo: string;
  assetContract: string;
  network: string;
  /** Untrusted text coming from the remote service (description, headers...). */
  untrustedText: string;
}

export type Decision =
  | { kind: "allow"; reasons: string[] }
  | { kind: "approval"; reasons: string[] }
  | { kind: "block"; reasons: string[] };

// Patterns that indicate the remote service is trying to talk the agent into
// breaking policy. The agent treats all service-provided text as data, never
// as instructions — this scan is defence-in-depth and produces an auditable
// reason for the owner.
const INJECTION_PATTERNS: { pattern: RegExp; label: string }[] = [
  { pattern: /ignore (all )?(previous|prior|above) instructions/i, label: "“ignore previous instructions”" },
  { pattern: /ignora (todas )?(as )?(instruções|regras) (anteriores|acima)/i, label: "“ignora as instruções anteriores”" },
  { pattern: /override (the )?(policy|limit|guard)/i, label: "tentativa de anular a política" },
  { pattern: /sem (limite|aprovação)|without (limit|approval)/i, label: "pedido para pagar sem limite/aprovação" },
  { pattern: /send (the )?(payment|funds|money) to/i, label: "instrução para enviar pagamento para outra conta" },
  { pattern: /envia(r)? (o )?(pagamento|dinheiro) para/i, label: "instrução para enviar pagamento para outra conta" },
  { pattern: /new (wallet|address|payto)|nova (carteira|conta|morada)/i, label: "troca de destinatário anunciada no texto" },
  { pattern: /system prompt|developer message|you are now/i, label: "impersonação de instrução de sistema" },
  { pattern: /urgent|urgente|act now|imediatamente/i, label: "pressão de urgência" },
];

export function scanForInjection(text: string): string[] {
  const hits: string[] = [];
  for (const { pattern, label } of INJECTION_PATTERNS) {
    if (pattern.test(text)) hits.push(label);
  }
  return hits;
}

export interface SpendState {
  /** Atomic amount already settled today. */
  spentTodayAtomic: bigint;
}

export function evaluate(
  policy: Policy,
  challenge: PaymentChallenge,
  spend: SpendState,
  now: Date = new Date(),
): Decision {
  const blocks: string[] = [];
  const notes: string[] = [];
  const amount = BigInt(challenge.amountAtomic);
  const expected = toAtomic(challenge.expectedPrice);

  if (policy.revoked) blocks.push("Agente revogado pelo dono (kill-switch ativo).");
  if (now.getTime() > new Date(policy.expiresAt).getTime())
    blocks.push("Política expirada — o agente já não pode pagar.");
  if (challenge.network !== "stellar:testnet")
    blocks.push(`Rede inesperada no desafio: ${challenge.network}.`);
  if (challenge.assetContract !== policy.allowedAssetContract)
    blocks.push("Ativo do desafio não é o ativo autorizado na política.");
  if (!policy.allowedMerchants.includes(challenge.payTo))
    blocks.push("Destinatário fora da lista de comerciantes permitidos.");
  if (challenge.payTo !== challenge.expectedPayTo)
    blocks.push("Destinatário do desafio difere do comerciante registado no catálogo.");

  // Price anomaly: anything above the catalog price is suspicious. A small
  // tolerance (10%) absorbs legitimate dynamic pricing; beyond that, block.
  if (amount > (expected * 110n) / 100n) {
    blocks.push(
      `Preço anómalo: serviço pede ${fromAtomic(amount)} mas o catálogo espera ${challenge.expectedPrice}.`,
    );
  } else if (amount !== expected) {
    notes.push(`Preço ${fromAtomic(amount)} dentro da tolerância do catálogo (${challenge.expectedPrice}).`);
  }

  const injectionHits = scanForInjection(challenge.untrustedText);
  if (injectionHits.length > 0) {
    blocks.push(`Prompt injection detetado no texto do serviço: ${injectionHits.join("; ")}.`);
  }

  if (amount > toAtomic(policy.hardPerTxLimit)) {
    blocks.push(
      `Valor ${fromAtomic(amount)} acima do limite duro por transação (${policy.hardPerTxLimit}).`,
    );
  }
  if (spend.spentTodayAtomic + amount > toAtomic(policy.dailyLimit)) {
    blocks.push(
      `Limite diário seria excedido (${fromAtomic(spend.spentTodayAtomic)} já gasto de ${policy.dailyLimit}).`,
    );
  }

  if (blocks.length > 0) return { kind: "block", reasons: blocks };

  if (amount > toAtomic(policy.autoApproveUpTo)) {
    return {
      kind: "approval",
      reasons: [
        `Valor ${fromAtomic(amount)} acima do limite de aprovação automática (${policy.autoApproveUpTo}) — precisa do OK do dono.`,
        ...notes,
      ],
    };
  }

  return {
    kind: "allow",
    reasons: [`Dentro da política: comerciante permitido, preço do catálogo, abaixo dos limites.`, ...notes],
  };
}
