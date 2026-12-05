-- Vizo Cloud billing (only used when STRIPE_SECRET_KEY is set; a self-hosted Vizo without it has no billing).
-- Every account gets a 14-day trial without a card; existing accounts start theirs now.
ALTER TABLE users ADD COLUMN trial_ends_at INTEGER;
-- 1 = never billed (the operator's own account, friends): set by hand with wrangler d1 execute.
ALTER TABLE users ADD COLUMN comped INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN stripe_customer_id TEXT;
-- The customer's current Stripe subscription, synced from webhooks (times in ms).
ALTER TABLE users ADD COLUMN sub_id TEXT;
ALTER TABLE users ADD COLUMN sub_status TEXT;
ALTER TABLE users ADD COLUMN sub_interval TEXT;
ALTER TABLE users ADD COLUMN sub_period_end INTEGER;
ALTER TABLE users ADD COLUMN sub_cancel_at INTEGER;
ALTER TABLE users ADD COLUMN sub_ended_at INTEGER;
CREATE UNIQUE INDEX users_stripe_customer ON users(stripe_customer_id);
UPDATE users SET trial_ends_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 + 14 * 86400000;
