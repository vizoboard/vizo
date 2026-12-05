import { api } from "./api";

/** GET /api/billing (apps/worker/src/billing.ts billingSummary). "off" = this Vizo has no billing (self-hosted). */
export interface Billing {
  status: "off" | "free" | "trial" | "active" | "past_due" | "lapsed";
  trialEndsAt?: number | null;
  hasCustomer?: boolean;
  interval?: "month" | "year" | null;
  /** Next charge (or the end of a period that won't renew, see cancelAt). */
  periodEnd?: number | null;
  cancelAt?: number | null;
  lapsedAt?: number | null;
}

export const getBilling = () => api<Billing>("/api/billing");

export const PLANS = { month: { price: "$5", per: "month" }, year: { price: "$48", per: "year" } } as const;

/** Sends the browser to Stripe Checkout for the chosen plan. */
export async function subscribe(interval: "month" | "year") {
  const { url } = await api<{ url: string }>("/api/billing/checkout", { method: "POST", json: { interval } });
  location.href = url;
}

/** Sends the browser to the Stripe customer portal (change plan or card, invoices, cancel). */
export async function manageBilling() {
  const { url } = await api<{ url: string }>("/api/billing/portal", { method: "POST" });
  location.href = url;
}

export const fmtDate = (t: number) => new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });

export const daysLeft = (t: number) => Math.max(0, Math.ceil((t - Date.now()) / 86_400_000));
