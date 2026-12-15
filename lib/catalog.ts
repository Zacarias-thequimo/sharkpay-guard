// Demo service catalog — what the owner's agent is allowed to buy, at what
// expected price, from which merchant account. The remote service's 402
// challenge is always checked against this catalog by the firewall.

export interface CatalogService {
  id: string;
  name: string;
  description: string;
  /** Expected price in demo USDC (decimal string). */
  price: string;
  /** Key into the demo accounts map that should receive payment. */
  merchantKey: "merchantSms" | "merchantData";
  /** Payload delivered after payment. */
  deliverable: string;
}

export const CATALOG: CatalogService[] = [
  {
    id: "sms-otp",
    name: "SMS OTP para clientes",
    description: "Envia um código OTP por SMS para o cliente da PME.",
    price: "0.005",
    merchantKey: "merchantSms",
    deliverable: "SMS enviado: código OTP 482913 (demo).",
  },
  {
    id: "pesquisa-mercado",
    name: "Pesquisa de preços de mercado",
    description: "Relatório de preços de concorrentes em Maputo/Matola.",
    price: "0.25",
    merchantKey: "merchantData",
    deliverable: "Relatório: 42 preços recolhidos, mediana 1.250 MT (demo).",
  },
  {
    id: "dados-cambio",
    name: "Cotação MZN/USD em tempo real",
    description: "Cotação atualizada para a loja converter preços.",
    price: "0.01",
    merchantKey: "merchantData",
    deliverable: "USD/MZN = 63.90 (demo).",
  },
  {
    id: "recarga-airtime",
    name: "Recarga de airtime",
    description: "Recarga de saldo móvel (Vodacom/mCel/Movitel) para o telemóvel da PME ou de um cliente.",
    price: "0.02",
    merchantKey: "merchantSms",
    deliverable: "Recarga de airtime de 50 MT aplicada ao número indicado (demo/simulado — nenhuma recarga real foi feita).",
  },
  {
    id: "cotacao-payout",
    name: "Cotação de payout M-Pesa/e-Mola",
    description: "Taxa e custo total para pagar um fornecedor ou funcionário via M-Pesa ou e-Mola.",
    price: "0.015",
    merchantKey: "merchantData",
    deliverable:
      "Payout M-Pesa de 5.000 MT: taxa simulada de 25 MT, total 5.025 MT (demo/simulado — nenhum pagamento móvel real foi feito).",
  },
  {
    id: "verificacao-empresa",
    name: "Verificação de empresa/NUIT",
    description: "Confirma se o NUIT de uma empresa parceira está ativo antes de fechar negócio.",
    price: "0.03",
    merchantKey: "merchantData",
    deliverable:
      "NUIT verificado: empresa ativa e sem dívidas fiscais registadas (demo/simulado — nenhuma consulta real à AT foi feita).",
  },
];

export function getService(id: string): CatalogService | undefined {
  return CATALOG.find((s) => s.id === id);
}
