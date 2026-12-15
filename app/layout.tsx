import type { ReactNode } from "react";
import "./globals.css";

export const metadata = {
  title: "SharkPay Guard — o agente compra, a política manda",
  description:
    "Agente de IA para PME que compra serviços via x402 na Stellar, preso a políticas do dono e a um firewall anti prompt-injection.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="pt">
      <body>{children}</body>
    </html>
  );
}
