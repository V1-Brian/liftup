require('dotenv').config();
const express = require('express');
const cors    = require('cors');
const { Pool } = require('pg');
const { calcCommission } = require('./commission');
const { getAccessToken, fetchOrdersForMonth, processOrders, updateShopifyTracking } = require('./shopify');
const { detectEmailType, parseLiftUpInvoiceEmail, parseQBPaymentEmail, parseBankTransferEmail, parseAmazonReturnEmail, parseShopifyOrderEmail, parseUPSShipmentEmail, parseTrackingReplyEmail, compareInvoices } = require('./email-parser');
const { fetchFolderMessages, fetchUnreadMessages, fetchMessageContent, markAsRead, sendEmail } = require('./zoho-mail');
const { buildSalesReport, buildCommissionInvoice } = require('./report-generator');
const { runBlogPost } = require('./blog-generator');
const { isUpsConfigured, trackUpsPackage } = require('./ups');

const app  = express();
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && !process.env.DATABASE_URL.includes('localhost')
    ? { rejectUnauthorized: false }
    : false,
});

app.use(cors({ origin: process.env.FRONTEND_URL || '*' }));
app.use(express.json({ limit: '5mb' }));

// ── Health ──────────────────────────────────────────────────────────────────
app.get('/health', (_, res) => res.json({ ok: true, ts: new Date() }));

// ── SKU CONFIG ──────────────────────────────────────────────────────────────
app.get('/api/skus', async (_, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT * FROM sku_config WHERE active = TRUE ORDER BY id'
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/skus', async (req, res) => {
  const { sku, name, shopify_price, amazon_price, flat_comm, mkt_type, mkt_value, amazon_fee_pct } = req.body;
  try {
    const { rows } = await pool.query(
      `INSERT INTO sku_config
         (sku, name, shopify_price, amazon_price, flat_comm, mkt_type, mkt_value, amazon_fee_pct)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [sku, name, shopify_price, amazon_price, flat_comm, mkt_type, mkt_value, amazon_fee_pct]
    );
    res.status(201).json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/skus/:id', async (req, res) => {
  const { name, shopify_price, amazon_price, flat_comm, mkt_type, mkt_value, amazon_fee_pct } = req.body;
  try {
    const { rows } = await pool.query(
      `UPDATE sku_config
       SET name=$1, shopify_price=$2, amazon_price=$3, flat_comm=$4,
           mkt_type=$5, mkt_value=$6, amazon_fee_pct=$7, updated_at=NOW()
       WHERE id=$8 RETURNING *`,
      [name, shopify_price, amazon_price, flat_comm, mkt_type, mkt_value, amazon_fee_pct, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'SKU not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/skus/:id', async (req, res) => {
  try {
    await pool.query('UPDATE sku_config SET active=FALSE WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── INVOICE LIST ────────────────────────────────────────────────────────────
app.get('/api/invoices', async (_, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM invoices ORDER BY month DESC');
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PAYMENT STATUS (for allocation modal) ───────────────────────────────────
// Must be registered before /:month or Express will intercept it as month='payment-status'
app.get('/api/invoices/payment-status', async (_, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT i.*,
        COALESCE(SUM(CASE WHEN a.adj_type != 'commission_credit' THEN a.amount ELSE 0 END), 0) AS retail_adj_sum,
        COALESCE(SUM(CASE WHEN a.adj_type  = 'commission_credit' THEN a.amount ELSE 0 END), 0) AS comm_adj_sum
      FROM invoices i
      LEFT JOIN adjustments a ON a.invoice_id = i.id
      GROUP BY i.id
      ORDER BY i.month DESC
    `);
    const result = rows.map(r => ({
      ...r,
      net_owed_to_liftup: +(
        Number(r.total_retail) + Number(r.retail_adj_sum) -
        Number(r.total_commission) - Number(r.comm_adj_sum)
      ).toFixed(2),
    }));
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── SINGLE INVOICE ──────────────────────────────────────────────────────────
app.get('/api/invoices/:month', async (req, res) => {
  try {
    const { rows: inv } = await pool.query(
      'SELECT * FROM invoices WHERE month=$1', [req.params.month]
    );
    if (!inv.length) return res.status(404).json({ error: 'Not found' });
    const id = inv[0].id;
    const { rows: orders } = await pool.query(
      'SELECT * FROM orders WHERE invoice_id=$1 ORDER BY order_date, id', [id]
    );
    const { rows: adjustments } = await pool.query(
      'SELECT * FROM adjustments WHERE invoice_id=$1 ORDER BY id', [id]
    );
    res.json({ ...inv[0], orders, adjustments });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── INVOICE PAYMENT HISTORY ─────────────────────────────────────────────────
app.get('/api/invoices/:month/payments', async (req, res) => {
  try {
    const { rows: inv } = await pool.query(
      'SELECT id FROM invoices WHERE month=$1', [req.params.month]
    );
    if (!inv.length) return res.json({ liftup_invoice: [], commission: [] });
    const invoiceId = inv[0].id;
    const { rows } = await pool.query(`
      SELECT p.payment_type, p.payment_date, p.reference, p.notes,
             pa.amount AS allocated_amount
      FROM payment_allocations pa
      JOIN payments p ON p.id = pa.payment_id
      WHERE pa.invoice_id = $1
      ORDER BY p.payment_date ASC, p.id ASC
    `, [invoiceId]);
    res.json({
      liftup_invoice: rows.filter(r => r.payment_type === 'liftup_invoice'),
      commission:     rows.filter(r => r.payment_type === 'commission'),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── SAVE / UPSERT FULL INVOICE ───────────────────────────────────────────────
app.post('/api/invoices/:month', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { month } = req.params;
    const {
      invoice_number, notes,
      verified, verified_date,
      mfr_invoice_paid, mfr_invoice_paid_date,
      commission_paid, commission_paid_date,
      orders = [], adjustments = [],
    } = req.body;

    // Check before upsert so we know whether to auto-apply credits
    const { rows: preExisting } = await client.query('SELECT id FROM invoices WHERE month=$1', [month]);
    const isFirstSave = preExisting.length === 0;

    // Get current SKUs for commission calculation
    const { rows: skus } = await client.query('SELECT * FROM sku_config WHERE active=TRUE');
    const skuMap = Object.fromEntries(skus.map(s => [s.sku, s]));

    // Enrich orders with calculated commissions
    const enriched = orders.map(o => {
      const s = skuMap[o.sku];
      const comm = s
        ? calcCommission(s, Number(o.sale_price), o.channel)
        : { flat: 0, mkt: 0, amz: 0, total: 0 };
      return { ...o, ...comm };
    });

    const sold   = enriched.filter(o => o.status === 'sold');
    const credit = enriched.filter(o => o.status === 'after');
    const adjSum = adjustments.reduce((s, a) => s + Number(a.amount), 0);

    const totalRetail     = +sold.reduce((s, o) => s + Number(o.sale_price) * o.qty, 0).toFixed(2);
    const totalCommission = +sold.reduce((s, o) => s + o.total * o.qty, 0).toFixed(2);
    const totalCredit     = +credit.reduce((s, o) => s + Number(o.sale_price) * o.qty, 0).toFixed(2);

    // Upsert invoice row
    const { rows: inv } = await client.query(
      `INSERT INTO invoices
         (month, invoice_number, total_retail, total_commission, total_credit,
          verified, verified_date, mfr_invoice_paid, mfr_invoice_paid_date,
          commission_paid, commission_paid_date, notes, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW())
       ON CONFLICT (month) DO UPDATE SET
         invoice_number        = EXCLUDED.invoice_number,
         total_retail          = EXCLUDED.total_retail,
         total_commission      = EXCLUDED.total_commission,
         total_credit          = EXCLUDED.total_credit,
         verified              = EXCLUDED.verified,
         verified_date         = EXCLUDED.verified_date,
         mfr_invoice_paid      = EXCLUDED.mfr_invoice_paid,
         mfr_invoice_paid_date = EXCLUDED.mfr_invoice_paid_date,
         commission_paid       = EXCLUDED.commission_paid,
         commission_paid_date  = EXCLUDED.commission_paid_date,
         notes                 = EXCLUDED.notes,
         updated_at            = NOW()
       RETURNING *`,
      [month, invoice_number || null, totalRetail, totalCommission, totalCredit,
       verified || false, verified_date || null,
       mfr_invoice_paid || false, mfr_invoice_paid_date || null,
       commission_paid || false, commission_paid_date || null,
       notes || null]
    );
    const invoiceId = inv[0].id;

    // Replace all orders for this invoice
    await client.query('DELETE FROM orders WHERE invoice_id=$1', [invoiceId]);
    for (const o of enriched) {
      await client.query(
        `INSERT INTO orders
           (invoice_id, order_no, order_date, sku, qty, channel, sale_price,
            status, note, comm_flat, comm_mkt, comm_amz, comm_total, amazon_order_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [invoiceId, o.order_no || null, o.order_date || null,
         o.sku, o.qty || 1, o.channel, o.sale_price,
         o.status || 'sold', o.note || null,
         o.flat, o.mkt, o.amz, o.total,
         o.amazon_order_id || null]
      );
    }

    // ── Reconcile unmatched pending returns ──────────────────────────────────
    // Runs after orders are (re)inserted so any returns whose amazon_order_id
    // now matches an order row get promoted from 'unmatched' → 'pending'.
    // Also re-links 'pending' returns whose order_id was nulled by the
    // delete+reinsert above (FK is ON DELETE SET NULL).
    await client.query(`
      UPDATE pending_returns pr
      SET order_id   = o.id,
          invoice_id = o.invoice_id,
          status     = 'pending'
      FROM orders o
      WHERE (pr.status = 'unmatched' OR (pr.status = 'pending' AND pr.order_id IS NULL))
        AND pr.amazon_order_id IS NOT NULL
        AND o.amazon_order_id  = pr.amazon_order_id
    `);

    // ── Reset credits that were applied to this invoice ──────────────────────
    // Any credit whose adjustment the user removed will be reset to open.
    // credits with credit_id still in the passed adjustments get re-marked applied below.
    await client.query(`
      UPDATE credits SET status='open', receiving_invoice_id=NULL, applied_at=NULL
      WHERE receiving_invoice_id=$1 AND status='applied'
    `, [invoiceId]);

    // Replace adjustments — preserve credit_id so we can re-link credits
    await client.query('DELETE FROM adjustments WHERE invoice_id=$1', [invoiceId]);
    for (const a of adjustments) {
      await client.query(
        `INSERT INTO adjustments (invoice_id, label, amount, adj_type, credit_id)
         VALUES ($1,$2,$3,$4,$5)`,
        [invoiceId, a.label, a.amount, a.adj_type || 'other', a.credit_id || null]
      );
      if (a.credit_id) {
        await client.query(
          `UPDATE credits SET status='applied', receiving_invoice_id=$1, applied_at=NOW()
           WHERE id=$2 AND status <> 'canceled'`,
          [invoiceId, a.credit_id]
        );
      }
    }

    // ── Auto-generate credits for 'after' orders ─────────────────────────────
    // Remove invoice_save credits regardless of status — if an order flipped from
    // 'after' back to 'before', any applied credit must be undone too.
    // Canceled credits are kept as a permanent reference record: never deleted
    // here, and never regenerated (so a re-save can't resurrect them as open).
    // First clean up adjustment rows on receiving invoices (credit_id FK).
    await client.query(`
      DELETE FROM adjustments
      WHERE credit_id IN (
        SELECT id FROM credits
        WHERE source_invoice_id=$1 AND source='invoice_save' AND status <> 'canceled'
      ) AND invoice_id != $1
    `, [invoiceId]);
    await client.query(
      `DELETE FROM credits WHERE source_invoice_id=$1 AND source='invoice_save' AND status <> 'canceled'`,
      [invoiceId]
    );
    const { rows: canceledRows } = await client.query(
      `SELECT order_no, sku, credit_type FROM credits
       WHERE source_invoice_id=$1 AND source='invoice_save' AND status='canceled' AND order_no IS NOT NULL`,
      [invoiceId]
    );
    const canceledKeys = new Set(canceledRows.map(c => `${c.order_no}|${c.sku}|${c.credit_type}`));
    const isCanceled = (o, type) => o.order_no && canceledKeys.has(`${o.order_no}|${o.sku}|${type}`);
    const afterOrders = enriched.filter(o => o.status === 'after');
    for (const o of afterOrders) {
      const s = skuMap[o.sku];
      const skuName = s ? s.name : o.sku;
      // Retail credit: reduces what we owe LiftUp
      if (!isCanceled(o, 'retail')) {
        await client.query(
          `INSERT INTO credits (source_invoice_id, credit_type, sku, sku_name, amount, source_month, source, order_no)
           VALUES ($1,'retail',$2,$3,$4,$5,'invoice_save',$6)`,
          [invoiceId, o.sku, skuName, +(Number(o.sale_price) * (o.qty || 1)).toFixed(2), month, o.order_no || null]
        );
      }
      // Commission credit: reduces what LiftUp owes us
      if (!isCanceled(o, 'commission')) {
        await client.query(
          `INSERT INTO credits (source_invoice_id, credit_type, sku, sku_name, amount, source_month, source, order_no)
           VALUES ($1,'commission',$2,$3,$4,$5,'invoice_save',$6)`,
          [invoiceId, o.sku, skuName, +(o.total * (o.qty || 1)).toFixed(2), month, o.order_no || null]
        );
      }
    }

    // ── Auto-apply open credits from prior months (first save only) ───────────
    // On subsequent saves the user controls which credits appear via the
    // adjustments they pass — removing one resets it to open (done above).
    // New credits after first save must be applied manually via the Credits page.
    const { rows: openCredits } = await client.query(
      `SELECT * FROM credits WHERE status='open' AND source_month < $1 ORDER BY source_month, id`,
      [month]
    );
    if (isFirstSave) {
      for (const credit of openCredits) {
        const label   = `Credit memo - ${credit.sku_name} (from ${credit.source_month})`;
        const adjType = credit.credit_type === 'commission' ? 'commission_credit' : 'credit';
        await client.query(
          `INSERT INTO adjustments (invoice_id, label, amount, adj_type, credit_id) VALUES ($1,$2,$3,$4,$5)`,
          [invoiceId, label, -Number(credit.amount), adjType, credit.id]
        );
        await client.query(
          `UPDATE credits SET status='applied', receiving_invoice_id=$1, applied_at=NOW() WHERE id=$2`,
          [invoiceId, credit.id]
        );
      }
    }

    await client.query('COMMIT');

    // Return the full saved invoice
    const { rows: finalOrders } = await client.query(
      'SELECT * FROM orders WHERE invoice_id=$1 ORDER BY order_date, id', [invoiceId]
    );
    const { rows: finalAdj } = await client.query(
      'SELECT * FROM adjustments WHERE invoice_id=$1 ORDER BY id', [invoiceId]
    );
    res.json({ ...inv[0], orders: finalOrders, adjustments: finalAdj, applied_credits: isFirstSave ? openCredits : [] });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// ── QUICK STATUS PATCH (no order reload needed) ─────────────────────────────
app.patch('/api/invoices/:month/status', async (req, res) => {
  const fields = ['invoice_number','verified','verified_date',
    'mfr_invoice_paid','mfr_invoice_paid_date',
    'commission_paid','commission_paid_date','notes'];
  const sets = []; const vals = [];
  fields.forEach(f => {
    if (req.body[f] !== undefined) {
      sets.push(`${f}=$${vals.length + 1}`);
      vals.push(req.body[f]);
    }
  });
  if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
  vals.push(req.params.month);
  try {
    const { rows } = await pool.query(
      `UPDATE invoices SET ${sets.join(',')}, updated_at=NOW()
       WHERE month=$${vals.length} RETURNING *`, vals
    );
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE INVOICE ──────────────────────────────────────────────────────────
app.delete('/api/invoices/:month', async (req, res) => {
  try {
    await pool.query('DELETE FROM invoices WHERE month=$1', [req.params.month]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── SHOPIFY SYNC ─────────────────────────────────────────────────────────────
// Carry existing order state (status / note / partial-return splits) onto fresh
// Shopify lines. Shopify always reports lines as 'sold', so without this a
// re-sync would undo returns, warranty/rental flags and notes.
//
// Matched by order_no + sku. Existing rows for a key form a pool of units;
// non-sold rows are consumed first, so a split line (e.g. 1 sold + 1 before)
// comes back as the same split. Any fresh units beyond what existed are 'sold'.
// Price, channel, date and amazon_order_id always come from Shopify.
function carryOverOrderState(freshOrders, existingRows) {
  const pools = {};
  for (const r of existingRows) {
    if (!r.order_no) continue;
    const key = `${r.order_no}|${r.sku}`;
    (pools[key] ||= []).push({ status: r.status || 'sold', note: r.note || '', qty: r.qty || 1 });
  }
  for (const p of Object.values(pools)) {
    p.sort((a, b) => (a.status === 'sold') - (b.status === 'sold')); // non-sold first
  }

  const out = [];
  for (const o of freshOrders) {
    const pool = pools[`${o.order_no}|${o.sku}`];
    let remaining = o.qty || 1;
    if (pool) {
      while (remaining > 0 && pool.length) {
        const r    = pool[0];
        const take = Math.min(r.qty, remaining);
        out.push({ ...o, qty: take, status: r.status, note: r.note });
        remaining -= take;
        r.qty     -= take;
        if (r.qty <= 0) pool.shift();
      }
    }
    if (remaining > 0) out.push({ ...o, qty: remaining });
  }

  // Merge adjacent identical rows produced by the split logic (same line, same state)
  const merged = [];
  for (const o of out) {
    const prev = merged[merged.length - 1];
    if (prev && prev.order_no === o.order_no && prev.sku === o.sku &&
        prev.status === o.status && prev.note === o.note && prev.sale_price === o.sale_price) {
      prev.qty += o.qty;
    } else merged.push({ ...o });
  }
  return merged;
}

// Shared logic: fetch Shopify orders for a month, enrich, and save/upsert invoice
async function syncMonth(month) {
  const store        = process.env.SHOPIFY_STORE;
  const clientId     = process.env.SHOPIFY_CLIENT_ID;
  const clientSecret = process.env.SHOPIFY_CLIENT_SECRET;
  if (!store || !clientId || !clientSecret)
    throw new Error('Shopify not configured — set SHOPIFY_STORE, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET');

  const token = await getAccessToken(store, clientId, clientSecret);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows: skus } = await client.query('SELECT * FROM sku_config WHERE active=TRUE');
    const skuMap = Object.fromEntries(skus.map(s => [s.sku, s]));

    // Fetch fresh orders from Shopify
    const shopifyOrders = await fetchOrdersForMonth(store, token, month);

    // Preserve existing invoice status fields, adjustments and order state if invoice already exists
    const { rows: existing } = await client.query(
      'SELECT * FROM invoices WHERE month=$1', [month]
    );
    const prev = existing[0] || {};

    let adjustments = [];
    let prevOrders  = [];
    if (prev.id) {
      const { rows: prevAdj } = await client.query(
        'SELECT label, amount, adj_type, credit_id FROM adjustments WHERE invoice_id=$1', [prev.id]
      );
      adjustments = prevAdj;
      const { rows } = await client.query(
        'SELECT order_no, sku, qty, status, note FROM orders WHERE invoice_id=$1 ORDER BY id', [prev.id]
      );
      prevOrders = rows;
    }

    const orders = carryOverOrderState(processOrders(shopifyOrders, skuMap), prevOrders);

    // Enrich orders with commissions
    const enriched = orders.map(o => {
      const s = skuMap[o.sku];
      const comm = s
        ? calcCommission(s, Number(o.sale_price), o.channel)
        : { flat: 0, mkt: 0, amz: 0, total: 0 };
      return { ...o, ...comm };
    });

    const sold   = enriched.filter(o => o.status === 'sold');
    const credit = enriched.filter(o => o.status === 'after');
    const adjSum = adjustments.reduce((s, a) => s + Number(a.amount), 0);

    const totalRetail      = +sold.reduce((s, o) => s + Number(o.sale_price) * o.qty, 0).toFixed(2);
    const totalCommission  = +sold.reduce((s, o) => s + o.total * o.qty, 0).toFixed(2);
    const totalCredit      = +credit.reduce((s, o) => s + Number(o.sale_price) * o.qty, 0).toFixed(2);

    const { rows: inv } = await client.query(
      `INSERT INTO invoices
         (month, invoice_number, total_retail, total_commission, total_credit,
          verified, verified_date, mfr_invoice_paid, mfr_invoice_paid_date,
          commission_paid, commission_paid_date, notes, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW())
       ON CONFLICT (month) DO UPDATE SET
         total_retail          = EXCLUDED.total_retail,
         total_commission      = EXCLUDED.total_commission,
         total_credit          = EXCLUDED.total_credit,
         updated_at            = NOW()
       RETURNING *`,
      [month, prev.invoice_number || null, totalRetail, totalCommission, totalCredit,
       prev.verified || false, prev.verified_date || null,
       prev.mfr_invoice_paid || false, prev.mfr_invoice_paid_date || null,
       prev.commission_paid || false, prev.commission_paid_date || null,
       prev.notes || null]
    );
    const invoiceId = inv[0].id;

    await client.query('DELETE FROM orders WHERE invoice_id=$1', [invoiceId]);
    for (const o of enriched) {
      await client.query(
        `INSERT INTO orders
           (invoice_id, order_no, order_date, sku, qty, channel, sale_price,
            status, note, comm_flat, comm_mkt, comm_amz, comm_total, amazon_order_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [invoiceId, o.order_no || null, o.order_date || null,
         o.sku, o.qty || 1, o.channel, o.sale_price,
         o.status || 'sold', o.note || null,
         o.flat, o.mkt, o.amz, o.total,
         o.amazon_order_id || null]
      );
    }

    // ── Reconcile unmatched / orphaned pending returns ───────────────────────
    // Also re-links 'pending' returns whose order_id was nulled by the
    // delete+reinsert above (FK is ON DELETE SET NULL).
    await client.query(`
      UPDATE pending_returns pr
      SET order_id   = o.id,
          invoice_id = o.invoice_id,
          status     = 'pending'
      FROM orders o
      WHERE (pr.status = 'unmatched' OR (pr.status = 'pending' AND pr.order_id IS NULL))
        AND pr.amazon_order_id IS NOT NULL
        AND o.amazon_order_id  = pr.amazon_order_id
    `);

    // Re-insert preserved adjustments (with credit_id so links survive re-sync)
    await client.query('DELETE FROM adjustments WHERE invoice_id=$1', [invoiceId]);
    for (const a of adjustments) {
      await client.query(
        `INSERT INTO adjustments (invoice_id, label, amount, adj_type, credit_id) VALUES ($1,$2,$3,$4,$5)`,
        [invoiceId, a.label, a.amount, a.adj_type || 'other', a.credit_id || null]
      );
    }

    await client.query('COMMIT');

    const { rows: finalOrders } = await client.query(
      'SELECT * FROM orders WHERE invoice_id=$1 ORDER BY order_date, id', [invoiceId]
    );
    const { rows: finalAdj } = await client.query(
      'SELECT * FROM adjustments WHERE invoice_id=$1 ORDER BY id', [invoiceId]
    );
    return { ...inv[0], orders: finalOrders, adjustments: finalAdj };

  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// Manual sync trigger — POST /api/sync/:month
app.post('/api/sync/:month', async (req, res) => {
  try {
    const result = await syncMonth(req.params.month);
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Vercel cron — GET /api/cron/monthly-sync (runs 1st of each month at 08:00 UTC)
// Sequence: sync Shopify → auto-save invoice → send sales report → send commission invoice
app.get('/api/cron/monthly-sync', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const d = new Date();
  d.setMonth(d.getMonth() - 1);
  const month = d.toISOString().slice(0, 7);
  const log   = [];

  try {
    // 1 — Sync Shopify orders into DB
    const syncResult = await syncMonth(month);
    log.push(`synced ${syncResult.orders.length} orders`);

    // 2 — Load invoice + orders (sync already upserted the invoice row)
    const { rows: invRows } = await pool.query('SELECT * FROM invoices WHERE month=$1', [month]);
    if (!invRows.length) throw new Error(`Invoice row not found after sync for ${month}`);
    const invoice = invRows[0];

    const { rows: orders } = await pool.query(
      `SELECT o.*, s.name AS sku_name
       FROM orders o LEFT JOIN sku_config s ON s.sku = o.sku
       WHERE o.invoice_id = $1 ORDER BY o.order_date, o.id`,
      [invoice.id]
    );
    const { rows: adjustments } = await pool.query(
      'SELECT * FROM adjustments WHERE invoice_id=$1 ORDER BY id', [invoice.id]
    );

    // 3 — Generate and send reports (only if LIFTUP_EMAIL is configured)
    const liftupEmail = process.env.LIFTUP_EMAIL;
    const notifyCC    = process.env.OUR_EMAIL;

    if (liftupEmail) {
      const salesReport = await buildSalesReport(invoice, orders, month);
      await sendEmail({
        to:      liftupEmail,
        cc:      notifyCC,
        subject: salesReport.subject,
        html:    salesReport.html,
      });
      log.push('sales report sent');

      const commInvoice = await buildCommissionInvoice(invoice, orders, adjustments, month);
      await sendEmail({
        to:      liftupEmail,
        cc:      notifyCC,
        subject: commInvoice.subject,
        html:    commInvoice.html,
      });
      log.push('commission invoice sent');
    } else {
      log.push('LIFTUP_EMAIL not set — reports generated but not sent');
    }

    console.log(`Cron monthly-sync complete: ${month} — ${log.join(', ')}`);
    res.json({ ok: true, month, orders: syncResult.orders.length, log });
  } catch (e) {
    console.error(`Cron monthly-sync failed: ${month}`, e.message);
    res.status(500).json({ error: e.message, month, log });
  }
});

// ── PAYMENTS ─────────────────────────────────────────────────────────────────
app.get('/api/payments', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT p.*, json_agg(json_build_object(
          'id', pa.id, 'invoice_id', pa.invoice_id, 'amount', pa.amount,
          'month', i.month, 'invoice_number', i.invoice_number
        ) ORDER BY pa.id) FILTER (WHERE pa.id IS NOT NULL) AS allocations
       FROM payments p
       LEFT JOIN payment_allocations pa ON pa.payment_id = p.id
       LEFT JOIN invoices i ON i.id = pa.invoice_id
       WHERE ($1::text IS NULL OR p.payment_type = $1)
       GROUP BY p.id ORDER BY p.payment_date DESC`,
      [req.query.type || null]
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/payments', async (req, res) => {
  const { payment_type, payment_date, amount, reference, notes, allocations = [], payment_id } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const allocTotal = allocations.reduce((s, a) => s + Number(a.amount), 0);
    if (allocTotal > Number(amount) + 0.01) {
      return res.status(400).json({ error: 'Allocated amount exceeds payment total' });
    }

    let pid = payment_id;
    if (pid) {
      // Update existing payment (e.g. one detected via bank email being allocated now)
      await client.query(
        `UPDATE payments SET payment_date=$1, amount=$2, reference=$3, notes=$4 WHERE id=$5`,
        [payment_date, amount, reference || null, notes || null, pid]
      );
    } else {
      const { rows } = await client.query(
        `INSERT INTO payments (payment_type, payment_date, amount, reference, notes, source)
         VALUES ($1,$2,$3,$4,$5,'manual') RETURNING id`,
        [payment_type, payment_date, amount, reference || null, notes || null]
      );
      pid = rows[0].id;
    }

    for (const alloc of allocations) {
      await client.query(
        `INSERT INTO payment_allocations (payment_id, invoice_id, amount)
         VALUES ($1,$2,$3) ON CONFLICT (payment_id, invoice_id) DO UPDATE SET amount=$3`,
        [pid, alloc.invoice_id, alloc.amount]
      );

      const amtCol = payment_type === 'commission' ? 'commission_amount_received' : 'mfr_amount_paid';
      const paidCol = payment_type === 'commission' ? 'commission_paid' : 'mfr_invoice_paid';
      const dateCol = payment_type === 'commission' ? 'commission_paid_date' : 'mfr_invoice_paid_date';

      // Recalculate total received for this invoice across all allocations
      const { rows: sumRows } = await client.query(
        `SELECT COALESCE(SUM(pa.amount),0) AS total_received,
                i.total_retail, i.total_commission,
                COALESCE(SUM(a.amount),0) AS adj_sum
         FROM invoices i
         LEFT JOIN payment_allocations pa ON pa.invoice_id = i.id
           AND (SELECT payment_type FROM payments WHERE id = pa.payment_id) = $2
         LEFT JOIN adjustments a ON a.invoice_id = i.id
         WHERE i.id = $1
         GROUP BY i.id`,
        [alloc.invoice_id, payment_type]
      );
      const s = sumRows[0];
      const totalReceived = Number(s.total_received);
      const threshold = payment_type === 'commission'
        ? Number(s.total_commission)
        : +(Number(s.total_retail) + Number(s.adj_sum) - Number(s.total_commission)).toFixed(2);
      const fullyPaid = totalReceived >= threshold - 0.01;

      await client.query(
        `UPDATE invoices SET ${amtCol}=$1, ${paidCol}=$2,
          ${dateCol}=CASE WHEN $2 THEN COALESCE(${dateCol},$3::date) ELSE ${dateCol} END
         WHERE id=$4`,
        [totalReceived, fullyPaid, payment_date, alloc.invoice_id]
      );
    }

    await client.query('COMMIT');

    const { rows: result } = await pool.query(
      `SELECT p.*, json_agg(json_build_object(
          'id', pa.id, 'invoice_id', pa.invoice_id, 'amount', pa.amount,
          'month', i.month
        ) ORDER BY pa.id) FILTER (WHERE pa.id IS NOT NULL) AS allocations
       FROM payments p
       LEFT JOIN payment_allocations pa ON pa.payment_id = p.id
       LEFT JOIN invoices i ON i.id = pa.invoice_id
       WHERE p.id=$1 GROUP BY p.id`,
      [pid]
    );
    res.status(201).json(result[0]);
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// ── CREDITS ──────────────────────────────────────────────────────────────────
app.post('/api/credits/:id/apply', async (req, res) => {
  const { invoice_month } = req.body;
  if (!invoice_month) return res.status(400).json({ error: 'invoice_month required' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows: [credit] } = await client.query(
      `SELECT * FROM credits WHERE id=$1 AND status='open'`, [req.params.id]
    );
    if (!credit) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Open credit not found' }); }

    const { rows: [invoice] } = await client.query(
      `SELECT id, month FROM invoices WHERE month=$1`, [invoice_month]
    );
    if (!invoice) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Invoice not found for that month' }); }

    const label   = `Credit memo - ${credit.sku_name} (from ${credit.source_month})`;
    const adjType = credit.credit_type === 'commission' ? 'commission_credit' : 'credit';
    await client.query(
      `INSERT INTO adjustments (invoice_id, label, amount, adj_type, credit_id) VALUES ($1,$2,$3,$4,$5)`,
      [invoice.id, label, -Number(credit.amount), adjType, credit.id]
    );
    await client.query(
      `UPDATE credits SET status='applied', receiving_invoice_id=$1, applied_at=NOW() WHERE id=$2`,
      [invoice.id, credit.id]
    );

    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

app.post('/api/credits/send-snapshot', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT c.*, ri.month AS receiving_month
      FROM credits c
      LEFT JOIN invoices ri ON ri.id = c.receiving_invoice_id
      WHERE c.status = 'open'
      ORDER BY c.source_month, c.credit_type, c.id
    `);

    if (!rows.length) return res.status(400).json({ error: 'No open credits to send' });

    const liftupEmail = process.env.LIFTUP_EMAIL;
    const ourEmail    = process.env.OUR_EMAIL;
    if (!liftupEmail) return res.status(500).json({ error: 'LIFTUP_EMAIL not configured' });

    function fmt(n) {
      return '$' + Number(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    }
    function fmtMonth(m) {
      const [y, mo] = m.split('-');
      const names = ['January','February','March','April','May','June',
                     'July','August','September','October','November','December'];
      return `${names[parseInt(mo,10)-1]} ${y}`;
    }

    const totalRetail     = rows.filter(r => r.credit_type === 'retail')    .reduce((s, r) => s + Number(r.amount), 0);
    const totalCommission = rows.filter(r => r.credit_type === 'commission').reduce((s, r) => s + Number(r.amount), 0);
    const sentDate = new Date().toLocaleDateString('en-US', { year:'numeric', month:'long', day:'numeric' });

    const rows_html = rows.map(c => `
      <tr>
        <td style="padding:8px 12px;border-bottom:1px solid #eee;">${fmtMonth(c.source_month)}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #eee;font-size:12px;">${c.order_no || '—'}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #eee;font-size:12px;">${c.sku}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #eee;font-size:12px;color:#555;">${c.sku_name || ''}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #eee;">
          <span style="background:${c.credit_type==='retail'?'#fff3e0':'#e8f5e9'};color:${c.credit_type==='retail'?'#e65100':'#2e7d32'};padding:2px 8px;border-radius:4px;font-size:11px;font-weight:600;">
            ${c.credit_type === 'retail' ? 'Retail' : 'Commission'}
          </span>
        </td>
        <td style="padding:8px 12px;border-bottom:1px solid #eee;text-align:right;font-weight:600;color:#c57800;">${fmt(c.amount)}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #eee;font-size:12px;color:#777;">
          ${c.credit_type==='retail' ? 'Reduces amount owed to LiftUp' : 'Reduces commission owed to us'}
        </td>
      </tr>`).join('');

    const html = `
      <div style="font-family:Arial,sans-serif;max-width:800px;margin:0 auto;color:#1a1a1a;">
        <div style="background:#CC0000;padding:24px 32px;border-radius:6px 6px 0 0;">
          <div style="color:#fff;font-size:22px;font-weight:700;letter-spacing:0.5px;">Open Credit Memo Summary</div>
          <div style="color:rgba(255,255,255,0.85);font-size:13px;margin-top:4px;">As of ${sentDate}</div>
        </div>
        <div style="background:#fff;border:1px solid #e0e0e0;border-top:none;padding:24px 32px;">
          <p style="margin:0 0 20px;font-size:14px;color:#444;">
            The following credit memos are currently open and have not yet been applied to an invoice.
            Retail credits reduce the balance we owe LiftUp; commission credits reduce the commission LiftUp owes us.
          </p>
          <table style="width:100%;border-collapse:collapse;font-size:13px;">
            <thead>
              <tr style="background:#f5f5f5;">
                <th style="padding:10px 12px;text-align:left;font-size:11px;text-transform:uppercase;color:#888;letter-spacing:0.5px;">Source Month</th>
                <th style="padding:10px 12px;text-align:left;font-size:11px;text-transform:uppercase;color:#888;letter-spacing:0.5px;">Order #</th>
                <th style="padding:10px 12px;text-align:left;font-size:11px;text-transform:uppercase;color:#888;letter-spacing:0.5px;">SKU</th>
                <th style="padding:10px 12px;text-align:left;font-size:11px;text-transform:uppercase;color:#888;letter-spacing:0.5px;">Product</th>
                <th style="padding:10px 12px;text-align:left;font-size:11px;text-transform:uppercase;color:#888;letter-spacing:0.5px;">Type</th>
                <th style="padding:10px 12px;text-align:right;font-size:11px;text-transform:uppercase;color:#888;letter-spacing:0.5px;">Amount</th>
                <th style="padding:10px 12px;text-align:left;font-size:11px;text-transform:uppercase;color:#888;letter-spacing:0.5px;">Note</th>
              </tr>
            </thead>
            <tbody>${rows_html}</tbody>
          </table>
          <div style="margin-top:20px;padding:16px;background:#f9f6f1;border-radius:6px;display:flex;gap:40px;">
            ${totalRetail > 0 ? `<div><div style="font-size:11px;text-transform:uppercase;color:#888;letter-spacing:0.5px;">Total Retail Credits</div><div style="font-size:20px;font-weight:700;color:#e65100;margin-top:2px;">${fmt(totalRetail)}</div></div>` : ''}
            ${totalCommission > 0 ? `<div><div style="font-size:11px;text-transform:uppercase;color:#888;letter-spacing:0.5px;">Total Commission Credits</div><div style="font-size:20px;font-weight:700;color:#2e7d32;margin-top:2px;">${fmt(totalCommission)}</div></div>` : ''}
          </div>
        </div>
        <div style="padding:16px 32px;background:#f5f5f5;border:1px solid #e0e0e0;border-top:none;border-radius:0 0 6px 6px;font-size:12px;color:#888;">
          Sent from the LiftUp commission tracking system · ${ourEmail || ''}
        </div>
      </div>`;

    await sendEmail({
      to:      liftupEmail,
      cc:      ourEmail,
      subject: `Open Credit Memo Summary — ${sentDate}`,
      html,
    });

    res.json({ ok: true, count: rows.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Cancel an open credit: keeps the row for reference but it will never be
// applied to any invoice (e.g. a return that happened in the same month as the
// order, so there is nothing to credit). Only open credits can be canceled —
// an applied credit must first be removed from its receiving invoice.
app.post('/api/credits/:id/cancel', async (req, res) => {
  try {
    const reason = (req.body?.reason || '').trim() || null;
    const { rows: [credit] } = await pool.query(
      `UPDATE credits SET status='canceled', canceled_at=NOW(), cancel_reason=$2
       WHERE id=$1 AND status='open' RETURNING *`,
      [req.params.id, reason]
    );
    if (!credit) return res.status(404).json({ error: 'Open credit not found (only open credits can be canceled)' });
    res.json(credit);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Undo a cancel — returns the credit to open.
app.post('/api/credits/:id/restore', async (req, res) => {
  try {
    const { rows: [credit] } = await pool.query(
      `UPDATE credits SET status='open', canceled_at=NULL, cancel_reason=NULL
       WHERE id=$1 AND status='canceled' RETURNING *`,
      [req.params.id]
    );
    if (!credit) return res.status(404).json({ error: 'Canceled credit not found' });
    res.json(credit);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/credits/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [credit] } = await client.query('SELECT * FROM credits WHERE id=$1', [req.params.id]);
    if (!credit) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Credit not found' }); }

    // If applied, remove the adjustment row on the receiving invoice
    if (credit.status === 'applied' && credit.receiving_invoice_id) {
      await client.query(
        `DELETE FROM adjustments WHERE credit_id=$1 AND invoice_id=$2`,
        [credit.id, credit.receiving_invoice_id]
      );
    }
    await client.query('DELETE FROM credits WHERE id=$1', [credit.id]);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

app.get('/api/credits', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT c.*,
        ri.month AS receiving_month
      FROM credits c
      LEFT JOIN invoices ri ON ri.id = c.receiving_invoice_id
      ORDER BY c.source_month DESC, c.id
    `);
    res.json({
      open:     rows.filter(r => r.status === 'open'),
      applied:  rows.filter(r => r.status === 'applied'),
      canceled: rows.filter(r => r.status === 'canceled'),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── SHIPMENTS ─────────────────────────────────────────────────────────────────
app.get('/api/shipments', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM shipments ORDER BY created_at DESC`
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/shipments/:id/retry-sync', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM shipments WHERE id=$1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Shipment not found' });
    const s = rows[0];
    if (!s.tracking_number) return res.status(400).json({ error: 'No tracking number to sync' });

    const sync = await pushShipmentToShopify(s.order_no, splitTracking(s.tracking_number));
    if (!sync.shopify_synced) return res.status(500).json({ error: sync.sync_error });
    res.json({ ok: true, order_no: s.order_no, ...sync });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// shipments.tracking_number holds one or more numbers, comma-separated (multi-box)
const splitTracking = s => (s || '').split(/[\s,]+/).filter(Boolean);

// Tracking replies received before this are recorded on the Shipments page but NOT
// pushed to Shopify, so moving old replies into the folder can't send customers
// "your order shipped" emails for orders delivered long ago. Push those from the
// Shipments page if the order really is still unfulfilled.
const TRACKING_REPLY_AUTO_PUSH_FROM = Date.parse('2026-12-28T00:00:00Z');

// Push tracking number(s) to Shopify as a fulfillment (notifies the customer) and
// record the outcome on the shipments row. Never throws.
async function pushShipmentToShopify(orderNo, numbers) {
  const store        = process.env.SHOPIFY_STORE;
  const clientId     = process.env.SHOPIFY_CLIENT_ID;
  const clientSecret = process.env.SHOPIFY_CLIENT_SECRET;
  if (!store || !clientId || !clientSecret) {
    return { shopify_synced: false, sync_error: 'Shopify env vars not configured' };
  }
  try {
    const token = await getAccessToken(store, clientId, clientSecret);
    const r = await updateShopifyTracking(store, token, orderNo, numbers);
    await pool.query(
      `UPDATE shipments SET shopify_synced=TRUE, shopify_synced_at=NOW(),
         shopify_order_id=COALESCE(shopify_order_id,$1), shopify_sync_error=$2
       WHERE order_no=$3`,
      [r.shopify_order_id, r.warning || null, orderNo]
    );
    return { shopify_synced: true, sync_error: r.warning || null, already_fulfilled: !!r.already_fulfilled };
  } catch (e) {
    await pool.query('UPDATE shipments SET shopify_sync_error=$1 WHERE order_no=$2', [e.message, orderNo]);
    console.error(`Shopify tracking sync failed for ${orderNo}:`, e.message);
    return { shopify_synced: false, sync_error: e.message };
  }
}

// ── EMAIL PROCESSING (shared logic used by the Zoho poll endpoint) ───────────
// forcedType: set when the source folder already says what the email is
// (e.g. the Liftup Tracking folder → 'tracking_reply').
// opts.receivedTime: the email's received time (ms), when known.
async function processEmail(subject, fromAddr, text, html, forcedType = null, opts = {}) {
  const emailType = forcedType || detectEmailType(subject, fromAddr);

  // ── LiftUp invoice email → auto-populate invoice_number ──────────────────
  if (emailType === 'liftup_invoice') {
    const parsed = parseLiftUpInvoiceEmail(text, html, subject);
    if (!parsed || !parsed.billing_month) {
      const reason = !parsed ? 'unparseable' : 'no_billing_month';
      await pool.query(
        `INSERT INTO unmatched_emails (subject, from_addr, text_body, reason) VALUES ($1,$2,$3,$4)`,
        [subject, fromAddr, text, reason]
      );
      return { type: 'unmatched', reason };
    }
    const { rows: inv } = await pool.query(
      `SELECT i.*, COALESCE(SUM(a.amount),0) AS adj_sum
       FROM invoices i LEFT JOIN adjustments a ON a.invoice_id = i.id
       WHERE i.month=$1 GROUP BY i.id`,
      [parsed.billing_month]
    );
    if (!inv.length) {
      await pool.query(
        `INSERT INTO unmatched_emails (subject, from_addr, text_body, reason) VALUES ($1,$2,$3,'no_matching_invoice')`,
        [subject, fromAddr, text]
      );
      return { type: 'unmatched', reason: 'no_matching_invoice' };
    }
    const invoice = inv[0];

    // Fetch orders for line-by-line comparison
    const { rows: orders } = await pool.query(
      `SELECT o.*, s.name AS sku_name
       FROM orders o LEFT JOIN sku_config s ON s.sku = o.sku
       WHERE o.invoice_id = $1`,
      [invoice.id]
    );

    // Compare line items and build discrepancy notes
    const mismatchNotes = compareInvoices(
      orders,
      parsed.line_items || [],
      Number(invoice.total_retail),
      parsed.amount
    );

    const mismatchStr = mismatchNotes.length ? mismatchNotes.join('\n') : null;
    if (parsed.invoice_number) {
      await pool.query(
        `UPDATE invoices SET invoice_number=$1, email_invoice_total=$2,
            email_line_items=$3, mismatch_notes=$4, updated_at=NOW() WHERE id=$5`,
        [parsed.invoice_number, parsed.amount, JSON.stringify(parsed.line_items || []), mismatchStr, invoice.id]
      );
    } else {
      await pool.query(
        `UPDATE invoices SET email_invoice_total=$1,
            email_line_items=$2, mismatch_notes=$3, updated_at=NOW() WHERE id=$4`,
        [parsed.amount, JSON.stringify(parsed.line_items || []), mismatchStr, invoice.id]
      );
    }

    return {
      type:           'liftup_invoice',
      matched_month:  parsed.billing_month,
      invoice_number: parsed.invoice_number,
      discrepancies:  mismatchNotes,
    };
  }

  // ── QB payment receipt → record payment to LiftUp ────────────────────────
  if (emailType === 'qb_payment') {
    const parsed = parseQBPaymentEmail(text, html);
    if (!parsed) {
      await pool.query(
        `INSERT INTO unmatched_emails (subject, from_addr, text_body, reason) VALUES ($1,$2,$3,'no_amount')`,
        [subject, fromAddr, text]
      );
      return { type: 'unmatched', reason: 'no_amount' };
    }
    const { rows: inv } = parsed.reference
      ? await pool.query('SELECT id, month, total_retail, total_commission FROM invoices WHERE invoice_number=$1', [parsed.reference])
      : { rows: [] };

    const { rows: [payment] } = await pool.query(
      `INSERT INTO payments (payment_type, payment_date, amount, reference, source, raw_email_text)
       VALUES ('liftup_invoice',$1,$2,$3,'email',$4) RETURNING id`,
      [parsed.payment_date, parsed.amount, parsed.reference || null, text]
    );

    let fullyPaid = false;
    let matchedMonth = null;

    if (inv.length) {
      const invoice = inv[0];
      matchedMonth  = invoice.month;
      const { rows: adjRows } = await pool.query(
        'SELECT COALESCE(SUM(amount),0) AS adj_sum FROM adjustments WHERE invoice_id=$1', [invoice.id]
      );
      const netOwed = +(Number(invoice.total_retail) + Number(adjRows[0].adj_sum) - Number(invoice.total_commission)).toFixed(2);
      await pool.query(
        `INSERT INTO payment_allocations (payment_id, invoice_id, amount) VALUES ($1,$2,$3)`,
        [payment.id, invoice.id, parsed.amount]
      );
      const { rows: sumRows } = await pool.query(
        `SELECT COALESCE(SUM(pa.amount),0) AS total_paid FROM payment_allocations pa
         JOIN payments p ON p.id = pa.payment_id
         WHERE pa.invoice_id=$1 AND p.payment_type='liftup_invoice'`,
        [invoice.id]
      );
      const totalPaid = Number(sumRows[0].total_paid);
      fullyPaid = totalPaid >= netOwed - 0.01;
      await pool.query(
        `UPDATE invoices SET mfr_amount_paid=$1, mfr_invoice_paid=$2,
          mfr_invoice_paid_date=CASE WHEN $2 THEN COALESCE(mfr_invoice_paid_date,$3::date) ELSE mfr_invoice_paid_date END
         WHERE id=$4`,
        [totalPaid, fullyPaid, parsed.payment_date, invoice.id]
      );
    } else {
      await pool.query(
        `INSERT INTO unmatched_emails (subject, from_addr, text_body, reason) VALUES ($1,$2,$3,'no_matching_invoice')`,
        [subject, fromAddr, text]
      );
    }
    return { type: 'qb_payment', payment_id: payment.id, matched_month: matchedMonth, fully_paid: fullyPaid };
  }

  // ── Bank transfer → create unallocated commission receipt ─────────────────
  if (emailType === 'bank_transfer') {
    const parsed = parseBankTransferEmail(text, html);
    if (!parsed) {
      await pool.query(
        `INSERT INTO unmatched_emails (subject, from_addr, text_body, reason) VALUES ($1,$2,$3,'no_amount')`,
        [subject, fromAddr, text]
      );
      return { type: 'unmatched', reason: 'no_amount' };
    }
    const { rows: [payment] } = await pool.query(
      `INSERT INTO payments (payment_type, payment_date, amount, reference, source, raw_email_text)
       VALUES ('commission',$1,$2,$3,'email',$4) RETURNING id`,
      [parsed.payment_date, parsed.amount, parsed.sender_name || null, text]
    );
    return { type: 'bank_transfer', payment_id: payment.id, amount: parsed.amount, needs_allocation: true };
  }

  // ── Amazon return/refund notification ────────────────────────────────────
  if (emailType === 'amazon_return') {
    const parsed = parseAmazonReturnEmail(text, html, subject);
    if (!parsed) {
      await pool.query(
        `INSERT INTO unmatched_emails (subject, from_addr, text_body, reason) VALUES ($1,$2,$3,'unparseable')`,
        [subject, fromAddr, text]
      );
      return { type: 'unmatched', reason: 'unparseable' };
    }

    // Deduplicate: skip if we already have a pending_return for this Amazon order
    const { rows: existing } = await pool.query(
      `SELECT id FROM pending_returns WHERE amazon_order_id=$1 AND status NOT IN ('dismissed')`,
      [parsed.amazon_order_id]
    );
    if (existing.length) {
      // A later email may carry the return label when the first one didn't
      if (parsed.return_tracking_number) {
        await pool.query(
          `UPDATE pending_returns SET return_carrier=$1, return_tracking_number=$2
           WHERE id=$3 AND return_tracking_number IS NULL`,
          [parsed.return_carrier, parsed.return_tracking_number, existing[0].id]
        );
      }
      return { type: 'duplicate_return', amazon_order_id: parsed.amazon_order_id };
    }

    // Try to match to an order in our DB via amazon_order_id
    const { rows: matched } = await pool.query(
      `SELECT o.id AS order_id, o.invoice_id, i.month
       FROM orders o JOIN invoices i ON i.id = o.invoice_id
       WHERE o.amazon_order_id = $1
       ORDER BY i.month DESC LIMIT 1`,
      [parsed.amazon_order_id]
    );

    const status = matched.length ? 'pending' : 'unmatched';
    const { rows: [ret] } = await pool.query(
      `INSERT INTO pending_returns
         (amazon_order_id, refund_amount, email_subject, email_from, email_body,
          order_id, invoice_id, status, return_carrier, return_tracking_number)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [
        parsed.amazon_order_id, parsed.refund_amount, subject, fromAddr, text,
        matched[0]?.order_id || null, matched[0]?.invoice_id || null, status,
        parsed.return_carrier, parsed.return_tracking_number,
      ]
    );

    return {
      type:            'amazon_return',
      pending_return_id: ret.id,
      amazon_order_id: parsed.amazon_order_id,
      matched:         matched.length > 0,
      invoice_month:   matched[0]?.month || null,
    };
  }

  // ── Shopify new order → create shipment tracking row ─────────────────────
  if (emailType === 'shopify_order') {
    const parsed = parseShopifyOrderEmail(text, html, subject);
    if (!parsed) {
      await pool.query(
        `INSERT INTO unmatched_emails (subject, from_addr, text_body, reason) VALUES ($1,$2,$3,'unparseable')`,
        [subject, fromAddr, text]
      );
      return { type: 'unmatched', reason: 'unparseable' };
    }
    await pool.query(
      `INSERT INTO shipments (order_no, shopify_order_id, order_email_subject)
       VALUES ($1, $2, $3)
       ON CONFLICT (order_no) DO UPDATE
         SET shopify_order_id     = COALESCE(shipments.shopify_order_id, EXCLUDED.shopify_order_id),
             order_email_subject  = EXCLUDED.order_email_subject`,
      [parsed.order_no, parsed.shopify_order_id || null, subject]
    );
    return { type: 'shopify_order', order_no: parsed.order_no };
  }

  // ── UPS shipment → update tracking + push to Shopify ─────────────────────
  if (emailType === 'ups_shipment') {
    const parsed = parseUPSShipmentEmail(text, html, subject);
    if (!parsed) {
      await pool.query(
        `INSERT INTO unmatched_emails (subject, from_addr, text_body, reason) VALUES ($1,$2,$3,'unparseable')`,
        [subject, fromAddr, text]
      );
      return { type: 'unmatched', reason: 'unparseable' };
    }
    if (!parsed.order_no) {
      await pool.query(
        `INSERT INTO unmatched_emails (subject, from_addr, text_body, reason) VALUES ($1,$2,$3,'no_order_ref')`,
        [subject, fromAddr, text]
      );
      return { type: 'unmatched', reason: 'no_order_ref', tracking_number: parsed.tracking_number };
    }

    // Upsert shipment row with tracking info
    await pool.query(
      `INSERT INTO shipments (order_no, tracking_number, shipped_at, tracking_updated_at, shipment_email_subject)
       VALUES ($1, $2, $3, NOW(), $4)
       ON CONFLICT (order_no) DO UPDATE
         SET tracking_number        = EXCLUDED.tracking_number,
             shipped_at             = COALESCE(EXCLUDED.shipped_at, shipments.shipped_at),
             tracking_updated_at    = NOW(),
             shipment_email_subject = EXCLUDED.shipment_email_subject`,
      [parsed.order_no, parsed.tracking_number, parsed.shipped_at || null, subject]
    );

    const sync = await pushShipmentToShopify(parsed.order_no, [parsed.tracking_number]);
    return {
      type:            'ups_shipment',
      order_no:        parsed.order_no,
      tracking_number: parsed.tracking_number,
      shopify_synced:  sync.shopify_synced,
      sync_error:      sync.sync_error,
    };
  }

  // ── LiftUp rep's reply on a Shopify order thread → tracking + push to Shopify ─
  // "RE: [Rize Up Home Care] Order #11479 placed by …" with the UPS tracking
  // number(s) at the top. More reliable than UPS's own emails, which don't always arrive.
  if (emailType === 'tracking_reply') {
    const ourEmail = (process.env.OUR_EMAIL || '').toLowerCase();
    if (ourEmail && fromAddr.toLowerCase().includes(ourEmail)) {
      return { type: 'tracking_reply_ours_skipped' };
    }
    const parsed = parseTrackingReplyEmail(text, html, subject);
    if (!parsed) {
      await pool.query(
        `INSERT INTO unmatched_emails (subject, from_addr, text_body, reason) VALUES ($1,$2,$3,'unparseable')`,
        [subject, fromAddr, text]
      );
      return { type: 'unmatched', reason: 'unparseable' };
    }
    // A question / chatter reply in the order thread — nothing to do
    if (!parsed.tracking_numbers.length) {
      return { type: 'tracking_reply_no_tracking', order_no: parsed.order_no };
    }

    const { rows: [existing] } = await pool.query('SELECT * FROM shipments WHERE order_no=$1', [parsed.order_no]);
    const prev  = splitTracking(existing?.tracking_number);
    const fresh = parsed.tracking_numbers.filter(n => !prev.includes(n));
    if (!fresh.length) return { type: 'tracking_reply_duplicate', order_no: parsed.order_no };
    const all = [...prev, ...fresh];

    await pool.query(
      `INSERT INTO shipments (order_no, tracking_number, shipped_at, tracking_updated_at, shipment_email_subject)
       VALUES ($1, $2, NOW(), NOW(), $3)
       ON CONFLICT (order_no) DO UPDATE
         SET tracking_number        = EXCLUDED.tracking_number,
             shipped_at             = COALESCE(shipments.shipped_at, EXCLUDED.shipped_at),
             tracking_updated_at    = NOW(),
             shipment_email_subject = EXCLUDED.shipment_email_subject`,
      [parsed.order_no, all.join(', '), subject]
    );

    // Already fulfilled from an earlier email: don't create a second fulfillment —
    // a later number may be a correction or a separate shipment. Flag it instead.
    if (existing?.shopify_synced) {
      const note = `New tracking ${fresh.join(', ')} received after the order was already fulfilled in Shopify — check whether it's a correction or a second shipment`;
      await pool.query('UPDATE shipments SET shopify_sync_error=$1 WHERE order_no=$2', [note, parsed.order_no]);
      return { type: 'tracking_reply_after_fulfillment', order_no: parsed.order_no, tracking_numbers: all };
    }

    if (opts.receivedTime && opts.receivedTime < TRACKING_REPLY_AUTO_PUSH_FROM) {
      return { type: 'tracking_reply_recorded_only', order_no: parsed.order_no, tracking_numbers: all };
    }

    const sync = await pushShipmentToShopify(parsed.order_no, all);
    return {
      type:             'tracking_reply',
      order_no:         parsed.order_no,
      tracking_numbers: all,
      shopify_synced:   sync.shopify_synced,
      sync_error:       sync.sync_error,
    };
  }

  // ── Unknown — store for manual review ────────────────────────────────────
  await pool.query(
    `INSERT INTO unmatched_emails (subject, from_addr, text_body, reason) VALUES ($1,$2,$3,'unknown_type')`,
    [subject, fromAddr, text]
  );
  return { type: 'unmatched', reason: 'unknown_type' };
}

// ── ZOHO MAIL POLL ─────────────────────────────────────────────────────────────
// Triggered by Vercel cron (GET with CRON_SECRET) or manually from the Dashboard.
// Fetches all unread emails from Zoho, processes each, marks as read.
app.get('/api/email/poll', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.authorization !== `Bearer ${secret}` && req.query.token !== secret) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  // Every poll response also refreshes live carrier status for open returns
  const send = async body => {
    body.return_tracking = await refreshReturnTracking().catch(e => ({ error: e.message }));
    res.json(body);
  };

  try {
    // Poll specific folders if configured; fall back to full-inbox search
    const invoiceFolderId  = process.env.ZOHO_INVOICE_FOLDER_ID;
    const paymentFolderId  = process.env.ZOHO_PAYMENT_FOLDER_ID;
    const creditFolderId   = process.env.ZOHO_CREDIT_FOLDER_ID;
    const returnsFolderId  = process.env.ZOHO_AMAZON_RETURNS_FOLDER_ID;
    const ordersFolderId   = process.env.ZOHO_ORDERS_FOLDER_ID;
    const shipmentsFolderId= process.env.ZOHO_SHIPMENTS_FOLDER_ID;
    const trackingFolderId = process.env.ZOHO_TRACKING_FOLDER_ID;  // LiftUp rep's tracking replies

    let messages;
    if (invoiceFolderId || paymentFolderId) {
      const results = await Promise.allSettled([
        invoiceFolderId   ? fetchFolderMessages(invoiceFolderId,   50) : Promise.resolve([]),
        paymentFolderId   ? fetchFolderMessages(paymentFolderId,   50) : Promise.resolve([]),
        creditFolderId    ? fetchFolderMessages(creditFolderId,    50) : Promise.resolve([]),
        returnsFolderId   ? fetchFolderMessages(returnsFolderId,   50) : Promise.resolve([]),
        ordersFolderId    ? fetchFolderMessages(ordersFolderId,    50) : Promise.resolve([]),
        shipmentsFolderId ? fetchFolderMessages(shipmentsFolderId, 50) : Promise.resolve([]),
        trackingFolderId  ? fetchFolderMessages(trackingFolderId,  50) : Promise.resolve([]),
      ]);
      messages = results.flatMap(r => {
        if (r.status === 'rejected') { console.error('Folder fetch error:', r.reason?.message); return []; }
        return r.value;
      });
    } else {
      messages = await fetchUnreadMessages(50);
    }

    if (!messages.length) return send({ ok: true, processed: 0, summary: [], results: [] });

    // Filter out already-processed messages
    const ids = messages.map(m => m.messageId);
    const { rows: seen } = await pool.query(
      'SELECT message_id FROM processed_emails WHERE message_id = ANY($1)', [ids]
    );
    const seenSet = new Set(seen.map(r => r.message_id));
    const allNewMsgs = messages.filter(m => !seenSet.has(String(m.messageId)));

    // For the orders/shipments folders, silently mark any historical emails as processed
    // without running them through processEmail (they're already handled in Shopify).
    const SHIPMENTS_LAUNCH_MS = new Date('2026-07-02T00:00:00Z').getTime();
    const historicalSkip = [];
    const newMsgs = allNewMsgs.filter(m => {
      const isNewFolder = m.folderId === ordersFolderId || m.folderId === shipmentsFolderId;
      if (isNewFolder && Number(m.receivedTime || 0) < SHIPMENTS_LAUNCH_MS) {
        historicalSkip.push(m);
        return false;
      }
      return true;
    });
    for (const msg of historicalSkip) {
      await pool.query(
        `INSERT INTO processed_emails (message_id) VALUES ($1) ON CONFLICT DO NOTHING`,
        [String(msg.messageId)]
      );
    }

    if (!newMsgs.length) return send({ ok: true, processed: 0, summary: ['all messages already processed'], results: [] });

    const results    = [];
    const toMarkRead = [];

    for (const msg of newMsgs) {
      try {
        const { text, html } = await fetchMessageContent(msg.folderId, msg.messageId);
        const forcedType = trackingFolderId && msg.folderId === trackingFolderId ? 'tracking_reply' : null;
        const result = await processEmail(msg.subject || '', msg.fromAddress || '', text, html, forcedType,
          { receivedTime: Number(msg.receivedTime) || null });
        results.push({ messageId: msg.messageId, subject: msg.subject, ...result });
        toMarkRead.push(msg.messageId);
      } catch (e) {
        console.error(`Failed to process message ${msg.messageId}:`, e.message);
        results.push({ messageId: msg.messageId, subject: msg.subject, type: 'error', error: e.message });
      }
      // Record as processed regardless of outcome so we don't retry endlessly
      await pool.query(
        'INSERT INTO processed_emails (message_id) VALUES ($1) ON CONFLICT DO NOTHING',
        [String(msg.messageId)]
      );
    }

    if (toMarkRead.length) await markAsRead(toMarkRead);

    const counts = results.reduce((acc, r) => {
      acc[r.type] = (acc[r.type] || 0) + 1;
      return acc;
    }, {});
    const summary = Object.entries(counts).map(([type, n]) => `${n} ${type.replace(/_/g, ' ')}`);
    console.log(`Email poll complete: ${results.length} messages — ${summary.join(', ')}`);

    await send({ ok: true, processed: results.length, summary, results });
  } catch (e) {
    console.error('Email poll error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── UNMATCHED EMAILS ──────────────────────────────────────────────────────────
app.get('/api/email/unmatched', async (_, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, received_at, subject, from_addr, reason FROM unmatched_emails
       WHERE resolved=FALSE ORDER BY received_at DESC`
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/email/unmatched/:id/resolve', async (req, res) => {
  try {
    await pool.query('UPDATE unmatched_emails SET resolved=TRUE WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Re-attempt processing of a stored unmatched email using the current parser logic.
app.post('/api/email/unmatched/:id/reprocess', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT * FROM unmatched_emails WHERE id=$1', [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    const em = rows[0];
    const result = await processEmail(em.subject || '', em.from_addr || '', em.text_body || '', '');
    if (result.type !== 'unmatched') {
      await pool.query('UPDATE unmatched_emails SET resolved=TRUE WHERE id=$1', [em.id]);
    }
    res.json({ ok: true, result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PENDING RETURNS ───────────────────────────────────────────────────────────

// List all pending/unmatched returns with order + invoice details
app.get('/api/returns/pending', async (_, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT pr.id, pr.amazon_order_id, pr.refund_amount, pr.status,
              pr.received_at, pr.email_subject,
              pr.return_carrier, pr.return_tracking_number,
              pr.tracking_status, pr.tracking_status_text, pr.tracking_last_event_at,
              pr.tracking_delivered_at, pr.tracking_checked_at, pr.tracking_error,
              o.order_no, o.sku, o.qty, o.sale_price, o.comm_total, o.status AS order_status,
              s.name AS sku_name,
              i.month AS invoice_month
       FROM pending_returns pr
       LEFT JOIN orders o      ON o.id  = pr.order_id
       LEFT JOIN sku_config s  ON s.sku = o.sku
       LEFT JOIN invoices i    ON i.id  = pr.invoice_id
       WHERE pr.status IN ('pending','unmatched')
       ORDER BY pr.received_at DESC`
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Refresh live carrier status for every open return that has a UPS return label.
// Delivered is terminal, so those rows are not re-checked. No-op without UPS creds.
async function refreshReturnTracking() {
  if (!isUpsConfigured()) return { configured: false, checked: 0 };
  const { rows } = await pool.query(
    `SELECT id, return_tracking_number FROM pending_returns
     WHERE status IN ('pending','unmatched')
       AND return_tracking_number IS NOT NULL
       AND upper(coalesce(return_carrier, 'UPS')) = 'UPS'
       AND tracking_status IS DISTINCT FROM 'delivered'`
  );
  let checked = 0, errors = 0;
  for (const r of rows) {
    try {
      const t = await trackUpsPackage(r.return_tracking_number);
      await pool.query(
        `UPDATE pending_returns
         SET tracking_status=$1, tracking_status_text=$2, tracking_last_event_at=$3,
             tracking_delivered_at=$4, tracking_checked_at=NOW(), tracking_error=NULL
         WHERE id=$5`,
        [t.status, [t.description, t.location].filter(Boolean).join(' — ') || null,
         t.last_event_at, t.delivered_at, r.id]
      );
      checked++;
    } catch (e) {
      errors++;
      await pool.query(
        'UPDATE pending_returns SET tracking_checked_at=NOW(), tracking_error=$1 WHERE id=$2',
        [e.message, r.id]
      );
    }
  }
  return { configured: true, checked, errors };
}

app.post('/api/returns/refresh-tracking', async (_, res) => {
  try {
    res.json(await refreshReturnTracking());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// All order lines belonging to the same Amazon order as a return (same invoice,
// same amazon_order_id — falls back to order_no when amazon_order_id is missing).
// One Amazon order can hold several SKUs, e.g. a Raizer + carry case.
// Only 'sold' lines are returnable — lines already marked before/after would double-credit.
async function getReturnLines(db, ret) {
  if (!ret.order_id) return [];
  const { rows: [linked] } = await db.query('SELECT * FROM orders WHERE id=$1', [ret.order_id]);
  if (!linked) return [];
  const { rows } = await db.query(
    `SELECT o.id, o.order_no, o.sku, o.qty, o.sale_price, o.comm_total, o.status, o.invoice_id,
            s.name AS sku_name
     FROM orders o LEFT JOIN sku_config s ON s.sku = o.sku
     WHERE o.invoice_id = $1
       AND o.status = 'sold'
       AND ( (o.amazon_order_id IS NOT NULL AND o.amazon_order_id = $2)
          OR (o.order_no IS NOT NULL AND o.order_no = $3) )
     ORDER BY o.id`,
    [linked.invoice_id, ret.amazon_order_id || linked.amazon_order_id, linked.order_no]
  );
  return rows;
}

app.get('/api/returns/:id/lines', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM pending_returns WHERE id=$1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(await getReturnLines(pool, rows[0]));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Process a return from the pending_returns queue.
//
// `lines: [{ order_id, qty }]` selects which order lines / how many units came
// back. Omit it for a full return (every line of the Amazon order, full qty).
//
// 'after'  — return happened after the invoice was already sent to LiftUp.
//            The original sale stands; invoice totals are NOT touched.
//            By default, both a retail credit (LiftUp owes us back) and a
//            commission credit (we owe LiftUp back) are created. Pass
//            `credit_types: ['retail']` or `['commission']` to create only
//            one side — e.g. when LiftUp invoiced us for the sale but we
//            never invoiced them commission on it, so there's nothing on
//            the commission side to credit back.
//
// 'before' — return happened before billing; item should never have been invoiced.
//            Order status set to 'before' (excluded from totals); invoice totals
//            recalculated. Retail + commission credits are still created, but
//            already status='canceled' — a reference record of the return that
//            is never applied to any invoice. A partially returned line is split
//            into a kept row ('sold') and a returned row ('before').
app.post('/api/returns/:id/process', async (req, res) => {
  const { disposition, note, credit_types, lines } = req.body;
  if (!['before', 'after'].includes(disposition)) {
    return res.status(400).json({ error: 'disposition must be before or after' });
  }
  const creditTypes = Array.isArray(credit_types) && credit_types.length
    ? credit_types.filter(t => ['retail', 'commission'].includes(t))
    : ['retail', 'commission'];

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows } = await client.query('SELECT * FROM pending_returns WHERE id=$1', [req.params.id]);
    if (!rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Not found' }); }
    const ret = rows[0];
    if (!ret.order_id) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'No matching order on record — update amazon_order_id manually first' }); }

    const available = await getReturnLines(client, ret);
    if (!available.length) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'No sold order lines left to return on this order' }); }
    const invoiceId = available[0].invoice_id;
    const { rows: [inv] } = await client.query('SELECT month FROM invoices WHERE id=$1', [invoiceId]);

    // Resolve the selection: default = full return of every line.
    let selected;
    if (Array.isArray(lines)) {
      const byId = Object.fromEntries(available.map(l => [l.id, l]));
      selected = [];
      for (const l of lines) {
        const line = byId[Number(l.order_id)];
        const qty  = Number(l.qty);
        if (!line) { await client.query('ROLLBACK'); return res.status(400).json({ error: `Order line ${l.order_id} is not part of this return` }); }
        if (!Number.isInteger(qty) || qty < 1 || qty > (line.qty || 1)) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: `Invalid quantity ${l.qty} for ${line.sku_name || line.sku} (max ${line.qty || 1})` });
        }
        selected.push({ line, qty });
      }
      if (!selected.length) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Select at least one returned item' }); }
    } else {
      selected = available.map(line => ({ line, qty: line.qty || 1 }));
    }

    // 'after'  → open credits for the selected credit_types (invoice already sent;
    //             original sale stands, totals unchanged).
    // 'before' → both credits, created already canceled, purely as a record.
    const isBefore = disposition === 'before';
    const types    = isBefore ? ['retail', 'commission'] : creditTypes;
    for (const { line, qty } of selected) {
      const amounts = {
        retail:     +(Number(line.sale_price) * qty).toFixed(2),
        commission: +(Number(line.comm_total) * qty).toFixed(2),
      };
      for (const type of types) {
        await client.query(
          `INSERT INTO credits (source_invoice_id, credit_type, sku, sku_name, amount, source_month, source, order_no,
                                status, canceled_at, cancel_reason)
           VALUES ($1,$2,$3,$4,$5,$6,'return_processed',$7,$8,$9,$10)`,
          [invoiceId, type, line.sku, line.sku_name || line.sku, amounts[type], inv.month, line.order_no || null,
           isBefore ? 'canceled' : 'open',
           isBefore ? new Date() : null,
           isBefore ? 'Returned before invoice' : null]
        );
      }
    }

    if (isBefore) {
      // Return before billing — exclude returned units from invoice totals
      // (credits were logged as canceled above). Partial line → split the row.
      for (const { line, qty } of selected) {
        if (qty >= (line.qty || 1)) {
          await client.query(`UPDATE orders SET status='before' WHERE id=$1`, [line.id]);
        } else {
          await client.query('UPDATE orders SET qty = qty - $1 WHERE id=$2', [qty, line.id]);
          await client.query(
            `INSERT INTO orders
               (invoice_id, order_no, order_date, sku, qty, channel, sale_price,
                status, note, comm_flat, comm_mkt, comm_amz, comm_total, amazon_order_id)
             SELECT invoice_id, order_no, order_date, sku, $1, channel, sale_price,
                    'before', 'Partial return', comm_flat, comm_mkt, comm_amz, comm_total, amazon_order_id
             FROM orders WHERE id=$2`,
            [qty, line.id]
          );
        }
      }

      const { rows: allOrders } = await client.query(
        'SELECT status, sale_price, comm_total, qty FROM orders WHERE invoice_id=$1',
        [invoiceId]
      );
      const sold = allOrders.filter(o => o.status === 'sold');
      const totalRetail     = +sold.reduce((s, o) => s + Number(o.sale_price) * (o.qty||1), 0).toFixed(2);
      const totalCommission = +sold.reduce((s, o) => s + Number(o.comm_total) * (o.qty||1), 0).toFixed(2);
      // Same formula as invoice save: credit total = retail value of 'after' orders
      const totalCredit     = +allOrders.filter(o => o.status === 'after')
        .reduce((s, o) => s + Number(o.sale_price) * (o.qty||1), 0).toFixed(2);
      await client.query(
        `UPDATE invoices SET total_retail=$1, total_commission=$2, total_credit=$3, updated_at=NOW() WHERE id=$4`,
        [totalRetail, totalCommission, totalCredit, invoiceId]
      );
    }

    // Mark return as processed, recording exactly which units came back
    const summary = 'Returned: ' + selected.map(({ line, qty }) => `${line.sku_name || line.sku} ×${qty}`).join(', ');
    await client.query(
      `UPDATE pending_returns SET status='processed', disposition=$1, processed_at=NOW(), notes=$2
       WHERE id=$3`,
      [disposition, note ? `${summary}\n${note}` : summary, ret.id]
    );

    await client.query('COMMIT');
    res.json({ ok: true, disposition });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// Dismiss a pending return without taking action
app.post('/api/returns/:id/dismiss', async (req, res) => {
  try {
    await pool.query(
      `UPDATE pending_returns SET status='dismissed', processed_at=NOW() WHERE id=$1`,
      [req.params.id]
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Vercel cron — GET /api/cron/blog-post (runs every Monday at 10:00 UTC)
app.get('/api/cron/blog-post', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    const forceIndex = req.query.topic !== undefined ? parseInt(req.query.topic, 10) : null;
    const result = await runBlogPost(pool, forceIndex);
    res.json(result);
  } catch (e) {
    console.error('[blog-cron] error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

if (require.main === module) {
  const PORT = process.env.PORT || 3001;
  app.listen(PORT, () => console.log(`🚀  Liftup API on :${PORT}`));
}

module.exports = app;
