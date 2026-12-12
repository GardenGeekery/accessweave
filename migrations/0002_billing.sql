-- Session 25: subscriptions (Stripe-backed, test-mode until owner keys set).
CREATE TABLE IF NOT EXISTS subscriptions (
  email TEXT PRIMARY KEY,
  customer_id TEXT UNIQUE,
  subscription_id TEXT,
  price_id TEXT,
  tier TEXT,
  status TEXT NOT NULL DEFAULT 'inactive',
  current_period_end TEXT,
  updated_at TEXT NOT NULL
);
