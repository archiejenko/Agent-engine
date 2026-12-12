-- v4 sales linked to opportunities (Archie's hard precondition for `distribute`, 2026-12-03).
-- opportunity_sales: every money event (a payment, a refund, a cancelled subscription) from every rail,
-- written once, with the opportunity, version and touch it was attributed to, how, and why. Unlinked
-- sales are kept too (opportunity_id NULL), so nothing is lost. Append-only; the lifecycle's paid,
-- revenue_gbp and margin_per_gbp are computed from it.
CREATE TABLE opportunity_sales (
  sale_id TEXT PRIMARY KEY,
  rail TEXT NOT NULL CHECK (rail IN ('stripe', 'x402')),
  reference TEXT NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('paid', 'refunded', 'churned')),
  -- Signed: a payment is positive, a refund negative, a cancellation 0.
  amount_gbp REAL NOT NULL,
  business_id TEXT,
  opportunity_id TEXT,
  version INTEGER,
  touch_id TEXT,
  price_arm TEXT,
  method TEXT NOT NULL CHECK (method IN ('offer_link', 'touch_task', 'business_window', 'follows_sale', 'endpoint', 'unlinked')),
  why TEXT NOT NULL,
  test_mode INTEGER NOT NULL,
  synthetic INTEGER NOT NULL DEFAULT 0,
  at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  UNIQUE (rail, reference, event),
  CHECK ((opportunity_id IS NULL) = (method = 'unlinked')),
  CHECK ((opportunity_id IS NULL) = (version IS NULL))
);
CREATE INDEX opportunity_sales_opportunity ON opportunity_sales (opportunity_id, version);
CREATE INDEX opportunity_sales_business ON opportunity_sales (business_id);

CREATE TRIGGER opportunity_sales_no_update BEFORE UPDATE ON opportunity_sales
BEGIN
  SELECT RAISE(ABORT, 'opportunity_sales is append-only');
END;
CREATE TRIGGER opportunity_sales_no_delete BEFORE DELETE ON opportunity_sales
BEGIN
  SELECT RAISE(ABORT, 'opportunity_sales is append-only');
END;

-- offer_links: a checkout link for one touch, at that opportunity's price for the touch's price arm,
-- frozen when Archie makes it. The checkout carries the touch, so the payment links to it directly.
CREATE TABLE offer_links (
  token TEXT PRIMARY KEY,
  touch_id TEXT NOT NULL REFERENCES touches (touch_id),
  opportunity_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  business_id TEXT NOT NULL,
  price_arm TEXT,
  setup_gbp REAL NOT NULL CHECK (setup_gbp >= 0),
  monthly_gbp REAL NOT NULL CHECK (monthly_gbp > 0),
  synthetic INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX offer_links_touch ON offer_links (touch_id);
