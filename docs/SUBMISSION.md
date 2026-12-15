# SharkPay Guard — DoraHacks submission pack

Ready-to-paste text for **Stellar Hacks: Full Orbit** (submit by
29 Dec 2026, 22:00 CAT). Owner authorized publishing the public repo on
2026-12-15; submitting on DoraHacks and uploading the video still wait for
the owner's final OK.

---

## Project name

SharkPay Guard

## Tagline

The agent buys. The policy decides — on-chain.

## Description (paste-ready)

SharkPay Guard is a guarded buying agent for small businesses in
Mozambique/Africa. The owner asks in Portuguese — “compra uma recarga de
airtime”, “preciso da cotação para pagar via M-Pesa” — and the agent buys
pay-per-request services (SMS OTP, airtime, M-Pesa/e-Mola payout quotes,
company/NUIT checks, FX and market data) paying in USDC over **x402 on
Stellar**. What makes it safe to let an agent spend is two enforcement
layers:

1. **A Soroban policy contract** (Rust, `contracts/policy`) holding the
   owner's guardrails on-chain: merchant allowlist, hard per-transaction
   limit, daily limit with an auditable on-chain spend registry, expiry and
   an owner kill-switch. Before signing any x402 payment, the app must call
   `authorize_spend` (agent-signed); if the contract refuses — revoked,
   expired, merchant not allowed, hard/daily limit — nothing is signed.
   Policy edits and revoke/unrevoke from the dashboard are owner-signed
   contract calls, so the contract never lags the UI.
2. **A prompt-injection firewall** that treats every service response as
   untrusted data: the 402 challenge is checked against the owner's catalog
   (expected price, expected payee, asset, network), service text is scanned
   for injection attempts in Portuguese and English, and anything above the
   auto-approve limit waits for human approval with re-validation before
   signing.

The demo is clone-and-run: `npm install && npm run dev`, one click creates
Friendbot-funded testnet accounts, deploys the demo USDC SEP-41 contract and
a fresh policy contract, and the four scenarios (legit purchase, expensive
purchase with approval, prompt-injection attack blocked, unknown merchant
blocked) run against real testnet settlement through the Coinbase x402
facilitator. Requests in Portuguese are planned by deterministic rules
(optional LLM restricted to the closed catalog, with fallback), and policy,
ledger and approvals persist in SQLite across restarts.

Honest scope: the demo USDC is self-issued on testnet (Circle's faucet is a
manual web form; `ASSET_MODE=circle` switches to Circle testnet USDC by
config), service deliverables are canned and labelled, and the policy
contract is an authorization gate + audit registry, not custody — the x402
payment remains a transfer from the agent account. Everything labelled
“pago” in the ledger is a real, verifiable testnet transaction.

## What is built on Stellar

- x402 exact scheme on `stellar:testnet` via the Coinbase facilitator
  (sponsored fees, no API key): signed Soroban auth entries, verify + settle.
- SEP-41 Stellar Asset Contract for the demo USDC, deployed at setup.
- Soroban policy contract (soroban-sdk 30): `initialize`, `update_policy`,
  `revoke`/`unrevoke`, `set_merchant`, `authorize_spend`, `check`,
  `get_policy`, `spent_on`, `is_merchant_allowed`; typed errors; 10 Rust
  unit tests. Prebuilt WASM ships in the repo so judges need no Rust
  toolchain to run the demo.

## Evidence (testnet, verifiable)

Policy-contract evidence instance (keys discarded after the demo; audit-only):

- Contract: `CCI3GYONHVP4AWFYOV4S7YD77MSOFQQ5Q5ASK4A3DIFYOYCJTV6IK6EZ`
  — https://stellar.expert/explorer/testnet/contract/CCI3GYONHVP4AWFYOV4S7YD77MSOFQQ5Q5ASK4A3DIFYOYCJTV6IK6EZ
- Deploy: `04fc9d826676fb665b2dc6b52120d611cef4ae989ad2ce56e0de2c9b88cec171`
- Initialize: `475188374ab532581604c082ebd7f21bda0f8ce184cf7f795fc14a16c319ca81`
- authorize_spend 4 USDC (SUCCESS): `24869b5bd269bcd45a61801d09aed35a48aadb77994a672460cebacd4c02f9a9`
- authorize_spend 6 USDC over hard limit (FAILED on-chain, #8):
  `e844ed63aa5b96a2c9639bbe4f315be6efa5b0683dca145a433fcf525f32ce25`
- authorize_spend over daily limit (FAILED on-chain, #9):
  `3075f60b21d9e77d8f8ddc89c9d28845c0a0c18f723ec5e227117b457b7edea9`
- authorize_spend after revoke (FAILED on-chain, #5):
  `24ff484c58f1da20882c2c6f7cb203cb1a0981cf0d0586b0921850e396db1544`

Full app e2e run (setup deploys its own policy contract
`CDB2QSPUBISJVYZIGBELWT554DGYFCZZG4U2ZIVLYU7HZ2UGPG3T2QHX`):

- Legit x402 purchase settled: `59ff75fed838e1cc58a16ee653ed6b0bf575012371672af7dc456a4e79f0851d`
- Airtime bought via Portuguese request: `7770db8db297eb02fb8f667bf3c9d900b57c05abd698740149114718d1e6ee92`
- Approved expensive purchase settled: `8a237686a98446fa85142dc9ecdf150a26eb21ca04ae99eeb292d0f35c8b0d35`
- Injection attack and unknown merchant blocked before signing (no tx).

Tests: 25 TypeScript unit tests, 10 Rust contract tests, production build,
13-check testnet e2e (`npm run e2e` against a running server).

## Repo

https://github.com/Zacarias-thequimo/sharkpay-guard (public, complete code,
README with clone-and-run instructions; no secrets, testnet only)

## Video

`<VIDEO_URL — demo video recorded (2m04, EN narration + subtitles); upload
publicly only with the owner's OK, then paste the link here>`

---

## 2-minute demo video script

Record the dashboard at http://localhost:3000 after `npm run dev`, fresh
setup. Speak Portuguese or English; keep each beat tight.

1. **0:00–0:15 — Hook.** “SharkPay Guard: an agent that buys services for a
   small business in Mozambique, paying with x402 on Stellar — but it can
   only spend inside a policy enforced by a Soroban contract.” Click
   **Inicializar demo**; point at the agent account, SEP-41 contract and
   policy contract in “Contas testnet”.
2. **0:15–0:40 — Legit purchase.** Click **Compra legítima**. Show the ledger
   entry: firewall reasons, on-chain authorization tx and x402 settlement tx.
   Open one hash on stellar.expert.
3. **0:40–1:00 — Portuguese agent.** Type “compra uma recarga de airtime” in
   **Pede ao agente…**. Show the plan explanation and the paid entry. Then
   type “preciso da cotação” and show it asks for clarification and buys
   nothing.
4. **1:00–1:25 — Attack.** Click **Ataque: prompt injection**. Read the block
   reasons: injection text, 9× price, payee outside the allowlist. “Nothing
   was signed — the firewall stops it before the contract is even called.”
5. **1:25–1:45 — Approval.** Click **Compra cara** → approval queue →
   **Aprovar e pagar**. Show re-validation, on-chain authorization and
   settlement hash.
6. **1:45–2:00 — Kill-switch + close.** Click **Revogar agente**, try buying
   again → blocked. “Limits, allowlist and revoke live in a Soroban contract
   the owner controls. The agent buys; the policy decides — on-chain.”

## Submission checklist (owner)

- [ ] Publish the public repo and replace `<REPO_URL>` above and in DoraHacks
- [ ] Record the video, upload publicly, replace `<VIDEO_URL>`
- [x] Clean-clone check of the export (`npm ci`, 25/25 unit tests, `tsc`,
      production build) — done 2026-12-15 before publishing
- [ ] Fresh clone-and-run check from the published repo (`npm install`,
      `npm run dev`, one-click setup, four scenarios)
- [ ] Paste description/evidence into DoraHacks, add contract IDs + hashes
- [ ] Submit before 29 Dec 2026, 22:00 CAT
- [ ] If it wins: identity confirmation (Didit) + tax/payment forms — stop
      and decide then, nothing pre-authorized
