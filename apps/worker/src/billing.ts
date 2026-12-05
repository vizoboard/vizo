/**
 * Vizo Cloud billing with Stripe: a 14-day trial without a card, then a subscription bought through
 * Stripe Checkout and managed in the Stripe customer portal. Only board owners pay; when an owner has
 * no trial or subscription, their boards turn read-only for everyone (view, export, delete still work).
 *
 * Billing is on only when STRIPE_SECRET_KEY is set: a self-hosted Vizo without it has no limits.
 * Stripe is called with plain fetch (no SDK) to keep the Worker small and its CPU time low.
 */

declare global {
  interface Env {
    /** A restricted key (rk_…) is enough; see README "Billing". Unset = billing off. */
    STRIPE_SECRET_KEY?: string;
    /** Signing secret (whsec_…) of the webhook endpoint for /api/billing/webhook. */
    STRIPE_WEBHOOK_SECRET?: string;
    /** "on" = Stripe Tax computes tax in Checkout (needs tax registrations set up in Stripe first). */
    STRIPE_TAX?: string;
  }
}

export const TRIAL_MS = 14 * 86_400_000;
const STRIPE_API = "https://api.stripe.com";
const STRIPE_VERSION = "2026-11-18.endive";
/** Tags Vizo's Checkout Sessions in the Stripe Dashboard. */
const INTEGRATION_ID = "vizo_subscribe_qhwtkzmb";
/** Prices are found by lookup key, so no price ids live in config (scripts/stripe-setup.mjs creates them). */
export const PRICE_LOOKUP = { month: "vizo_monthly", year: "vizo_yearly" } as const;
export type Interval = keyof typeof PRICE_LOOKUP;

/** Statuses in which Stripe still expects payment, so the owner keeps full access. */
const LIVE = new Set(["active", "trialing", "past_due"]);

export const billingOn = (env: Env) => !!env.STRIPE_SECRET_KEY;

export interface BillingRow {
  trial_ends_at: number | null;
  comped: number;
  stripe_customer_id: string | null;
  sub_id: string | null;
  sub_status: string | null;
  sub_interval: string | null;
  sub_period_end: number | null;
  sub_cancel_at: number | null;
  sub_ended_at: number | null;
}

export const BILLING_COLUMNS =
  "trial_ends_at, comped, stripe_customer_id, sub_id, sub_status, sub_interval, sub_period_end, sub_cancel_at, sub_ended_at";

/** Whether this account may edit its own boards and create new ones. */
export function hasAccess(env: Env, u: BillingRow | null, at = Date.now()): boolean {
  if (!billingOn(env) || !u) return true;
  return !!u.comped || LIVE.has(u.sub_status ?? "") || (u.trial_ends_at ?? 0) > at;
}

/** Why a locked board refuses edits, for its owner or for anyone else. */
export const lockedMessage = (role: string) =>
  role === "owner"
    ? "Your Vizo trial or subscription has ended, so your boards are read-only. Subscribe in Settings to edit them again."
    : "This board is read-only: its owner's Vizo subscription has ended.";

export type BillingStatus = "off" | "free" | "trial" | "active" | "past_due" | "lapsed";

export function billingSummary(env: Env, u: BillingRow, at = Date.now()) {
  const base = { trialEndsAt: u.trial_ends_at, hasCustomer: !!u.stripe_customer_id };
  if (!billingOn(env)) return { status: "off" as BillingStatus };
  if (u.comped) return { status: "free" as BillingStatus };
  if (LIVE.has(u.sub_status ?? ""))
    return {
      ...base,
      status: (u.sub_status === "past_due" ? "past_due" : "active") as BillingStatus,
      interval: u.sub_interval,
      // While a subscription bought during the Vizo trial is still in its Stripe trial, this is its first charge.
      periodEnd: u.sub_period_end,
      cancelAt: u.sub_cancel_at,
    };
  if ((u.trial_ends_at ?? 0) > at) return { ...base, status: "trial" as BillingStatus };
  return { ...base, status: "lapsed" as BillingStatus, lapsedAt: Math.max(u.trial_ends_at ?? 0, u.sub_ended_at ?? 0) || null };
}

export const billingRow = (db: D1Database, userId: string) =>
  db.prepare(`SELECT ${BILLING_COLUMNS} FROM users WHERE id = ?`).bind(userId).first<BillingRow>();

// ------------------------------------------------------------------ Stripe API
export class StripeError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Stripe's form encoding, with nested objects and arrays as a[b][0]=… */
function form(params: Record<string, unknown>, prefix = "", out = new URLSearchParams()): URLSearchParams {
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === "object") form(v as Record<string, unknown>, key, out);
    else out.append(key, String(v));
  }
  return out;
}

export async function stripe<T = any>(
  env: Env,
  method: "GET" | "POST" | "DELETE",
  path: string,
  params: Record<string, unknown> = {},
  idempotencyKey?: string,
): Promise<T> {
  const body = form(params);
  const url = `${STRIPE_API}${path}${method === "GET" && body.size ? `?${body}` : ""}`;
  const headers: Record<string, string> = { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "Stripe-Version": STRIPE_VERSION };
  if (method !== "GET") headers["Content-Type"] = "application/x-www-form-urlencoded";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const res = await fetch(url, { method, headers, body: method === "GET" ? undefined : body });
  const data = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) {
    // Never log the key; Stripe's error message doesn't contain it.
    console.error("stripe", method, path, res.status, data?.error?.code, data?.error?.message);
    throw new StripeError(res.status, data?.error?.message ?? `Stripe error ${res.status}`);
  }
  return data as T;
}

// ------------------------------------------------------------------ webhooks
const hexBytes = (hex: string) => new Uint8Array((hex.match(/../g) ?? []).map((h) => parseInt(h, 16)));

/**
 * Checks a Stripe-Signature header (t=…,v1=…) against the raw body: HMAC-SHA256 of "t.body" with the
 * endpoint's signing secret, within 5 minutes. crypto.subtle.verify compares in constant time.
 */
export async function verifyStripeSignature(secret: string, header: string | null, body: string, at = Date.now()): Promise<boolean> {
  if (!header) return false;
  const parts = header.split(",").map((p) => p.split("=") as [string, string]);
  const t = Number(parts.find(([k]) => k === "t")?.[1]);
  const sigs = parts.filter(([k, v]) => k === "v1" && /^[0-9a-f]{64}$/.test(v ?? "")).map(([, v]) => v);
  if (!t || !sigs.length || Math.abs(at / 1000 - t) > 300) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const data = new TextEncoder().encode(`${t}.${body}`);
  for (const s of sigs) if (await crypto.subtle.verify("HMAC", key, hexBytes(s), data)) return true;
  return false;
}

const ms = (s: number | null | undefined) => (s ? s * 1000 : null);

/**
 * Re-reads a customer's subscriptions from Stripe and stores the one that matters: a live one if any,
 * else the newest. Reading the current state (not the event's copy) makes out-of-order and repeated
 * webhooks harmless, and a duplicate checkout can't overwrite a live subscription with a dead one.
 */
export async function syncCustomer(env: Env, customerId: string) {
  const list = await stripe<{ data: any[] }>(env, "GET", "/v1/subscriptions", { customer: customerId, status: "all", limit: 20 });
  const subs = list.data.sort((a, b) => b.created - a.created);
  const sub = subs.find((s) => LIVE.has(s.status)) ?? subs[0];
  const item = sub?.items?.data?.[0];
  await env.DB.prepare(
    `UPDATE users SET sub_id = ?, sub_status = ?, sub_interval = ?, sub_period_end = ?, sub_cancel_at = ?, sub_ended_at = ?
      WHERE stripe_customer_id = ?`,
  )
    .bind(
      sub?.id ?? null,
      sub?.status ?? null,
      item?.price?.recurring?.interval ?? null,
      ms(sub?.status === "trialing" ? sub?.trial_end : item?.current_period_end),
      ms(sub?.cancel_at ?? (sub?.cancel_at_period_end ? item?.current_period_end : null)),
      ms(sub?.ended_at),
      customerId,
    )
    .run();
}

/** The webhook events Vizo acts on (subscribe the endpoint to exactly these). */
export const WEBHOOK_EVENTS = [
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
];

export async function handleWebhook(env: Env, req: Request): Promise<Response> {
  const body = await req.text();
  if (!env.STRIPE_WEBHOOK_SECRET || !(await verifyStripeSignature(env.STRIPE_WEBHOOK_SECRET, req.headers.get("Stripe-Signature"), body)))
    return new Response("Bad signature", { status: 400 });
  const event = JSON.parse(body) as { type: string; data: { object: { customer?: string | null } } };
  if (!WEBHOOK_EVENTS.includes(event.type)) return new Response("ignored");
  const customer = event.data.object.customer;
  if (typeof customer === "string") {
    const known = await env.DB.prepare("SELECT 1 FROM users WHERE stripe_customer_id = ?").bind(customer).first();
    if (known) await syncCustomer(env, customer); // a Stripe error → 500 → Stripe retries
  }
  return new Response("ok");
}

// ------------------------------------------------------------------ checkout & portal
async function customerFor(env: Env, u: { id: string; email: string; name: string }, row: BillingRow): Promise<string> {
  if (row.stripe_customer_id) return row.stripe_customer_id;
  const c = await stripe<{ id: string }>(env, "POST", "/v1/customers", { email: u.email, name: u.name, metadata: { vizo_user_id: u.id } }, `vizo-customer-${u.id}`);
  await env.DB.prepare("UPDATE users SET stripe_customer_id = ? WHERE id = ? AND stripe_customer_id IS NULL").bind(c.id, u.id).run();
  const r = await env.DB.prepare("SELECT stripe_customer_id FROM users WHERE id = ?").bind(u.id).first<{ stripe_customer_id: string }>();
  return r!.stripe_customer_id;
}

/** A Checkout Session for the chosen plan. Days left in the Vizo trial carry over as a Stripe trial. */
export async function checkoutUrl(env: Env, u: { id: string; email: string; name: string }, row: BillingRow, interval: Interval, origin: string) {
  const customer = await customerFor(env, u, row);
  const prices = await stripe<{ data: { id: string }[] }>(env, "GET", "/v1/prices", { lookup_keys: [PRICE_LOOKUP[interval]], active: true, limit: 1 });
  if (!prices.data[0]) throw new StripeError(500, `No active Stripe price with lookup key ${PRICE_LOOKUP[interval]}`);
  // Stripe wants a trial to end at least 48 hours out; a shorter remainder is dropped.
  const trialEnd = row.trial_ends_at && row.trial_ends_at > Date.now() + 49 * 3600_000 ? Math.floor(row.trial_ends_at / 1000) : undefined;
  const tax = env.STRIPE_TAX === "on";
  const session = await stripe<{ url: string }>(env, "POST", "/v1/checkout/sessions", {
    mode: "subscription",
    customer,
    client_reference_id: u.id,
    line_items: [{ price: prices.data[0].id, quantity: 1 }],
    subscription_data: trialEnd ? { trial_end: trialEnd } : undefined,
    success_url: `${origin}/app/settings?billing=done`,
    cancel_url: `${origin}/app/settings`,
    integration_identifier: INTEGRATION_ID,
    ...(tax ? { automatic_tax: { enabled: true }, customer_update: { address: "auto", name: "auto" }, tax_id_collection: { enabled: true } } : {}),
  });
  return session.url;
}

export async function portalUrl(env: Env, customer: string, origin: string) {
  const s = await stripe<{ url: string }>(env, "POST", "/v1/billing_portal/sessions", { customer, return_url: `${origin}/app/settings` });
  return s.url;
}

/** On account deletion: stop charging now (no refund of the current period). */
export async function cancelSubscription(env: Env, row: BillingRow) {
  if (!billingOn(env) || !row.sub_id || !LIVE.has(row.sub_status ?? "")) return;
  await stripe(env, "DELETE", `/v1/subscriptions/${row.sub_id}`);
}
