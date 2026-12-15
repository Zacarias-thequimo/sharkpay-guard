// Stellar testnet plumbing: one-click demo setup (Friendbot-funded accounts,
// demo USDC asset + its SEP-41 Stellar Asset Contract) and real x402 payment
// via the Coinbase facilitator (stellar:testnet, sponsored fees, no API key).
//
// Why a demo-issued USDC instead of Circle testnet USDC? Circle's faucet is a
// manual web form, which breaks the judges' clone-and-run demo. A self-issued
// testnet asset with its SAC deployed is fully scriptable, settles through the
// same x402 facilitator, and every hash is verifiable on testnet explorers.
// The asset contract is a policy parameter, so pointing at Circle USDC is a
// config change, not a code change: ASSET_MODE=circle makes setup create
// trustlines to Circle's testnet USDC instead of issuing a demo asset.
// Funding the agent then requires Circle's manual faucet
// (https://faucet.circle.com, Stellar testnet) — without a balance,
// purchases fail cleanly at settle time and are recorded in the ledger.

import * as StellarSdk from "@stellar/stellar-sdk";
import { x402Client, x402HTTPClient } from "@x402/fetch";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import type { DemoAccounts } from "./store";
import {
  CIRCLE_USDC_CONTRACT,
  CIRCLE_USDC_ISSUER,
  getAssetMode,
  type AssetMode,
} from "./asset-mode";
import { toAtomic } from "./policy";

export const HORIZON_URL = process.env.STELLAR_HORIZON_URL ?? "https://horizon-testnet.stellar.org";
export const RPC_URL = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
export const FACILITATOR_URL = process.env.X402_FACILITATOR_URL ?? "https://www.x402.org/facilitator";
export const NETWORK = "stellar:testnet" as const;

export {
  CIRCLE_USDC_CONTRACT,
  CIRCLE_USDC_ISSUER,
  getAssetMode,
  parseAssetMode,
  type AssetMode,
} from "./asset-mode";

const horizon = new StellarSdk.Horizon.Server(HORIZON_URL);
const rpc = new StellarSdk.rpc.Server(RPC_URL);
const PASSPHRASE = StellarSdk.Networks.TESTNET;

async function retry<T>(fn: () => Promise<T>, tries = 5): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      // Horizon rejections carry a response — those are real, don't retry.
      if ((err as { response?: unknown })?.response) throw err;
      await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
    }
  }
  throw last;
}

async function friendbot(publicKey: string) {
  await retry(async () => {
    const res = await fetch(`https://friendbot.stellar.org?addr=${publicKey}`, {
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok && res.status !== 400) throw new Error(`Friendbot ${res.status}`);
  });
}

async function submitClassic(
  kp: StellarSdk.Keypair,
  ops: StellarSdk.xdr.Operation[],
): Promise<string> {
  const account = await retry(() => horizon.loadAccount(kp.publicKey()));
  let builder = new StellarSdk.TransactionBuilder(account, {
    fee: "1000",
    networkPassphrase: PASSPHRASE,
  });
  for (const op of ops) builder = builder.addOperation(op);
  const tx = builder.setTimeout(60).build();
  tx.sign(kp);
  const res = await retry(() => horizon.submitTransaction(tx));
  return res.hash;
}

function keypairRecord(kp: StellarSdk.Keypair) {
  return { publicKey: kp.publicKey(), secret: kp.secret() };
}

export async function setupDemoAccounts(
  mode: AssetMode = getAssetMode(),
): Promise<DemoAccounts> {
  const owner = StellarSdk.Keypair.random();
  const issuer = StellarSdk.Keypair.random();
  const agent = StellarSdk.Keypair.random();
  const merchantSms = StellarSdk.Keypair.random();
  const merchantData = StellarSdk.Keypair.random();
  const attacker = StellarSdk.Keypair.random();
  const hashes: string[] = [];

  const funded =
    mode === "circle" ? [owner, agent, merchantSms, merchantData, attacker] : [owner, issuer, agent, merchantSms, merchantData, attacker];
  await Promise.all(funded.map((kp) => friendbot(kp.publicKey())));

  if (mode === "circle") {
    // No issuance, no SAC deploy: trustlines to Circle's testnet USDC only.
    // The agent starts with ZERO USDC — the owner must fund it manually via
    // Circle's faucet; until then purchases fail at settle (ledger "falhou").
    const circleAsset = new StellarSdk.Asset("USDC", CIRCLE_USDC_ISSUER);
    const derived = circleAsset.contractId(PASSPHRASE);
    if (derived !== CIRCLE_USDC_CONTRACT) {
      throw new Error(`Contrato SAC derivado (${derived}) difere do esperado da Circle`);
    }
    for (const kp of [agent, merchantSms, merchantData, attacker]) {
      hashes.push(
        await submitClassic(kp, [StellarSdk.Operation.changeTrust({ asset: circleAsset })]),
      );
    }
    return {
      // No issuer secret is held in circle mode — Circle issues the asset.
      owner: keypairRecord(owner),
      issuer: { publicKey: CIRCLE_USDC_ISSUER, secret: "" },
      agent: keypairRecord(agent),
      merchantSms: keypairRecord(merchantSms),
      merchantData: keypairRecord(merchantData),
      attacker: keypairRecord(attacker),
      assetCode: "USDC",
      assetIssuer: CIRCLE_USDC_ISSUER,
      assetContract: CIRCLE_USDC_CONTRACT,
      assetMode: mode,
      setupTxHashes: hashes,
      policyContractId: null,
      policyTxHashes: [],
    };
  }

  const asset = new StellarSdk.Asset("USDC", issuer.publicKey());
  for (const kp of [agent, merchantSms, merchantData, attacker]) {
    hashes.push(
      await submitClassic(kp, [StellarSdk.Operation.changeTrust({ asset })]),
    );
  }
  // Fund the agent wallet with 100 demo USDC.
  hashes.push(
    await submitClassic(issuer, [
      StellarSdk.Operation.payment({ destination: agent.publicKey(), asset, amount: "100" }),
    ]),
  );

  // Deploy the Stellar Asset Contract (SEP-41) for the demo asset so x402
  // exact-scheme transfers can settle against it.
  const assetContract = asset.contractId(PASSPHRASE);
  const issuerAccount = await retry(() => horizon.loadAccount(issuer.publicKey()));
  const hostFn = StellarSdk.xdr.HostFunction.hostFunctionTypeCreateContract(
    new StellarSdk.xdr.CreateContractArgs({
      contractIdPreimage: StellarSdk.xdr.ContractIdPreimage.contractIdPreimageFromAsset(
        asset.toXDRObject(),
      ),
      executable: StellarSdk.xdr.ContractExecutable.contractExecutableStellarAsset(),
    }),
  );
  let deployTx = new StellarSdk.TransactionBuilder(issuerAccount, {
    fee: "100000",
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(StellarSdk.Operation.invokeHostFunction({ func: hostFn, auth: [] }))
    .setTimeout(60)
    .build();
  const sim = await retry(() => rpc.simulateTransaction(deployTx));
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(`SAC deploy simulation failed: ${sim.error}`);
  }
  deployTx = StellarSdk.rpc.assembleTransaction(deployTx, sim).build();
  deployTx.sign(issuer);
  const sent = await retry(() => rpc.sendTransaction(deployTx));
  hashes.push(sent.hash);
  for (let i = 0; i < 30; i++) {
    const got = await retry(() => rpc.getTransaction(sent.hash));
    if (got.status === "SUCCESS") break;
    if (got.status === "FAILED") throw new Error("SAC deploy transaction failed");
    await new Promise((r) => setTimeout(r, 2000));
  }

  return {
    owner: keypairRecord(owner),
    issuer: keypairRecord(issuer),
    agent: keypairRecord(agent),
    merchantSms: keypairRecord(merchantSms),
    merchantData: keypairRecord(merchantData),
    attacker: keypairRecord(attacker),
    assetCode: "USDC",
    assetIssuer: issuer.publicKey(),
    assetContract,
    assetMode: mode,
    setupTxHashes: hashes,
    policyContractId: null,
    policyTxHashes: [],
  };
}

export interface X402Requirements {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: { areFeesSponsored: boolean; description?: string };
}

/**
 * Build a signed x402 payment payload for the given requirements.
 * Defence in depth at signing time:
 *  - spendControls caps the per-payment atomic amount for the allowed asset;
 *  - a registerPolicy filter refuses any requirement whose payTo is not in
 *    the owner's allowlist, before anything is signed.
 */
export async function createPaymentPayload(
  agentSecret: string,
  requirements: X402Requirements,
  opts: { allowedMerchants: string[]; maxAtomicPerPayment: bigint },
) {
  const signer = createEd25519Signer(agentSecret, NETWORK);
  const client = new x402Client().register(
    "stellar:*",
    new ExactStellarScheme(signer, { url: RPC_URL }),
  );
  client.setSpendControls({
    allowedAssets: [
      {
        network: NETWORK,
        asset: requirements.asset,
        maxAmountPerPayment: opts.maxAtomicPerPayment.toString(),
      },
    ],
  });
  client.registerPolicy((_version, reqs) =>
    reqs.filter((r) => opts.allowedMerchants.includes((r as X402Requirements).payTo)),
  );
  const paymentRequired = { x402Version: 2, error: "Payment required", accepts: [requirements] };
  const payload = await client.createPaymentPayload(paymentRequired as never);
  const httpClient = new x402HTTPClient(client);
  return httpClient.encodePaymentSignatureHeader(payload);
}

/** Verify + settle a payment payload through the facilitator. */
export async function settleViaFacilitator(
  paymentSignatureHeader: string,
  requirements: X402Requirements,
): Promise<{ success: boolean; transaction?: string; error?: string }> {
  const payload = JSON.parse(
    Buffer.from(paymentSignatureHeader, "base64").toString("utf8"),
  ) as unknown;
  const body = JSON.stringify({
    x402Version: 2,
    paymentPayload: payload,
    paymentRequirements: requirements,
  });
  for (const endpoint of ["verify", "settle"]) {
    const res = await fetch(`${FACILITATOR_URL}/${endpoint}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(60000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (endpoint === "verify" && data.isValid !== true) {
      return { success: false, error: `Facilitator verify recusou: ${JSON.stringify(data)}` };
    }
    if (endpoint === "settle") {
      if (data.success === true) {
        return { success: true, transaction: data.transaction as string };
      }
      return { success: false, error: `Facilitator settle recusou: ${JSON.stringify(data)}` };
    }
  }
  return { success: false, error: "Facilitator não respondeu" };
}

export function explorerTxUrl(hash: string): string {
  return `https://stellar.expert/explorer/testnet/tx/${hash}`;
}

export { toAtomic };
