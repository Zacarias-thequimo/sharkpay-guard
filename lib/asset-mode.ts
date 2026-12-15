// Asset mode config (pure, testable — no DB/network side effects).
//  - demo:   self-issued testnet USDC + SAC deployed at setup (default,
//            clone-and-run friendly).
//  - circle: Circle's testnet USDC; setup only creates trustlines and the
//            agent must be funded manually via Circle's faucet.

export type AssetMode = "demo" | "circle";

/** Circle USDC on Stellar testnet (classic issuer + SEP-41 SAC contract). */
export const CIRCLE_USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
export const CIRCLE_USDC_CONTRACT = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

/** Parse ASSET_MODE (demo|circle, default demo). Invalid values fail loud. */
export function parseAssetMode(value: string | undefined): AssetMode {
  const mode = (value ?? "demo").trim().toLowerCase();
  if (mode === "" || mode === "demo") return "demo";
  if (mode === "circle") return "circle";
  throw new Error(`ASSET_MODE inválido: "${value}" (esperado "demo" ou "circle")`);
}

export function getAssetMode(): AssetMode {
  return parseAssetMode(process.env.ASSET_MODE);
}
