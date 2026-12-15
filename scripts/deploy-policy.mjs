#!/usr/bin/env node
// Deploy + demo do contrato Soroban `policy` em Stellar testnet.
//
// - Gera contas Friendbot novas (owner/agent/merchant/issuer) OU usa segredos
//   passados por env (POLICY_OWNER_SECRET / POLICY_AGENT_SECRET) e, opcional,
//   POLICY_MERCHANT (G...) e POLICY_ASSET_CONTRACT (C...).
// - Segredos NUNCA são gravados em ficheiros nem impressos: vivem só na
//   memória deste processo (ou no env de quem chama).
// - Sem POLICY_ASSET_CONTRACT, emite USDC demo próprio e faz deploy do SAC
//   (SEP-41), como o setup da fase 1, para a política apontar a um ativo real.
// - Demonstra on-chain: authorize_spend válido, tentativa acima do hard
//   limit, tentativa acima do limite diário e tentativa após revoke. As
//   tentativas falhadas são submetidas de propósito (footprint reutilizado
//   da simulação válida) para ficarem registadas como tx FAILED no ledger,
//   em vez de morrerem na simulação.
//
// Uso:  stellar contract build --manifest-path contracts/Cargo.toml
//       node scripts/deploy-policy.mjs
// Env:  POLICY_WASM (path), STELLAR_RPC_URL

import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as StellarSdk from "@stellar/stellar-sdk";

const RPC_URL = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const PASSPHRASE = StellarSdk.Networks.TESTNET;
const rpc = new StellarSdk.rpc.Server(RPC_URL);

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const WASM_PATH =
  process.env.POLICY_WASM ??
  join(root, "contracts/target/wasm32v1-none/release/policy.wasm");

// Política demo (7 decimais): auto 1, hard 5, diário 10 USDC.
const AUTO = 10_000_000n;
const HARD = 50_000_000n;
const DAILY = 100_000_000n;
const EXPIRES_AT = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
const DAY = BigInt(Math.floor(Date.now() / 86_400_000));

const addr = (a) => StellarSdk.Address.fromString(a).toScVal();
const i128 = (v) => StellarSdk.nativeToScVal(v, { type: "i128" });
const u64 = (v) => StellarSdk.nativeToScVal(BigInt(v), { type: "u64" });

async function friendbot(publicKey) {
  for (let i = 0; i < 5; i++) {
    try {
      const res = await fetch(`https://friendbot.stellar.org?addr=${publicKey}`, {
        signal: AbortSignal.timeout(30_000),
      });
      if (res.ok || res.status === 400) return; // 400 = já financiada
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
  }
  throw new Error(`Friendbot falhou para ${publicKey}`);
}

async function poll(hash) {
  for (let i = 0; i < 60; i++) {
    const got = await rpc.getTransaction(hash);
    if (got.status === "SUCCESS" || got.status === "FAILED") return got;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`Timeout à espera de ${hash}`);
}

/** simulate -> assemble -> sign -> send -> poll. Throws on simulation error. */
async function submit(signer, operation, label) {
  const account = await rpc.getAccount(signer.publicKey());
  const rawTx = new StellarSdk.TransactionBuilder(account, {
    fee: "100000",
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(operation)
    .setTimeout(120)
    .build();
  const sim = await rpc.simulateTransaction(rawTx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(`${label}: simulação recusou: ${sim.error}`);
  }
  const tx = StellarSdk.rpc.assembleTransaction(rawTx, sim).build();
  tx.sign(signer);
  const sent = await rpc.sendTransaction(tx);
  if (sent.status === "ERROR") {
    throw new Error(`${label}: envio recusado: ${JSON.stringify(sent.errorResult)}`);
  }
  const got = await poll(sent.hash);
  if (got.status !== "SUCCESS") throw new Error(`${label}: tx falhou ${sent.hash}`);
  console.log(`${label}: ${sent.hash}`);
  return {
    hash: sent.hash,
    sim,
    value: got.returnValue ? StellarSdk.scValToNative(got.returnValue) : undefined,
  };
}

/**
 * Submete de propósito uma chamada que deve falhar on-chain, reutilizando o
 * footprint/resource fee da simulação de uma chamada válida equivalente.
 * Devolve o hash da tx FAILED (evidência no ledger).
 */
async function submitExpectFailure(signer, contractId, method, args, footprintSim, label) {
  const account = await rpc.getAccount(signer.publicKey());
  const authEntry = new StellarSdk.xdr.SorobanAuthorizationEntry({
    credentials: StellarSdk.xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new StellarSdk.xdr.SorobanAuthorizedInvocation({
      function:
        StellarSdk.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new StellarSdk.xdr.InvokeContractArgs({
            contractAddress: StellarSdk.Address.fromString(contractId).toScAddress(),
            functionName: method,
            args,
          }),
        ),
      subInvocations: [],
    }),
  });
  const fee = String(100_000 + Number(footprintSim.minResourceFee) * 2);
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee,
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(
      StellarSdk.Operation.invokeContractFunction({
        contract: contractId,
        function: method,
        args,
        auth: [authEntry],
      }),
    )
    .setSorobanData(footprintSim.transactionData.build())
    .setTimeout(120)
    .build();
  tx.sign(signer);
  const sent = await rpc.sendTransaction(tx);
  if (sent.status === "ERROR") {
    throw new Error(`${label}: envio recusado: ${JSON.stringify(sent.errorResult)}`);
  }
  const got = await poll(sent.hash);
  console.log(`${label}: ${sent.hash} (status ${got.status})`);
  if (got.status !== "FAILED") {
    throw new Error(`${label}: esperava FAILED on-chain, veio ${got.status}`);
  }
  return sent.hash;
}

async function view(contractId, method, args, sourcePublicKey) {
  const account = await rpc.getAccount(sourcePublicKey);
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: "100000",
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(new StellarSdk.Contract(contractId).call(method, ...args))
    .setTimeout(60)
    .build();
  const sim = await rpc.simulateTransaction(tx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(`view ${method}: ${sim.error}`);
  }
  return StellarSdk.scValToNative(sim.result.retval);
}

async function main() {
  const wasm = await readFile(WASM_PATH);
  const wasmHash = createHash("sha256").update(wasm).digest();
  console.log(`WASM: ${WASM_PATH} (${wasm.length} bytes, sha256 ${wasmHash.toString("hex")})`);

  const owner = process.env.POLICY_OWNER_SECRET
    ? StellarSdk.Keypair.fromSecret(process.env.POLICY_OWNER_SECRET)
    : StellarSdk.Keypair.random();
  const agent = process.env.POLICY_AGENT_SECRET
    ? StellarSdk.Keypair.fromSecret(process.env.POLICY_AGENT_SECRET)
    : StellarSdk.Keypair.random();
  const merchantPublic =
    process.env.POLICY_MERCHANT ?? StellarSdk.Keypair.random().publicKey();
  const issuer = StellarSdk.Keypair.random();

  await Promise.all(
    [owner, agent, issuer].map((kp) => friendbot(kp.publicKey())),
  );
  if (!process.env.POLICY_MERCHANT) await friendbot(merchantPublic);

  console.log(`owner:    ${owner.publicKey()}`);
  console.log(`agent:    ${agent.publicKey()}`);
  console.log(`merchant: ${merchantPublic}`);

  // Ativo SEP-41: SAC do USDC demo self-issued (ou o passado por env).
  let assetContract = process.env.POLICY_ASSET_CONTRACT;
  if (!assetContract) {
    const asset = new StellarSdk.Asset("USDC", issuer.publicKey());
    assetContract = asset.contractId(PASSPHRASE);
    console.log(`issuer:   ${issuer.publicKey()} (USDC demo)`);
    await submit(
      issuer,
      StellarSdk.Operation.createStellarAssetContract({ asset }),
      "deploy SAC USDC demo",
    );
  }
  console.log(`asset_contract: ${assetContract}`);

  // Upload + deploy do contrato policy.
  await submit(
    owner,
    StellarSdk.Operation.uploadContractWasm({ wasm }),
    "upload policy WASM",
  );
  const deployed = await submit(
    owner,
    StellarSdk.Operation.createCustomContract({
      address: StellarSdk.Address.fromString(owner.publicKey()),
      wasmHash,
      salt: randomBytes(32),
    }),
    "deploy policy",
  );
  const contractId = String(deployed.value);
  console.log(`contract_id: ${contractId}`);

  const contract = new StellarSdk.Contract(contractId);

  // Initialize imediato, assinado pelo owner.
  await submit(
    owner,
    contract.call(
      "initialize",
      addr(owner.publicKey()),
      addr(agent.publicKey()),
      addr(assetContract),
      i128(AUTO),
      i128(HARD),
      i128(DAILY),
      u64(EXPIRES_AT),
      StellarSdk.xdr.ScVal.scvVec([addr(merchantPublic)]),
    ),
    "initialize (auto=1 hard=5 daily=10)",
  );

  const policy = await view(contractId, "get_policy", [], owner.publicKey());
  console.log(
    "get_policy:",
    JSON.stringify(policy, (_, v) => (typeof v === "bigint" ? v.toString() : v)),
  );

  const checkArgs = [addr(merchantPublic), i128(40_000_000n), u64(DAY)];
  console.log("check(4 USDC):", await view(contractId, "check", checkArgs, agent.publicKey()));

  // 1) authorize válido: 4 USDC (acima do auto=1, abaixo do hard=5).
  const ok1 = await submit(
    agent,
    contract.call("authorize_spend", ...checkArgs),
    "authorize_spend 4 USDC (válido)",
  );
  console.log(`  spent_total: ${ok1.value}`);

  // 2) acima do hard limit: 6 USDC -> FAILED on-chain (HardLimitExceeded #8).
  await submitExpectFailure(
    agent,
    contractId,
    "authorize_spend",
    [addr(merchantPublic), i128(60_000_000n), u64(DAY)],
    ok1.sim,
    "authorize_spend 6 USDC (hard limit, deve falhar)",
  );

  // 3) segundo válido de 4 USDC (total 8), depois 4 USDC excede o diário (12>10).
  const ok2 = await submit(
    agent,
    contract.call("authorize_spend", ...checkArgs),
    "authorize_spend 4 USDC (válido, total 8)",
  );
  console.log(`  spent_total: ${ok2.value}`);
  await submitExpectFailure(
    agent,
    contractId,
    "authorize_spend",
    checkArgs,
    ok2.sim,
    "authorize_spend 4 USDC (limite diário, deve falhar)",
  );

  // 4) revoke pelo owner bloqueia até 1 USDC.
  await submit(owner, contract.call("revoke"), "revoke (owner)");
  await submitExpectFailure(
    agent,
    contractId,
    "authorize_spend",
    [addr(merchantPublic), i128(AUTO), u64(DAY)],
    ok2.sim,
    "authorize_spend 1 USDC após revoke (deve falhar)",
  );

  // 5) unrevoke para deixar a instância de evidência legível/não revogada.
  //    Nota: sem segredos guardados, ninguém controla esta instância depois;
  //    a app deve fazer deploy+initialize próprios com as suas contas.
  await submit(owner, contract.call("unrevoke"), "unrevoke (owner)");

  console.log(
    "spent_on(day):",
    String(await view(contractId, "spent_on", [u64(DAY)], agent.publicKey())),
  );
  console.log(
    "check final (1 USDC):",
    await view(
      contractId,
      "check",
      [addr(merchantPublic), i128(AUTO), u64(DAY)],
      agent.publicKey(),
    ),
  );
  console.log(`\ncontract_id: ${contractId}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
