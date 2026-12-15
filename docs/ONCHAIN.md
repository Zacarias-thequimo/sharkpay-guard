# SharkPay Guard — política on-chain (Soroban, testnet)

Contrato `policy` em `contracts/policy/` (Rust, `soroban-sdk` 30.0.0,
protocolo 30 da testnet), cliente TypeScript em `lib/onchain-policy.ts` e
script de deploy/demonstração em `scripts/deploy-policy.mjs`.

## O que o contrato impõe on-chain

- **Identidades e ativo**: `owner`, `agent` e `asset_contract` (contrato
  SEP-41 a que a política se aplica) ficam registados na instância.
- **Allowlist de comerciantes**: só endereços em `allowed_merchants` podem
  ser autorizados; gerida pelo owner com `set_merchant(merchant, allowed)`.
- **Limite duro por transação** (`hard_limit`, unidades atómicas i128):
  `authorize_spend` acima dele falha sempre (`HardLimitExceeded`, #8).
- **Limite diário** (`daily_limit`): soma autorizada por dia UTC registada
  on-chain (`spent_on(day)`); exceder falha (`DailyLimitExceeded`, #9). O
  argumento `day` (dias desde a época Unix, UTC) tem de ser o dia corrente
  do ledger — caso contrário falha (`WrongDay`, #10) — para o agente não
  poder "reiniciar" o orçamento passando outro dia.
- **Expiração** (`expires_at`, timestamp Unix em segundos; 0 = sem expiração):
  depois dela, autorizações falham (`Expired`, #6).
- **Kill-switch**: `revoke()`/`unrevoke()` só pelo owner
  (`require_auth`); revogado, tudo falha (`Revoked`, #5).
- **Só o agente autoriza**: `authorize_spend` exige `require_auth` do
  `agent` registado. `update_policy`, `revoke`, `unrevoke` e `set_merchant`
  exigem `require_auth` do `owner`. `initialize` é único (segunda chamada
  falha, `AlreadyInitialized` #1) e exige a assinatura do owner.
- **Evento**: cada autorização bem-sucedida emite `SpendAuthorized`
  (tópico: merchant; dados: amount, day, spent_total) e devolve o novo
  total do dia.
- **`auto_limit`** fica registado e é reportado por
  `check(...).requires_approval` quando o valor o excede, mas **não bloqueia
  on-chain**: acima do auto é preciso aprovação humana off-chain; acima do
  hard é bloqueado aqui, sem exceção.
- **Views sem mutação nem auth**: `get_policy()`, `spent_on(day)`,
  `is_merchant_allowed(merchant)` e `check(merchant, amount, day)` →
  `{ allowed, requires_approval, reason }` com reason em
  `ok|init|revoked|expired|merchant|amount|hard|daily|day`.

Erros tipados (`#[contracterror]`): 1 AlreadyInitialized, 2 NotInitialized,
3 InvalidLimits, 4 InvalidAmount, 5 Revoked, 6 Expired, 7 MerchantNotAllowed,
8 HardLimitExceeded, 9 DailyLimitExceeded, 10 WrongDay.

## O limite honesto (o que isto NÃO é)

Isto **não é custódia nem vault**. O pagamento x402 continua a ser uma
transferência SEP-41 a partir da conta do agente, assinada pela app. O
contrato é uma **porta de autorização + registo auditável**: a app honesta
chama `authorize_spend` (via `lib/onchain-policy.ts`) antes de assinar e só
assina se a chamada tiver sucesso on-chain. Uma chave do agente comprometida
poderia transferir fundos diretamente sem passar pelo contrato — o contrato
não detém os fundos nem é signatário da conta do agente. O que ele garante:
no caminho normal da app, limites/allowlist/revoke/expiração são impostos e
registados por código on-chain que o owner controla, e qualquer pessoa pode
auditar `get_policy`/`spent_on`/eventos na testnet.

Continuam **off-chain** (firewall em `lib/policy.ts`): deteção de prompt
injection no texto do serviço, comparação preço do desafio vs catálogo,
destinatário esperado por serviço, aprovação humana acima do `auto_limit`,
e a decisão de assinar/recusar o payload x402.

Nota de deploy: `initialize` não é atómico com o deploy. Faça deploy +
initialize de seguida (o script faz isso); até inicializar, outra pessoa
poderia inicializar a instância com ela própria como owner.

## Toolchain (instalado nesta máquina, 2026-12-15)

Versões verificadas nas docs oficiais Stellar (Software Versions: protocolo
30 testnet → soroban-sdk 30.0.0, stellar-cli 30.0.1, JS SDK 17.4.0) e no RPC
testnet (`getVersionInfo` → protocolVersion 30). Contratos compilam para
`wasm32v1-none` (Rust ≥ 1.84) e **têm** de ser construídos com
`stellar contract build` (stellar-cli ≥ major do soroban-sdk); `cargo build`
direto para WASM falha com soroban-sdk ≥ 28.

```bash
# Rust minimal (rustup) em ~/.cargo + ~/.rustup
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable
export PATH="$HOME/.cargo/bin:$HOME/.local/bin:$PATH"
rustup target add wasm32v1-none

# Stellar CLI 30.0.1 (binário oficial da release GitHub) em ~/.local/bin
curl -sSfL https://github.com/stellar/stellar-cli/releases/download/v30.0.1/stellar-cli-30.0.1-x86_64-unknown-linux-gnu.tar.gz -o /tmp/cli.tar.gz
tar -xzf /tmp/cli.tar.gz -C /tmp && cp /tmp/stellar ~/.local/bin/stellar
```

Instalado: rustc/cargo 1.100.1, target `wasm32v1-none`, stellar 30.0.1.

## Build, testes e deploy

```bash
export PATH="$HOME/.cargo/bin:$HOME/.local/bin:$PATH"
cd contracts && cargo test            # testes unitários Rust
stellar contract build --manifest-path contracts/Cargo.toml
# -> contracts/target/wasm32v1-none/release/policy.wasm (ignorado pelo git)
node scripts/deploy-policy.mjs        # deploy + initialize + demo testnet
```

O script gera contas Friendbot novas (owner/agent/merchant/issuer do USDC
demo + SAC) ou usa `POLICY_OWNER_SECRET`/`POLICY_AGENT_SECRET`/
`POLICY_MERCHANT`/`POLICY_ASSET_CONTRACT` do env. **Segredos nunca são
gravados em ficheiros nem impressos** — só memória/env do processo. As
tentativas que devem falhar (hard limit, limite diário, após revoke) são
submetidas de propósito para ficarem como transações FAILED no ledger.

## Evidência testnet (deploy de demonstração)

Deploy de demonstração em 2026-12-15 (`node scripts/deploy-policy.mjs`,
política auto=1 / hard=5 / diário=10 USDC demo, expira +30 dias).
Explorador: `https://stellar.expert/explorer/testnet/tx/<hash>` e
`.../contract/CCI3GYONHVP4AWFYOV4S7YD77MSOFQQ5Q5ASK4A3DIFYOYCJTV6IK6EZ`.

- **Contract ID**: `CCI3GYONHVP4AWFYOV4S7YD77MSOFQQ5Q5ASK4A3DIFYOYCJTV6IK6EZ`
- WASM: 10528 bytes, sha256
  `60011319e7cf98dd34e0755ee11240f670acdfdfac93971aec0f65d7cbb19da0`
- owner `GADNQZ2BLBWPSKPKLOJMICVIRT5USRXONY6HUVJR775Z264TOBKRG3AB`,
  agent `GCPKO4WTBIUZ66GFH5XB3TSNZYJ74UP3BBHX3DDCAY2NKNGGVD5NGNKT`,
  merchant `GCSHZORRLCN2Y4YSEAJTMY6BKHZGBDVN3ATPGOPDJMO4SEXILAIMXKNY`,
  asset_contract (SAC USDC demo)
  `CA7AW72CDWM4SBT4EV7CZEUMD4CWXY2MDNNRVOTAJ62VGZNEBF4DAPWU`
  (issuer `GBC5EVSB6E6TAYMP6T45VT27NVACMLVWHWW65CJPNEEEIZID3R7MXNF3`)

| Passo | Tx hash | Resultado |
|---|---|---|
| deploy SAC USDC demo | `3c5d9546753b890269872ed6662ff4088dc1c7c2b385c1599184d165b8a57eed` | SUCCESS |
| upload policy WASM | `c78f16573223982d62244279a591c5d8be721567cad0aabcea262a7e6a454cd9` | SUCCESS |
| deploy policy | `04fc9d826676fb665b2dc6b52120d611cef4ae989ad2ce56e0de2c9b88cec171` | SUCCESS |
| initialize | `475188374ab532581604c082ebd7f21bda0f8ce184cf7f795fc14a16c319ca81` | SUCCESS |
| authorize_spend 4 USDC | `24869b5bd269bcd45a61801d09aed35a48aadb77994a672460cebacd4c02f9a9` | SUCCESS, total dia 40000000 |
| authorize_spend 6 USDC (> hard 5) | `e844ed63aa5b96a2c9639bbe4f315be6efa5b0683dca145a433fcf525f32ce25` | FAILED, erro contrato #8 HardLimitExceeded |
| authorize_spend 4 USDC | `bf951495a1da37749cbe339a4dcb3b96baf415e3825609c21042b58fd07385ba` | SUCCESS, total dia 80000000 |
| authorize_spend 4 USDC (8+4 > diário 10) | `3075f60b21d9e77d8f8ddc89c9d28845c0a0c18f723ec5e227117b457b7edea9` | FAILED, erro contrato #9 DailyLimitExceeded |
| revoke (owner) | `26318a46d4cc80c445601264bf0f17ca0bebdf74439125a4e9e2edc6bbd2b262` | SUCCESS |
| authorize_spend 1 USDC após revoke | `24ff484c58f1da20882c2c6f7cb203cb1a0981cf0d0586b0921850e396db1544` | FAILED, erro contrato #5 Revoked |
| unrevoke (owner) | `fa757313579128f5d33ff8931da2e68601539ad6c567571fec4dbc9f4c80a0c7` | SUCCESS |

Estado final verificado via `lib/onchain-policy.ts` (simulação RPC):
`spent_on(dia) = 80000000`, `check(merchant, 1 USDC) = {allowed: true,
requiresApproval: false, reason: "ok"}`,
`check(merchant, 6 USDC) = {allowed: false, reason: "hard"}`.
Testes Rust: 10/10 (`cargo test` em `contracts/`).

As chaves desta instância de demonstração foram descartadas (não guardadas):
serve como evidência pública auditável, mas ninguém a controla. A app deve
fazer o seu próprio deploy+initialize com as contas reais do setup
(owner/agent/merchants/asset do demo) usando `OnchainPolicyClient.deploy`
+ `initialize`, ou o script com os segredos por env.

## Integração na app (`lib/onchain-policy.ts`)

```ts
import { OnchainPolicyClient, currentDay } from "./onchain-policy";

// Setup (uma vez, depois de criar contas + SAC):
const { contractId } = await OnchainPolicyClient.deploy(ownerKeypair, wasmBytes);
const policy = new OnchainPolicyClient(contractId);
await policy.initialize(ownerKeypair, {
  owner: ownerPublic, agent: agentPublic, assetContract,
  autoLimit, hardLimit, dailyLimit, expiresAt, allowedMerchants,
});

// Antes de assinar cada pagamento x402 (obrigatório):
await policy.authorizeSpend(agentKeypair, payTo, amountAtomic, currentDay());
// só agora assinar/settlar; se authorizeSpend lançar OnchainPolicyError
// (codeName: Revoked|Expired|MerchantNotAllowed|HardLimitExceeded|
// DailyLimitExceeded|...), NÃO assinar.

// Owner: policy.updatePolicy / revoke / unrevoke / setMerchant (ownerKeypair)
// Views: policy.check(merchant, amount, day, agentPublic)
//        policy.getPolicy(agentPublic) / spentOn(day, agentPublic)
```

O signatário é também a fonte da transação (paga a fee), por isso
owner/agent precisam de conta financiada na testnet. As views são só
simulação RPC (sem fee); passe uma chave pública existente como fonte.
