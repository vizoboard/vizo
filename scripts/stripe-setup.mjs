#!/usr/bin/env node
/**
 * One-time Stripe setup for Vizo Cloud billing (apps/worker/src/billing.ts). Safe to run again.
 *
 *   STRIPE_SECRET_KEY=sk_test_… node scripts/stripe-setup.mjs [https://your-vizo.example]
 *
 * - Creates the "Vizo Cloud" product with two prices, found by lookup key: vizo_monthly ($5) and vizo_yearly ($48).
 * - With a URL: creates the webhook endpoint <url>/api/billing/webhook and prints its signing secret
 *   once, for `wrangler secret put STRIPE_WEBHOOK_SECRET`.
 *
 * Use a full secret key here (it creates products and webhooks); give the Worker a restricted key (see README).
 */
const key = process.env.STRIPE_SECRET_KEY;
if (!key) {
  console.error("Set STRIPE_SECRET_KEY (a test key first: sk_test_…).");
  process.exit(1);
}
const site = process.argv[2]?.replace(/\/$/, "");
const EVENTS = ["checkout.session.completed", "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted"];
const PRICES = [
  { lookup_key: "vizo_monthly", unit_amount: 500, interval: "month" },
  { lookup_key: "vizo_yearly", unit_amount: 4800, interval: "year" },
];

function form(params, prefix = "", out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue;
    const name = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === "object") form(v, name, out);
    else out.append(name, String(v));
  }
  return out;
}

async function stripe(method, path, params = {}) {
  const body = form(params);
  const res = await fetch(`https://api.stripe.com${path}${method === "GET" ? `?${body}` : ""}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, "Stripe-Version": "2026-11-18.endive", "Content-Type": "application/x-www-form-urlencoded" },
    body: method === "GET" ? undefined : body,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${data.error?.message ?? res.status}`);
  return data;
}

const mode = key.includes("_live_") ? "LIVE" : "test";
console.log(`Stripe (${mode} mode)`);

const existing = await stripe("GET", "/v1/prices", { lookup_keys: PRICES.map((p) => p.lookup_key), active: true, limit: 10 });
let product = existing.data[0]?.product;
for (const p of PRICES) {
  const found = existing.data.find((x) => x.lookup_key === p.lookup_key);
  if (found) {
    console.log(`✓ price ${p.lookup_key} exists (${found.id})`);
    continue;
  }
  product ??= (await stripe("POST", "/v1/products", { name: "Vizo Cloud", description: "Hosted Vizo: collaborative whiteboards your AI agents can draw on." })).id;
  const price = await stripe("POST", "/v1/prices", {
    product,
    currency: "usd",
    unit_amount: p.unit_amount,
    recurring: { interval: p.interval },
    lookup_key: p.lookup_key,
  });
  console.log(`+ price ${p.lookup_key} created (${price.id})`);
}

if (site) {
  const url = `${site}/api/billing/webhook`;
  const hooks = await stripe("GET", "/v1/webhook_endpoints", { limit: 100 });
  const hook = hooks.data.find((h) => h.url === url);
  if (hook) {
    console.log(`✓ webhook ${url} exists (${hook.id}); its signing secret is in the Stripe Dashboard.`);
    const missing = EVENTS.filter((e) => !hook.enabled_events.includes(e) && !hook.enabled_events.includes("*"));
    if (missing.length) console.log(`  ! it is missing events: ${missing.join(", ")}`);
  } else {
    const created = await stripe("POST", "/v1/webhook_endpoints", { url, enabled_events: EVENTS, description: "Vizo billing" });
    console.log(`+ webhook ${url} created (${created.id})`);
    console.log(`\n  Signing secret (shown once): ${created.secret}`);
    console.log("  Save it with: pnpm --filter @vizo/worker exec wrangler secret put STRIPE_WEBHOOK_SECRET\n");
  }
}

console.log(`Next: save the customer portal settings once in the Dashboard (Settings → Billing → Customer portal):
  allow cancelling, updating the payment method, viewing invoices, and switching between the two Vizo Cloud prices.`);
