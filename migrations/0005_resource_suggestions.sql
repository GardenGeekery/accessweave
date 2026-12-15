-- Visitor-suggested new resources, held for admin review. Suggestions are
-- NEVER published automatically: a reviewed suggestion becomes a listing in
-- data/*.json through the normal build, with provenance recorded there.
-- Additive only (schema v3-session35); no existing tables are touched.

CREATE TABLE IF NOT EXISTS resource_suggestions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL,
  contact_email TEXT,
  status TEXT NOT NULL DEFAULT 'open',  -- open|reviewed|approved|rejected
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_resource_suggestions_status ON resource_suggestions(status, created_at);
