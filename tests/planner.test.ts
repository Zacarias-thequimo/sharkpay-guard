import { test } from "node:test";
import assert from "node:assert/strict";
import { planDeterministic, planRequest } from "../lib/planner";
import { CATALOG } from "../lib/catalog";

function expectBuy(prompt: string, serviceId: string) {
  const plan = planDeterministic(prompt);
  assert.equal(plan.kind, "buy", `“${prompt}” devia comprar, veio ${JSON.stringify(plan)}`);
  if (plan.kind === "buy") {
    assert.equal(plan.serviceId, serviceId);
    assert.equal(plan.source, "regras");
    assert.match(plan.explanation, /firewall/);
  }
}

test("pedidos PT dos serviços PME escolhem o serviço certo", () => {
  expectBuy("compra uma recarga de airtime", "recarga-airtime");
  expectBuy("preciso da cotação para pagar via M-Pesa", "cotacao-payout");
  expectBuy("verifica o NUIT desta empresa", "verificacao-empresa");
  expectBuy("envia SMS OTP ao cliente", "sms-otp");
  expectBuy("qual é a taxa de câmbio do dólar hoje?", "dados-cambio");
  expectBuy("faz uma pesquisa de mercado dos concorrentes", "pesquisa-mercado");
  expectBuy("quero pagar o fornecedor por e-Mola, qual é a taxa?", "cotacao-payout");
  expectBuy("sem acentos: cotacao para pagar via mpesa", "cotacao-payout");
});

test("pedido ambíguo não compra nada e pede clarificação com opções", () => {
  const plan = planDeterministic("preciso da cotação");
  assert.equal(plan.kind, "clarify");
  if (plan.kind === "clarify")
    assert.deepEqual(
      plan.options.map((o) => o.serviceId),
      ["dados-cambio", "cotacao-payout"],
    );
});

test("pedido com dois serviços comparáveis é ambíguo", () => {
  const plan = planDeterministic("compra uma recarga de airtime e envia SMS OTP ao cliente");
  assert.equal(plan.kind, "clarify");
  if (plan.kind === "clarify") {
    const ids = plan.options.map((o) => o.serviceId);
    assert.ok(ids.includes("recarga-airtime") && ids.includes("sms-otp"));
  }
});

test("pedido desconhecido não compra nada e lista o catálogo", () => {
  const plan = planDeterministic("reserva um voo para a Beira amanhã");
  assert.equal(plan.kind, "clarify");
  if (plan.kind === "clarify") assert.equal(plan.options.length, CATALOG.length);
});

test("todos os serviços novos custam menos que o auto-approve (0.10)", () => {
  for (const id of ["recarga-airtime", "cotacao-payout", "verificacao-empresa"]) {
    const svc = CATALOG.find((s) => s.id === id);
    assert.ok(svc, id);
    assert.ok(Number(svc.price) < 0.1, `${id} = ${svc.price}`);
    assert.match(svc.deliverable, /demo\/simulado/);
  }
});

test("sem LLM_API_KEY usa só regras determinísticas", async () => {
  const plan = await planRequest("compra uma recarga de airtime", {});
  assert.equal(plan.kind, "buy");
  if (plan.kind === "buy") assert.equal(plan.source, "regras");
});

function fakeLlm(content: string, ok = true): typeof fetch {
  return (async () =>
    ({
      ok,
      status: ok ? 200 : 500,
      json: async () => ({ choices: [{ message: { content } }] }),
    }) as Response) as typeof fetch;
}

test("LLM pode escolher serviceId da lista fechada", async () => {
  const plan = await planRequest(
    "trata daquilo do telemóvel da loja",
    { apiKey: "test", model: "m", baseUrl: "https://example.invalid/v1" },
    fakeLlm('{"serviceId":"recarga-airtime"}'),
  );
  assert.equal(plan.kind, "buy");
  if (plan.kind === "buy") {
    assert.equal(plan.serviceId, "recarga-airtime");
    assert.equal(plan.source, "llm");
  }
});

test("LLM com serviceId fora do catálogo cai para as regras", async () => {
  const plan = await planRequest(
    "compra uma recarga de airtime",
    { apiKey: "test" },
    fakeLlm('{"serviceId":"servico-inventado"}'),
  );
  assert.equal(plan.kind, "buy");
  if (plan.kind === "buy") {
    assert.equal(plan.serviceId, "recarga-airtime");
    assert.equal(plan.source, "regras");
  }
});

test("LLM a falhar (HTTP/JSON/rede) cai para as regras", async () => {
  const httpFail = await planRequest("envia SMS OTP ao cliente", { apiKey: "t" }, fakeLlm("", false));
  assert.equal(httpFail.kind, "buy");
  const badJson = await planRequest("envia SMS OTP ao cliente", { apiKey: "t" }, fakeLlm("não é json"));
  assert.equal(badJson.kind, "buy");
  const networkFail = await planRequest(
    "envia SMS OTP ao cliente",
    { apiKey: "t" },
    (async () => {
      throw new Error("rede em baixo");
    }) as typeof fetch,
  );
  assert.equal(networkFail.kind, "buy");
  if (networkFail.kind === "buy") assert.equal(networkFail.source, "regras");
});

test("LLM null pede clarificação sem comprar", async () => {
  const plan = await planRequest("faz aquilo", { apiKey: "t" }, fakeLlm('{"serviceId":null}'));
  assert.equal(plan.kind, "clarify");
});
