// SharkPay Guard — typed TypeScript client for the Soroban `policy` contract
// (contracts/policy). Testnet by default; no secrets are stored here: every
// mutating call receives the signer's Keypair from the caller, and the signer
// is also the transaction source (so `require_auth` for owner/agent is
// satisfied by the transaction signature itself).
//
// Integration contract with the app: before signing an x402 payment, call
// `authorizeSpend(agentKeypair, merchant, amountAtomic, day)` and only sign
// if it resolves. If it throws OnchainPolicyError, the spend was NOT recorded
// and the payment must not be signed. The contract is an authorization gate
// + audit registry, not a vault: the payment itself remains a transfer from
// the agent account (see docs/ONCHAIN.md).

import { createHash, randomBytes } from "node:crypto";
import * as StellarSdk from "@stellar/stellar-sdk";

export const DEFAULT_RPC_URL =
  process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
export const TESTNET_PASSPHRASE = StellarSdk.Networks.TESTNET;

/** Contract error codes (contracts/policy/src/lib.rs `Error` enum). */
export const POLICY_ERROR_NAMES: Record<number, string> = {
  1: "AlreadyInitialized",
  2: "NotInitialized",
  3: "InvalidLimits",
  4: "InvalidAmount",
  5: "Revoked",
  6: "Expired",
  7: "MerchantNotAllowed",
  8: "HardLimitExceeded",
  9: "DailyLimitExceeded",
  10: "WrongDay",
};

export class OnchainPolicyError extends Error {
  readonly code?: number;
  readonly codeName?: string;
  constructor(message: string, code?: number) {
    super(message);
    this.name = "OnchainPolicyError";
    this.code = code;
    this.codeName = code !== undefined ? POLICY_ERROR_NAMES[code] : undefined;
  }
}

export interface PolicyInitParams {
  owner: string;
  agent: string;
  /** SEP-41 asset contract (C...) this policy applies to. */
  assetContract: string;
  /** Atomic units (7 decimals for Stellar assets). */
  autoLimit: bigint;
  hardLimit: bigint;
  dailyLimit: bigint;
  /** Unix seconds; 0 = no expiry. */
  expiresAt: number;
  allowedMerchants: string[];
}

export interface PolicyUpdateParams {
  agent: string;
  assetContract: string;
  autoLimit: bigint;
  hardLimit: bigint;
  dailyLimit: bigint;
  expiresAt: number;
}

export interface OnchainPolicy {
  owner: string;
  agent: string;
  assetContract: string;
  autoLimit: bigint;
  hardLimit: bigint;
  dailyLimit: bigint;
  expiresAt: number;
  revoked: boolean;
  allowedMerchants: string[];
}

export interface PolicyCheck {
  allowed: boolean;
  /** True when amount > autoLimit: human approval needed before signing. */
  requiresApproval: boolean;
  /** "ok" | "init" | "revoked" | "expired" | "merchant" | "amount" | "hard" | "daily" | "day" */
  reason: string;
}

export interface TxResult<T> {
  hash: string;
  value: T;
}

export interface DeployResult {
  contractId: string;
  wasmHash: string;
  uploadTxHash: string;
  deployTxHash: string;
}

export interface OnchainPolicyOptions {
  rpcUrl?: string;
  networkPassphrase?: string;
}

/** UTC day number (days since Unix epoch) the contract expects. */
export function currentDay(now: Date = new Date()): bigint {
  return BigInt(Math.floor(now.getTime() / 86_400_000));
}

const addr = (a: string) => StellarSdk.Address.fromString(a).toScVal();
const i128 = (v: bigint) => StellarSdk.nativeToScVal(v, { type: "i128" });
const u64 = (v: bigint | number) => StellarSdk.nativeToScVal(BigInt(v), { type: "u64" });
const bool = (v: boolean) => StellarSdk.nativeToScVal(v, { type: "bool" });
const addrVec = (list: string[]) =>
  StellarSdk.xdr.ScVal.scvVec(list.map((a) => addr(a)));

function parseContractError(message: string): OnchainPolicyError {
  const match = message.match(/Error\(Contract, #(\d+)\)/);
  if (match) {
    const code = Number(match[1]);
    return new OnchainPolicyError(
      `Contrato de política recusou: ${POLICY_ERROR_NAMES[code] ?? "erro"} (#${code})`,
      code,
    );
  }
  return new OnchainPolicyError(message);
}

export class OnchainPolicyClient {
  readonly contractId: string;
  private readonly rpc: StellarSdk.rpc.Server;
  private readonly passphrase: string;

  constructor(contractId: string, opts: OnchainPolicyOptions = {}) {
    // Validates the C... strkey.
    this.contractId = new StellarSdk.Contract(contractId).contractId();
    this.rpc = new StellarSdk.rpc.Server(opts.rpcUrl ?? DEFAULT_RPC_URL);
    this.passphrase = opts.networkPassphrase ?? TESTNET_PASSPHRASE;
  }

  /**
   * Upload WASM + deploy a fresh instance. Does NOT initialize: call
   * `initialize` immediately afterwards (owner-signed) so nobody else can
   * claim the instance first.
   */
  static async deploy(
    deployer: StellarSdk.Keypair,
    wasm: Uint8Array,
    opts: OnchainPolicyOptions = {},
  ): Promise<DeployResult> {
    const rpc = new StellarSdk.rpc.Server(opts.rpcUrl ?? DEFAULT_RPC_URL);
    const passphrase = opts.networkPassphrase ?? TESTNET_PASSPHRASE;
    const wasmHash = createHash("sha256").update(wasm).digest();

    const upload = await submitSorobanTx(
      rpc,
      passphrase,
      deployer,
      StellarSdk.Operation.uploadContractWasm({ wasm: Buffer.from(wasm) }),
    );

    const deploy = await submitSorobanTx(
      rpc,
      passphrase,
      deployer,
      StellarSdk.Operation.createCustomContract({
        address: StellarSdk.Address.fromString(deployer.publicKey()),
        wasmHash,
        salt: randomBytes(32),
      }),
    );
    const contractId = String(deploy.value);
    return {
      contractId,
      wasmHash: wasmHash.toString("hex"),
      uploadTxHash: upload.hash,
      deployTxHash: deploy.hash,
    };
  }

  /** Owner-signed one-time initialization. */
  async initialize(
    owner: StellarSdk.Keypair,
    params: PolicyInitParams,
  ): Promise<TxResult<void>> {
    const res = await this.invoke(owner, "initialize", [
      addr(params.owner),
      addr(params.agent),
      addr(params.assetContract),
      i128(params.autoLimit),
      i128(params.hardLimit),
      i128(params.dailyLimit),
      u64(params.expiresAt),
      addrVec(params.allowedMerchants),
    ]);
    return { hash: res.hash, value: undefined };
  }

  /** Owner-only: rotate agent/asset, change limits and expiry. */
  async updatePolicy(
    owner: StellarSdk.Keypair,
    params: PolicyUpdateParams,
  ): Promise<TxResult<void>> {
    const res = await this.invoke(owner, "update_policy", [
      addr(params.agent),
      addr(params.assetContract),
      i128(params.autoLimit),
      i128(params.hardLimit),
      i128(params.dailyLimit),
      u64(params.expiresAt),
    ]);
    return { hash: res.hash, value: undefined };
  }

  /** Alias matching the contract verb. */
  async update(
    owner: StellarSdk.Keypair,
    params: PolicyUpdateParams,
  ): Promise<TxResult<void>> {
    return this.updatePolicy(owner, params);
  }

  /** Owner-only kill-switch. */
  async revoke(owner: StellarSdk.Keypair): Promise<TxResult<void>> {
    const res = await this.invoke(owner, "revoke", []);
    return { hash: res.hash, value: undefined };
  }

  /** Owner-only: lift the kill-switch. */
  async unrevoke(owner: StellarSdk.Keypair): Promise<TxResult<void>> {
    const res = await this.invoke(owner, "unrevoke", []);
    return { hash: res.hash, value: undefined };
  }

  /** Owner-only allowlist management. */
  async setMerchant(
    owner: StellarSdk.Keypair,
    merchant: string,
    allowed: boolean,
  ): Promise<TxResult<void>> {
    const res = await this.invoke(owner, "set_merchant", [addr(merchant), bool(allowed)]);
    return { hash: res.hash, value: undefined };
  }

  /**
   * Agent-signed gate: records the spend on-chain or throws
   * OnchainPolicyError (revoked/expired/merchant/hard/daily/day/...).
   * The app must only sign the x402 payment after this resolves.
   * Returns the new total authorized for `day` (atomic units).
   */
  async authorizeSpend(
    agent: StellarSdk.Keypair,
    merchant: string,
    amountAtomic: bigint,
    day: bigint = currentDay(),
  ): Promise<TxResult<bigint>> {
    const res = await this.invoke(agent, "authorize_spend", [
      addr(merchant),
      i128(amountAtomic),
      u64(day),
    ]);
    return { hash: res.hash, value: BigInt(res.value as bigint) };
  }

  /** Non-mutating preview (simulation only, no fee, no auth). */
  async check(
    merchant: string,
    amountAtomic: bigint,
    day: bigint = currentDay(),
    sourcePublicKey?: string,
  ): Promise<PolicyCheck> {
    const raw = (await this.simulateView(
      "check",
      [addr(merchant), i128(amountAtomic), u64(day)],
      sourcePublicKey,
    )) as { allowed: boolean; requires_approval: boolean; reason: string };
    return {
      allowed: raw.allowed,
      requiresApproval: raw.requires_approval,
      reason: String(raw.reason),
    };
  }

  /** Current policy, or null before initialize. */
  async getPolicy(sourcePublicKey?: string): Promise<OnchainPolicy | null> {
    const raw = (await this.simulateView("get_policy", [], sourcePublicKey)) as
      | Record<string, unknown>
      | null;
    if (raw === null || raw === undefined) return null;
    return {
      owner: String(raw.owner),
      agent: String(raw.agent),
      assetContract: String(raw.asset_contract),
      autoLimit: BigInt(raw.auto_limit as bigint),
      hardLimit: BigInt(raw.hard_limit as bigint),
      dailyLimit: BigInt(raw.daily_limit as bigint),
      expiresAt: Number(raw.expires_at as bigint),
      revoked: Boolean(raw.revoked),
      allowedMerchants: (raw.allowed_merchants as unknown[]).map(String),
    };
  }

  /** Total authorized on `day` (atomic units). */
  async spentOn(day: bigint = currentDay(), sourcePublicKey?: string): Promise<bigint> {
    const raw = await this.simulateView("spent_on", [u64(day)], sourcePublicKey);
    return BigInt(raw as bigint);
  }

  async isMerchantAllowed(merchant: string, sourcePublicKey?: string): Promise<boolean> {
    const raw = await this.simulateView(
      "is_merchant_allowed",
      [addr(merchant)],
      sourcePublicKey,
    );
    return Boolean(raw);
  }

  private async invoke(
    signer: StellarSdk.Keypair,
    method: string,
    args: StellarSdk.xdr.ScVal[],
  ): Promise<TxResult<unknown>> {
    const contract = new StellarSdk.Contract(this.contractId);
    return submitSorobanTx(this.rpc, this.passphrase, signer, contract.call(method, ...args));
  }

  private async simulateView(
    method: string,
    args: StellarSdk.xdr.ScVal[],
    sourcePublicKey?: string,
  ): Promise<unknown> {
    // Simulation needs a source account envelope; the account is not charged
    // and its sequence is not consumed. Any existing testnet account works —
    // pass the agent/owner public key the app already has.
    const source = sourcePublicKey ?? this.contractId;
    let account: StellarSdk.Account;
    try {
      account = await this.rpc.getAccount(source);
    } catch {
      // Fall back to a synthetic account object: RPC simulation does not
      // verify the source sequence for read-only invocations.
      account = new StellarSdk.Account(
        StellarSdk.Keypair.random().publicKey(),
        "0",
      );
    }
    const contract = new StellarSdk.Contract(this.contractId);
    const tx = new StellarSdk.TransactionBuilder(account, {
      fee: "100000",
      networkPassphrase: this.passphrase,
    })
      .addOperation(contract.call(method, ...args))
      .setTimeout(60)
      .build();
    const sim = await this.rpc.simulateTransaction(tx);
    if (StellarSdk.rpc.Api.isSimulationError(sim)) {
      throw parseContractError(sim.error);
    }
    if (!sim.result) throw new OnchainPolicyError(`Simulação de ${method} sem resultado`);
    return StellarSdk.scValToNative(sim.result.retval);
  }
}

/** Build -> simulate -> assemble -> sign -> send -> poll until final. */
async function submitSorobanTx(
  rpc: StellarSdk.rpc.Server,
  passphrase: string,
  signer: StellarSdk.Keypair,
  operation: StellarSdk.xdr.Operation,
): Promise<TxResult<unknown>> {
  const account = await rpc.getAccount(signer.publicKey());
  const rawTx = new StellarSdk.TransactionBuilder(account, {
    fee: "100000",
    networkPassphrase: passphrase,
  })
    .addOperation(operation)
    .setTimeout(120)
    .build();

  const sim = await rpc.simulateTransaction(rawTx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw parseContractError(sim.error);
  }

  const tx = StellarSdk.rpc.assembleTransaction(rawTx, sim).build();
  tx.sign(signer);

  const sent = await rpc.sendTransaction(tx);
  if (sent.status === "ERROR") {
    throw new OnchainPolicyError(
      `Envio recusado pelo RPC: ${JSON.stringify(sent.errorResult ?? sent)}`,
    );
  }
  for (let i = 0; i < 60; i++) {
    const got = await rpc.getTransaction(sent.hash);
    if (got.status === "SUCCESS") {
      return {
        hash: sent.hash,
        value: got.returnValue ? StellarSdk.scValToNative(got.returnValue) : undefined,
      };
    }
    if (got.status === "FAILED") {
      throw new OnchainPolicyError(`Transação falhou on-chain: ${sent.hash}`);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new OnchainPolicyError(`Timeout à espera da transação ${sent.hash}`);
}
