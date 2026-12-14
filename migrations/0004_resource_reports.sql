-- Resource correction reports.
-- The old scan/monitor/billing tables are intentionally left in place:
-- dropping them would destroy data, and the archived checker branch still
-- documents their schema. This migration is additive only.

CREATE TABLE IF NOT EXISTS resource_reports (
  id TEXT PRIMARY KEY,
  resource_id TEXT NOT NULL,
  resource_name TEXT,
  problem TEXT NOT NULL,
  details TEXT NOT NULL,
  email TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_resource_reports_resource ON resource_reports(resource_id);
CREATE INDEX IF NOT EXISTS idx_resource_reports_status ON resource_reports(status, created_at);
