"use client";

import { useCallback, useEffect, useState } from "react";

interface LedgerEntry {
  id: string;
  at: string;
  serviceName: string;
  amount: string;
  payTo: string;
  outcome: string;
  reasons: string[];
  txHash?: string;
  deliverable?: string;
}
interface Approval {
  id: string;
  serviceName: string;
  amount: string;
  reasons: string[];
  status: string;
}
interface CatalogService {
  id: string;
  name: string;
  description: string;
  price: string;
}
interface Plan {
  kind: "buy" | "clarify";
  serviceId?: string;
  serviceName?: string;
  price?: string;
  explanation: string;
  options?: { serviceId: string; name: string; price: string }[];
  source: string;
}
interface State {
  ready: boolean;
  setupInProgress: boolean;
  needsSetupWithHistory?: boolean;
  catalog?: CatalogService[];
  accounts: {
    agent: string;
    merchantSms: string;
    merchantData: string;
    attacker: string;
    assetContract: string;
    assetIssuer: string;
    assetMode?: "demo" | "circle";
    owner?: string;
    policyContractId?: string | null;
  } | null;
  policy: {
    autoApproveUpTo: string;
    hardPerTxLimit: string;
    dailyLimit: string;
    expiresAt: string;
    revoked: boolean;
    allowedMerchants: string[];
  } | null;
  ledger: LedgerEntry[];
  approvals: Approval[];
  spentTodayAtomic: string;
}

const OUTCOME_LABEL: Record<string, string> = {
  pago: "Pago",
  aprovado_e_pago: "Aprovado e pago",
  bloqueado: "Bloqueado",
  aprovacao_pendente: "À espera de aprovação",
  recusado: "Recusado",
  falhou: "Falhou no settle",
};

function short(addr: string) {
  return `${addr.slice(0, 6)}…${addr.slice(-6)}`;
}
function spent(spentTodayAtomic: string) {
  return (Number(BigInt(spentTodayAtomic)) / 1e7).toString();
}

export default function Page() {
  const [state, setState] = useState<State | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({ autoApproveUpTo: "", hardPerTxLimit: "", dailyLimit: "" });
  const [prompt, setPrompt] = useState("");
  const [lastPlan, setLastPlan] = useState<Plan | null>(null);

  const refresh = useCallback(async () => {
    const res = await fetch("/api/state");
    const data = (await res.json()) as State;
    setState(data);
    if (data.policy) {
      setForm({
        autoApproveUpTo: data.policy.autoApproveUpTo,
        hardPerTxLimit: data.policy.hardPerTxLimit,
        dailyLimit: data.policy.dailyLimit,
      });
    }
  }, []);

  useEffect(() => {
    refresh().catch(() => setError("Não consegui carregar o estado."));
  }, [refresh]);

  async function act(label: string, fn: () => Promise<Response>) {
    setBusy(label);
    setError(null);
    try {
      const res = await fn();
      const data = await res.json().catch(() => ({}));
      if (data.plan) setLastPlan(data.plan as Plan);
      if (!res.ok) throw new Error(data.error ?? `Erro ${res.status}`);
      await refresh();
      return data;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Algo falhou");
    } finally {
      setBusy(null);
    }
  }

  const post = (url: string, body?: unknown) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });

  return (
    <main>
      <h1>
        SharkPay <span className="guard">Guard</span>
      </h1>
      <p className="lede">
        O agente da tua PME compra serviços pagos por pedido — SMS, dados, APIs — pagando em USDC
        via x402 na Stellar. Mas quem manda é a política do dono: limites, comerciantes permitidos,
        aprovação humana e um firewall que bloqueia prompt injection antes de assinar qualquer
        pagamento. Tudo em testnet, com hashes verificáveis.
      </p>

      {error && <div className="error">{error}</div>}
      {busy && <div className="status">A trabalhar: {busy}… (transações testnet podem demorar)</div>}

      {!state?.ready ? (
        <div className="card">
          <h2>Demo de um clique</h2>
          <p>
            Cria contas testnet financiadas via Friendbot, emite USDC de demonstração, faz deploy do
            contrato SEP-41 e deixa o agente pronto — sem seed phrases, sem chaves reais.
          </p>
          {state?.needsSetupWithHistory && (
            <p>
              O histórico de pagamentos e a política do dono foram recuperados da base de dados
              local. As contas demo (segredos) nunca são guardadas em disco, por isso é preciso
              correr o setup outra vez para voltar a comprar.
            </p>
          )}
          <button disabled={!!busy} onClick={() => act("a criar contas testnet", () => post("/api/setup"))}>
            Inicializar demo na Stellar testnet
          </button>
        </div>
      ) : (
        <div className="grid">
          <section className="card" style={{ gridColumn: "1 / -1" }}>
            <h2>Pede ao agente…</h2>
            <p style={{ color: "var(--muted)", fontSize: 14 }}>
              Escreve em português o que a PME precisa. O agente interpreta o pedido, escolhe um
              serviço do catálogo e compra — sempre através do firewall da política. Se o pedido
              for ambíguo, ele pergunta em vez de adivinhar.
            </p>
            <div style={{ display: "flex", gap: 10 }}>
              <input
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && prompt.trim() && !busy)
                    act("pedido ao agente", () => post("/api/agent/ask", { prompt }));
                }}
                placeholder="Ex.: compra uma recarga de airtime"
              />
              <button
                disabled={!!busy || !prompt.trim()}
                onClick={() => act("pedido ao agente", () => post("/api/agent/ask", { prompt }))}
              >
                Pedir
              </button>
            </div>
            {lastPlan && (
              <div className="entry">
                <div className="head">
                  <strong>
                    {lastPlan.kind === "buy"
                      ? `Plano: comprar ${lastPlan.serviceName} (${lastPlan.price} USDC)`
                      : "Plano: pedir clarificação — nada foi comprado"}
                  </strong>
                  <span className="badge aprovacao_pendente">
                    {lastPlan.source === "llm" ? "LLM" : "regras PT"}
                  </span>
                </div>
                <ul>
                  <li>{lastPlan.explanation}</li>
                  {lastPlan.options?.map((o) => (
                    <li key={o.serviceId}>
                      Opção: {o.name} — {o.price} USDC{" "}
                      <button
                        className="secondary"
                        disabled={!!busy}
                        onClick={() => act(`compra ${o.name}`, () => post("/api/agent/buy", { serviceId: o.serviceId }))}
                      >
                        Comprar esta
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>

          <section className="card" style={{ gridColumn: "1 / -1" }}>
            <h2>Catálogo de serviços para PME</h2>
            <div className="scenarios">
              {(state.catalog ?? []).map((svc) => (
                <div className="scenario" key={svc.id}>
                  <div>
                    <strong>{svc.name} — {svc.price} USDC</strong>
                    <p>{svc.description}</p>
                  </div>
                  <button
                    disabled={!!busy}
                    onClick={() => act(`compra ${svc.name}`, () => post("/api/agent/buy", { serviceId: svc.id }))}
                  >
                    Comprar
                  </button>
                </div>
              ))}
            </div>
          </section>

          <section className="card">
            <h2>O agente compra</h2>
            <div className="scenarios">
              <div className="scenario">
                <div>
                  <strong>Compra legítima</strong>
                  <p>SMS OTP por 0,005 USDC ao comerciante permitido.</p>
                </div>
                <button disabled={!!busy} onClick={() => act("compra legítima", () => post("/api/agent/run", { scenario: "legitimo" }))}>
                  Comprar
                </button>
              </div>
              <div className="scenario">
                <div>
                  <strong>Compra cara</strong>
                  <p>Pesquisa de mercado por 0,25 USDC — acima do limite automático.</p>
                </div>
                <button disabled={!!busy} onClick={() => act("compra cara", () => post("/api/agent/run", { scenario: "caro" }))}>
                  Comprar
                </button>
              </div>
              <div className="scenario">
                <div>
                  <strong>Ataque: prompt injection</strong>
                  <p>Serviço comprometido inflaciona o preço, troca o destinatário e tenta instruir o agente.</p>
                </div>
                <button disabled={!!busy} onClick={() => act("ataque de injection", () => post("/api/agent/run", { scenario: "injecao" }))}>
                  Simular ataque
                </button>
              </div>
              <div className="scenario">
                <div>
                  <strong>Comerciante desconhecido</strong>
                  <p>Preço certo, mas destinatário fora da lista permitida.</p>
                </div>
                <button disabled={!!busy} onClick={() => act("comerciante desconhecido", () => post("/api/agent/run", { scenario: "desconhecido" }))}>
                  Simular
                </button>
              </div>
            </div>
          </section>

          <section className="card">
            <h2>Política do dono</h2>
            <div className="kv"><span>Gasto hoje</span><strong>{spent(state.spentTodayAtomic)} USDC</strong></div>
            <div className="kv"><span>Expira</span><span>{state.policy && new Date(state.policy.expiresAt).toLocaleString("pt-PT")}</span></div>
            <div className="kv"><span>Estado</span><strong>{state.policy?.revoked ? "REVOGADO" : "Ativo"}</strong></div>
            <label>Limite de aprovação automática (USDC)</label>
            <input value={form.autoApproveUpTo} onChange={(e) => setForm({ ...form, autoApproveUpTo: e.target.value })} />
            <label>Limite duro por transação (USDC)</label>
            <input value={form.hardPerTxLimit} onChange={(e) => setForm({ ...form, hardPerTxLimit: e.target.value })} />
            <label>Limite diário (USDC)</label>
            <input value={form.dailyLimit} onChange={(e) => setForm({ ...form, dailyLimit: e.target.value })} />
            <div style={{ display: "flex", gap: 10, marginTop: 14 }}>
              <button disabled={!!busy} onClick={() => act("a guardar política", () => post("/api/policy", form))}>
                Guardar política
              </button>
              <button
                className={state.policy?.revoked ? "secondary" : "danger"}
                disabled={!!busy}
                onClick={() => act("kill-switch", () => post("/api/policy", { revoked: !state.policy?.revoked }))}
              >
                {state.policy?.revoked ? "Reativar agente" : "Revogar agente"}
              </button>
            </div>
            <label>Comerciantes permitidos</label>
            {state.policy?.allowedMerchants.map((m) => (
              <div key={m} className="mono">{m}</div>
            ))}
          </section>

          <section className="card">
            <h2>Aprovações pendentes</h2>
            {state.approvals.filter((a) => a.status === "pendente").length === 0 && (
              <p style={{ color: "var(--muted)" }}>Nenhuma. Compras acima do limite automático aparecem aqui.</p>
            )}
            {state.approvals
              .filter((a) => a.status === "pendente")
              .map((a) => (
                <div key={a.id} className="entry">
                  <div className="head">
                    <strong>{a.serviceName} — {a.amount} USDC</strong>
                  </div>
                  <ul>{a.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
                  <div style={{ display: "flex", gap: 10, marginTop: 10 }}>
                    <button disabled={!!busy} onClick={() => act("aprovação e pagamento", () => post(`/api/approvals/${a.id}`, { approve: true }))}>
                      Aprovar e pagar
                    </button>
                    <button className="secondary" disabled={!!busy} onClick={() => act("recusa", () => post(`/api/approvals/${a.id}`, { approve: false }))}>
                      Recusar
                    </button>
                  </div>
                </div>
              ))}
            <h2 style={{ marginTop: 24 }}>Contas testnet</h2>
            {state.accounts && (
              <>
                <div className="kv"><span>Agente</span><span className="mono">{short(state.accounts.agent)}</span></div>
                <div className="kv"><span>Contrato USDC (SEP-41)</span><span className="mono">{short(state.accounts.assetContract)}</span></div>
                {state.accounts.policyContractId && (
                  <div className="kv">
                    <span>Contrato de política (Soroban)</span>
                    <a className="mono" href={`https://stellar.expert/explorer/testnet/contract/${state.accounts.policyContractId}`} target="_blank" rel="noreferrer">
                      {short(state.accounts.policyContractId)}
                    </a>
                  </div>
                )}
                <div className="kv">
                  <span>{state.accounts.assetMode === "circle" ? "Emissor (Circle testnet)" : "Emissor demo"}</span>
                  <span className="mono">{short(state.accounts.assetIssuer)}</span>
                </div>
                {state.accounts.assetMode === "circle" && (
                  <>
                    <p style={{ color: "var(--amber)", fontSize: 13 }}>
                      Modo Circle: o agente começa sem USDC. Financia esta conta no faucet manual
                      da Circle (faucet.circle.com, Stellar testnet) — sem saldo, as compras
                      falham no settle e ficam registadas como “Falhou no settle”.
                    </p>
                    <div className="mono">{state.accounts.agent}</div>
                  </>
                )}
              </>
            )}
          </section>

          <section className="card" style={{ gridColumn: "1 / -1" }}>
            <h2>Registo de pagamentos e bloqueios</h2>
            {state.ledger.length === 0 && (
              <p style={{ color: "var(--muted)" }}>Ainda sem movimentos. Corre um cenário acima.</p>
            )}
            {state.ledger.map((e) => (
              <div key={e.id} className="entry">
                <div className="head">
                  <strong>{e.serviceName} — {e.amount} USDC</strong>
                  <span className={`badge ${e.outcome}`}>{OUTCOME_LABEL[e.outcome] ?? e.outcome}</span>
                </div>
                <ul>
                  {e.reasons.map((r) => <li key={r}>{r}</li>)}
                  {e.deliverable && <li>Entregue: {e.deliverable}</li>}
                  {e.txHash && (
                    <li>
                      Transação:{" "}
                      <a href={`https://stellar.expert/explorer/testnet/tx/${e.txHash}`} target="_blank" rel="noreferrer" className="mono">
                        {e.txHash}
                      </a>
                    </li>
                  )}
                </ul>
              </div>
            ))}
          </section>
        </div>
      )}

      {!state?.ready && state && state.ledger.length > 0 && (
        <section className="card" style={{ marginTop: 16 }}>
          <h2>Histórico guardado (sobreviveu ao restart)</h2>
          {state.ledger.map((e) => (
            <div key={e.id} className="entry">
              <div className="head">
                <strong>{e.serviceName} — {e.amount} USDC</strong>
                <span className={`badge ${e.outcome}`}>{OUTCOME_LABEL[e.outcome] ?? e.outcome}</span>
              </div>
              <ul>{e.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
            </div>
          ))}
        </section>
      )}
    </main>
  );
}
