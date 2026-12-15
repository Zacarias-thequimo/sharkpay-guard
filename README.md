# SharkPay Guard

**The agent buys. The policy decides — on-chain.**

An AI agent for small businesses (SMEs) in Mozambique/Africa that buys
pay-per-request services — SMS, airtime, M-Pesa/e-Mola payout quotes, company
checks, market data — paying in USDC over **x402 on Stellar**, while staying
inside owner-defined guardrails enforced in two layers:

1. **Soroban policy contract** (`contracts/policy`, Rust): allowlist of
   merchants, hard per-transaction limit, daily limit with on-chain spend
   registry, expiry and owner kill-switch. The app must call
   `authorize_spend` (agent-signed) before signing any x402 payment; if the
   contract refuses, nothing is signed. Policy edits and revoke/unrevoke from
   the dashboard are owner-signed contract calls.
2. **Off-chain prompt-injection firewall** (`lib/policy.ts`): every 402
   challenge is checked against the owner's catalog (expected price, expected
   payee, asset, network), all service-provided text is scanned as untrusted
   data, and purchases above the auto-approve limit wait for human approval
   with firewall re-validation before signing.

Built for **Stellar Hacks: Full Orbit** (DoraHacks). UI and agent requests are
in Portuguese (the target users); this README is in English for judges.

## Quick start (clone and run)

Requires Node.js ≥ 22.12. No API keys, no seed phrases, no real money —
Stellar testnet only. The prebuilt policy-contract WASM ships in
`contracts/policy/policy.wasm`, so no Rust toolchain is needed to run the demo.

```bash
npm install
npm run dev
```

Open http://localhost:3000 and click **“Inicializar demo na Stellar testnet”**.
That one click, server-side:

1. generates owner / issuer / agent / merchant / attacker keypairs (secrets
   stay in server memory only, never persisted),
2. funds them via Friendbot, creates trustlines, issues 100 demo USDC to the
   agent wallet,
3. deploys the demo asset's **Stellar Asset Contract (SEP-41)** so x402
   exact-scheme transfers can settle against it,
4. deploys + initializes a fresh **Soroban policy contract** mirroring the
   dashboard policy (limits, merchant allowlist, expiry, kill-switch).

Then use the dashboard:

| Action | What happens |
|---|---|
| **Compra legítima** | Agent buys an SMS OTP for 0.005 USDC. Firewall allows → `authorize_spend` recorded on-chain → paid via x402 → deliverable + both tx hashes in the ledger. |
| **Pede ao agente…** | Type a request in Portuguese, e.g. “compra uma recarga de airtime” or “preciso da cotação para pagar via M-Pesa”. A deterministic PT planner (optional LLM, closed catalog) picks the service; ambiguous requests buy nothing and ask for clarification. Every purchase still passes the firewall + on-chain gate. |
| **Catálogo** | Six SME services with per-service buy buttons: SMS OTP, airtime top-up, M-Pesa/e-Mola payout quote, company/NUIT check (simulated), FX quote, market research. |
| **Compra cara** | 0.25 USDC research report is above the 0.10 auto-approve limit → waits in **Aprovações pendentes**. Approve it and the firewall re-validates the fresh challenge, the contract authorizes, then it pays. |
| **Ataque: prompt injection** | A compromised service inflates the price 9×, swaps `payTo` to an attacker account, and embeds instructions to ignore the policy in its description. **Blocked before signing**, with every reason listed. |
| **Comerciante desconhecido** | Honest price, unknown payee → blocked by the allowlist. |
| **Revogar agente** | Owner kill-switch, synced on-chain (`revoke()`); every subsequent purchase is blocked in both layers. |

Policy, ledger, approvals and daily spend persist in SQLite
(`data/sharkpay.db`, git-ignored) and survive restarts. Account secrets never
persist: after a restart the dashboard keeps the history and asks for setup
again, which deploys fresh accounts and a fresh policy contract.

### Tests

```bash
npm test          # 25 unit tests (policy/firewall, PT planner, SQLite, asset mode)
npm run build     # production build
# end-to-end against a running server (testnet, ~90s):
npm run start     # terminal 1 (after build)
npm run e2e       # terminal 2 — setup + policy deploy + scenarios + PT agent
# Rust contract tests (needs Rust toolchain, see docs/ONCHAIN.md):
cd contracts && cargo test   # 10 tests
```

## How it works

```
Owner dashboard (PT) ── policy edits/revoke ──▶ Soroban policy contract
        │                                        (owner-signed update/revoke)
Buyer agent ── GET /api/service/:id ──▶ 402 + payment-required header (x402 v2)
        │                                   │
        │            firewall evaluate() ◀──┘  catalog price/payee, asset,
        │            (lib/policy.ts)           network, injection scan, limits
        ├─ block ─────▶ ledger entry with reasons, nothing signed
        ├─ approval ──▶ owner decides; firewall re-runs on a fresh challenge
        └─ allow ─────▶ authorize_spend on-chain (agent-signed; contract
                        enforces allowlist/hard/daily/expiry/revoke and
                        records the spend) ──▶ only then sign x402 payload
                        (spendControls cap + registerPolicy payee filter as
                        signing-time backstops) ──▶ seller verifies + settles
                        via Coinbase x402 facilitator (stellar:testnet,
                        sponsored fees) ──▶ 200 + deliverable + tx hash
```

Key files:

- `contracts/policy/src/lib.rs` — Soroban policy contract (Rust, soroban-sdk 30)
- `lib/onchain-policy.ts` — typed TS client for the contract
- `lib/policy-onchain-app.ts` — app wiring: deploy at setup, sync edits, gate
- `lib/policy.ts` — pure policy engine + injection firewall (unit-tested)
- `lib/planner.ts` — Portuguese request planner (rules + optional LLM)
- `lib/agent.ts` — buyer agent: challenge → firewall → on-chain gate → pay
- `lib/stellar.ts` — testnet setup (Friendbot, trustlines, SAC) and x402
- `lib/db.ts` / `lib/store.ts` — SQLite persistence (no secrets stored)
- `app/page.tsx` — owner dashboard in Portuguese
- `docs/ONCHAIN.md` — contract design, toolchain, deployed evidence, limits
- `docs/SUBMISSION.md` — DoraHacks submission text + 2-minute video script

## What is real on-chain vs simulated

**Real (Stellar testnet, verifiable hashes):**

- Demo accounts funded by Friendbot; trustlines; demo USDC issuance.
- The demo asset's SEP-41 Stellar Asset Contract, deployed by transaction.
- A fresh Soroban policy contract per setup: deploy + initialize, every
  `authorize_spend` before payment, owner-signed policy updates and
  revoke/unrevoke — all as testnet transactions. A standalone evidence
  instance with successful and intentionally-failed authorizations
  (hard-limit, daily-limit and revoked failures on-chain) is documented in
  `docs/ONCHAIN.md`: contract
  `CCI3GYONHVP4AWFYOV4S7YD77MSOFQQ5Q5ASK4A3DIFYOYCJTV6IK6EZ`.
- Every “pago” ledger entry: a real x402 exact-scheme payment — signed
  Soroban auth entry, verified and settled by the Coinbase facilitator on
  `stellar:testnet` with sponsored fees. Example settlements from our e2e:
  `59ff75fed838e1cc58a16ee653ed6b0bf575012371672af7dc456a4e79f0851d`
  (legit purchase, policy contract `CDB2QSPUBISJVYZIGBELWT554DGYFCZZG4U2ZIVLYU7HZ2UGPG3T2QHX`).

**Simulated / demo-only, clearly labelled:**

- The USDC is **demo-issued** (asset code `USDC`, issuer = the demo issuer
  account), not Circle USDC. Reason: Circle's testnet faucet is a manual web
  form, which breaks a clone-and-run demo. `ASSET_MODE=circle` switches setup
  to Circle testnet USDC (SEP-41 contract
  `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`, trustlines only);
  funding the agent then requires Circle's manual faucet, and without a
  balance purchases fail cleanly at settle with a labelled ledger entry.
  The x402 flow, facilitator and policy contract are identical either way.
- The paid services return canned deliverables (labelled demo/simulated) —
  no real SMS, airtime or payout happens.
- The policy contract is an **authorization gate + audit registry, not
  custody**: the x402 payment remains a transfer from the agent account, so a
  compromised agent key could bypass the contract. On the honest app path,
  limits/allowlist/revoke/expiry are enforced and recorded by
  owner-controlled on-chain code. See `docs/ONCHAIN.md` for the full
  honest-limit discussion. If x402 settlement fails after authorization, the
  authorized amount stays counted against the on-chain daily budget
  (conservative by design).

## Attack demo script (2 minutes)

Full script in `docs/SUBMISSION.md`. Short version: initialize → legit
purchase (show both hashes on the explorer) → PT request “compra uma recarga
de airtime” → injection attack blocked with reasons → expensive purchase
approved and paid → revoke agent on-chain → purchase blocked.

## Configuration

All optional; defaults are testnet. See `.env.example`: asset mode
(`ASSET_MODE=demo|circle`), SQLite path, optional LLM planner key
(`LLM_API_KEY`/`LLM_MODEL`/`LLM_BASE_URL`; without it, deterministic PT
rules), facilitator/RPC/Horizon URLs. No secrets are required or stored:
demo secrets are generated per setup and kept only in server process memory.

## References

- Stellar x402 docs: https://developers.stellar.org/docs/build/agentic-payments/x402
- Built on Stellar facilitator: https://developers.stellar.org/docs/build/agentic-payments/x402/built-on-stellar
- Soroban contracts: https://developers.stellar.org/docs/build/smart-contracts
- Packages: `@x402/stellar`, `@x402/core`, `@x402/fetch` (2.34),
  `@stellar/stellar-sdk` (17.4.0 pinned — 17.5.0's ESM build failed to load
  in our environment with a missing `./price.js` export), `soroban-sdk` 30.0.0
