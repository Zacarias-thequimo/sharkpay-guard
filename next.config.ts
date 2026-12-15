import type { NextConfig } from "next";
const nextConfig: NextConfig = {
  serverExternalPackages: ["@stellar/stellar-sdk", "@x402/stellar", "@x402/core", "@x402/fetch"],
};
export default nextConfig;
