// Payment provider boundary. A real provider (card payments) is NOT selected yet: its availability in the target
// countries, fees and data-processing terms must be assessed first. Until then:
//   - "manual": invoice / bank-transfer. charge() is always "pending"; a super admin records the payment.
//   - "mock":   deterministic fake for automated tests ONLY. Refused in production and unless explicitly enabled.

export interface ChargeInput {
  invoiceId: string;
  invoiceNumber: string;
  amountMinor: number;
  currency: string;
  customerRef: string | null;
  /** Stable per attempt: the same key must never produce two charges. */
  idempotencyKey: string;
}
export type ChargeResult =
  | { status: "succeeded"; providerPaymentId: string }
  | { status: "failed"; providerPaymentId: string; failureReason: string }
  | { status: "pending" };

export interface BillingProvider {
  readonly name: string;
  /** True when charge() can complete without a human (used to decide whether failed payments are retried). */
  readonly automatic: boolean;
  charge(input: ChargeInput): Promise<ChargeResult>;
}

export const manualProvider: BillingProvider = {
  name: "manual",
  automatic: false,
  async charge() {
    return { status: "pending" };
  },
};

export const mockProvider: BillingProvider = {
  name: "mock",
  automatic: true,
  async charge(i) {
    const id = `mock_${i.idempotencyKey}`;
    if (i.customerRef === "fail") return { status: "failed", providerPaymentId: id, failureReason: "card_declined" };
    if (i.customerRef === "pending") return { status: "pending" };
    return { status: "succeeded", providerPaymentId: id };
  },
};

export function getProvider(name: string): BillingProvider {
  if (name === "manual") return manualProvider;
  if (name === "mock") {
    if (process.env.NODE_ENV === "production" || process.env.BILLING_ALLOW_MOCK !== "1") {
      throw new Error("The mock billing provider is only available in tests (BILLING_ALLOW_MOCK=1, never in production).");
    }
    return mockProvider;
  }
  throw new Error(`Unknown billing provider: ${name}`);
}
