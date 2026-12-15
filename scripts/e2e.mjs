// End-to-end demo check against a running dev server (default :3000).
// Usage: npm run dev (terminal 1) && npm run e2e (terminal 2)
const BASE = process.env.BASE_URL ?? "http://localhost:3000";

async function post(path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(300000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${path} -> ${res.status}: ${data.error ?? ""}`);
  return data;
}

function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) process.exitCode = 1;
}

console.log("setup (Friendbot + trustlines + SAC deploy)…");
const setup = await post("/api/setup");
check("demo ready", setup.ready === true, `asset contract ${setup.accounts?.assetContract}`);
check("policy contract deployed", !!setup.accounts?.policyContractId, `policy contract ${setup.accounts?.policyContractId}`);

const legit = await post("/api/agent/run", { scenario: "legitimo" });
check("legit purchase paid", legit.result.outcome === "pago", `tx ${legit.result.txHash}`);
check("legit deliverable received", !!legit.result.deliverable, legit.result.deliverable);
check("legit authorized on-chain", legit.result.reasons.join(" ").includes("Autorizado on-chain"));

const attack = await post("/api/agent/run", { scenario: "injecao" });
check("injection attack blocked", attack.result.outcome === "bloqueado");
check("attack reasons mention injection", attack.result.reasons.join(" ").includes("Prompt injection"));

const unknown = await post("/api/agent/run", { scenario: "desconhecido" });
check("unknown merchant blocked", unknown.result.outcome === "bloqueado");

// Portuguese free-text request -> planner picks a new PME service -> firewall -> paid.
const ask = await post("/api/agent/ask", { prompt: "compra uma recarga de airtime" });
check("planner PT escolheu recarga-airtime", ask.plan?.kind === "buy" && ask.plan?.serviceId === "recarga-airtime", ask.plan?.explanation);
check("recarga via agente paga", ask.result.outcome === "pago", `tx ${ask.result.txHash}`);
check("deliverable rotulado demo/simulado", /demo\/simulado/.test(ask.result.deliverable ?? ""), ask.result.deliverable);

const ambiguous = await post("/api/agent/ask", { prompt: "preciso da cotação" });
check("pedido ambíguo não compra nada", ambiguous.plan?.kind === "clarify" && ambiguous.result === null);

const expensive = await post("/api/agent/run", { scenario: "caro" });
check("expensive purchase waits approval", expensive.result.outcome === "aprovacao_pendente");
const approval = expensive.state.approvals.find((a) => a.status === "pendente");
const approved = await post(`/api/approvals/${approval.id}`, { approve: true });
check("approved purchase paid", approved.result.outcome === "aprovado_e_pago", `tx ${approved.result.txHash}`);

console.log("done");
