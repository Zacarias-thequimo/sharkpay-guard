// Portuguese request planner: turns the owner's free-text request
// ("compra uma recarga de airtime") into a catalog service choice.
//
// Deterministic keyword rules by default — no LLM needed. An optional
// OpenAI-compatible LLM (LLM_API_KEY + LLM_MODEL / LLM_BASE_URL) may pick
// the serviceId, but only from the closed catalog list, validated against
// the catalog, with deterministic fallback on any failure.
//
// IMPORTANT: the planner only CHOOSES a service. It never authorizes a
// payment — every purchase still goes through evaluate() in lib/policy.ts
// before anything is signed (see lib/agent.ts buyService).

import { CATALOG, getService, type CatalogService } from "./catalog";

export interface PlanOption {
  serviceId: string;
  name: string;
  price: string;
}

export type Plan =
  | {
      kind: "buy";
      serviceId: string;
      serviceName: string;
      price: string;
      explanation: string;
      matchedKeywords: string[];
      source: "regras" | "llm";
    }
  | {
      kind: "clarify";
      explanation: string;
      options: PlanOption[];
      matchedKeywords: string[];
      source: "regras" | "llm";
    };

/** Lowercase + strip accents so "cotação" and "cotacao" match the same rule. */
export function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Weighted PT keyword rules per catalog service. Phrases (with spaces) are
// strong signals; single words are weaker. Bare "cotacao" is deliberately
// absent: it is ambiguous between dados-cambio and cotacao-payout, so
// "preciso da cotação" asks for clarification instead of guessing.
const RULES: Record<string, { phrase: string; weight: number }[]> = {
  "sms-otp": [
    { phrase: "sms otp", weight: 3 },
    { phrase: "codigo otp", weight: 3 },
    { phrase: "envia sms", weight: 3 },
    { phrase: "enviar sms", weight: 3 },
    { phrase: "mensagem de texto", weight: 2 },
    { phrase: "otp", weight: 3 },
    { phrase: "sms", weight: 2 },
  ],
  "pesquisa-mercado": [
    { phrase: "pesquisa de mercado", weight: 3 },
    { phrase: "precos de mercado", weight: 3 },
    { phrase: "precos dos concorrentes", weight: 3 },
    { phrase: "concorrentes", weight: 2 },
    { phrase: "pesquisa", weight: 2 },
    { phrase: "mercado", weight: 1 },
  ],
  "dados-cambio": [
    { phrase: "taxa de cambio", weight: 3 },
    { phrase: "cotacao do dolar", weight: 3 },
    { phrase: "cotacao mzn", weight: 3 },
    { phrase: "cambio", weight: 3 },
    { phrase: "dolar", weight: 2 },
    { phrase: "usd", weight: 2 },
    { phrase: "mzn usd", weight: 3 },
  ],
  "recarga-airtime": [
    { phrase: "recarga de airtime", weight: 3 },
    { phrase: "airtime", weight: 3 },
    { phrase: "recarga", weight: 3 },
    { phrase: "credito movel", weight: 2 },
    { phrase: "saldo do telemovel", weight: 2 },
    { phrase: "saldo movel", weight: 2 },
  ],
  "cotacao-payout": [
    { phrase: "cotacao para pagar", weight: 3 },
    { phrase: "pagar via m pesa", weight: 3 },
    { phrase: "pagar via e mola", weight: 3 },
    { phrase: "payout", weight: 3 },
    { phrase: "m pesa", weight: 3 },
    { phrase: "mpesa", weight: 3 },
    { phrase: "e mola", weight: 3 },
    { phrase: "emola", weight: 3 },
    { phrase: "pagamento movel", weight: 2 },
    { phrase: "taxa de payout", weight: 3 },
  ],
  "verificacao-empresa": [
    { phrase: "verifica o nuit", weight: 3 },
    { phrase: "verificar o nuit", weight: 3 },
    { phrase: "verificacao de empresa", weight: 3 },
    { phrase: "verifica a empresa", weight: 3 },
    { phrase: "nuit", weight: 3 },
    { phrase: "empresa", weight: 1 },
  ],
};

interface Scored {
  service: CatalogService;
  score: number;
  matched: string[];
}

function scoreServices(prompt: string): Scored[] {
  const text = ` ${normalize(prompt)} `;
  return CATALOG.map((service) => {
    let score = 0;
    const matched: string[] = [];
    for (const rule of RULES[service.id] ?? []) {
      if (text.includes(` ${rule.phrase} `) || text.includes(` ${rule.phrase}`)) {
        score += rule.weight;
        matched.push(rule.phrase);
      }
    }
    return { service, score, matched };
  }).sort((a, b) => b.score - a.score);
}

function option(service: CatalogService): PlanOption {
  return { serviceId: service.id, name: service.name, price: service.price };
}

/** Pure deterministic planner. Ambiguous/unknown requests buy nothing. */
export function planDeterministic(prompt: string): Plan {
  const scored = scoreServices(prompt);
  const [top, second] = scored;

  if (!top || top.score < 2) {
    // Bare "cotação" is the classic ambiguity: câmbio MZN/USD vs payout.
    if (` ${normalize(prompt)} `.includes(" cotacao ")) {
      const candidates = ["dados-cambio", "cotacao-payout"]
        .map((id) => getService(id)!)
        .filter(Boolean);
      return {
        kind: "clarify",
        explanation:
          "“Cotação” pode ser a cotação MZN/USD ou a cotação de payout M-Pesa/e-Mola, " +
          "por isso não comprei nada. Qual delas queres?",
        options: candidates.map(option),
        matchedKeywords: ["cotacao"],
        source: "regras",
      };
    }
    return {
      kind: "clarify",
      explanation:
        "Não percebi que serviço queres comprar, por isso não comprei nada. " +
        "Escolhe uma das opções do catálogo ou reformula o pedido.",
      options: CATALOG.map(option),
      matchedKeywords: [],
      source: "regras",
    };
  }

  // Two services with comparable signals = ambiguous: ask, don't guess.
  // (Ratio, not absolute difference: stacked phrases inflate both scores.)
  if (second && second.score >= 3 && second.score >= top.score / 2) {
    const candidates = scored.filter((s) => s.score >= 3 && s.score >= top.score / 2);
    return {
      kind: "clarify",
      explanation:
        `O pedido pode ser ${candidates.map((c) => `“${c.service.name}”`).join(" ou ")}, ` +
        "por isso não comprei nada. Qual deles queres?",
      options: candidates.map((c) => option(c.service)),
      matchedKeywords: candidates.flatMap((c) => c.matched),
      source: "regras",
    };
  }

  return {
    kind: "buy",
    serviceId: top.service.id,
    serviceName: top.service.name,
    price: top.service.price,
    explanation:
      `Percebi “${top.matched.join("”, “")}” no pedido, por isso vou comprar ` +
      `“${top.service.name}” por ${top.service.price} USDC. ` +
      "A compra ainda passa pelo firewall da política antes de qualquer assinatura.",
    matchedKeywords: top.matched,
    source: "regras",
  };
}

export interface LlmConfig {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
}

export function llmConfigFromEnv(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  return {
    apiKey: env.LLM_API_KEY || undefined,
    model: env.LLM_MODEL || undefined,
    baseUrl: env.LLM_BASE_URL || undefined,
  };
}

type FetchFn = typeof fetch;

/**
 * Planner with optional LLM. Without LLM_API_KEY this is exactly the
 * deterministic planner. With a key, the LLM may only return a serviceId
 * from the closed catalog list (or null to ask for clarification); any
 * error, timeout or invalid id falls back to the deterministic rules.
 */
export async function planRequest(
  prompt: string,
  config: LlmConfig = llmConfigFromEnv(),
  fetchFn: FetchFn = fetch,
): Promise<Plan> {
  if (!config.apiKey) return planDeterministic(prompt);

  const baseUrl = (config.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
  const model = config.model ?? "gpt-4o-mini";
  const catalogList = CATALOG.map((s) => `- ${s.id}: ${s.name} (${s.price} USDC)`).join("\n");

  try {
    const res = await fetchFn(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content:
              "Escolhes UM serviço do catálogo para o pedido do dono de uma PME em Moçambique. " +
              'Responde só com JSON: {"serviceId": "<id do catálogo>"} ou {"serviceId": null} ' +
              "se o pedido for ambíguo ou não corresponder a nenhum serviço. " +
              "Nunca inventes ids fora da lista.\nCatálogo:\n" +
              catalogList,
          },
          { role: "user", content: prompt },
        ],
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`LLM respondeu ${res.status}`);
    const data = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    const content = data.choices?.[0]?.message?.content;
    if (!content) throw new Error("LLM sem conteúdo");
    const parsed = JSON.parse(content) as { serviceId?: unknown };

    if (parsed.serviceId === null) {
      return {
        kind: "clarify",
        explanation:
          "Não ficou claro que serviço queres, por isso não comprei nada. " +
          "Escolhe uma das opções do catálogo ou reformula o pedido.",
        options: CATALOG.map(option),
        matchedKeywords: [],
        source: "llm",
      };
    }
    // Closed-list validation: anything outside the catalog is discarded.
    const service = typeof parsed.serviceId === "string" ? getService(parsed.serviceId) : undefined;
    if (!service) throw new Error("LLM devolveu serviceId fora do catálogo");

    return {
      kind: "buy",
      serviceId: service.id,
      serviceName: service.name,
      price: service.price,
      explanation:
        `O assistente interpretou o pedido como “${service.name}” (${service.price} USDC). ` +
        "A compra ainda passa pelo firewall da política antes de qualquer assinatura.",
      matchedKeywords: [],
      source: "llm",
    };
  } catch {
    // Any LLM failure (network, auth, bad JSON, invalid id) → rules.
    return planDeterministic(prompt);
  }
}
