// Migration v11: return shipment tracking on pending_returns
// Amazon's "Return authorization notification" email carries the prepaid return
// label's carrier + tracking ID. The label is issued at authorization, so a
// tracking number alone does NOT mean the customer shipped the item — the live
// carrier status (refreshed from the UPS Tracking API) tells us whether a return
// is still waiting to ship, in transit, or delivered back to LiftUp.
//
// Also backfills carrier + tracking number from the stored email_body of every
// existing row.
//
// Run: node backend/migrate_v11.js

require('dotenv').config();
const { Pool } = require('pg');
const { parseReturnTracking } = require('./email-parser');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && !process.env.DATABASE_URL.includes('localhost')
    ? { rejectUnauthorized: false } : false,
});

(async () => {
  try {
    await pool.query(`
      ALTER TABLE pending_returns ADD COLUMN IF NOT EXISTS return_carrier         VARCHAR(20);
      ALTER TABLE pending_returns ADD COLUMN IF NOT EXISTS return_tracking_number VARCHAR(40);
      -- 'label_created' | 'in_transit' | 'delivered' | 'exception' | 'not_found'
      ALTER TABLE pending_returns ADD COLUMN IF NOT EXISTS tracking_status        VARCHAR(20);
      ALTER TABLE pending_returns ADD COLUMN IF NOT EXISTS tracking_status_text   TEXT;
      ALTER TABLE pending_returns ADD COLUMN IF NOT EXISTS tracking_last_event_at TIMESTAMPTZ;
      ALTER TABLE pending_returns ADD COLUMN IF NOT EXISTS tracking_delivered_at  TIMESTAMPTZ;
      ALTER TABLE pending_returns ADD COLUMN IF NOT EXISTS tracking_checked_at    TIMESTAMPTZ;
      ALTER TABLE pending_returns ADD COLUMN IF NOT EXISTS tracking_error         TEXT;
    `);

    const { rows } = await pool.query(
      `SELECT id, email_body FROM pending_returns
       WHERE return_tracking_number IS NULL AND email_body IS NOT NULL`
    );
    let filled = 0;
    for (const r of rows) {
      const { return_carrier, return_tracking_number } = parseReturnTracking(r.email_body);
      if (!return_tracking_number) continue;
      await pool.query(
        'UPDATE pending_returns SET return_carrier=$1, return_tracking_number=$2 WHERE id=$3',
        [return_carrier, return_tracking_number, r.id]
      );
      filled++;
    }
    console.log(`Migration v11 applied: tracking columns added; backfilled ${filled}/${rows.length} rows`);
  } catch (e) {
    console.error('Migration failed:', e.message);
    process.exit(1);
  } finally {
    await pool.end();
  }
})();
