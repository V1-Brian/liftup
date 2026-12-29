# LiftUp — Claude Context

## Terminology
- **LiftUp** = the manufacturer / client (makes the products, pays us commission)
- **We / the service provider** = the company this app is built for (earns commissions as sales rep)
- Financial flow: LiftUp invoices us for retail sales → we invoice LiftUp for our commission → we pay LiftUp → LiftUp pays us commission separately
- **In practice we pay LiftUp the full retail amount** (payment records match `total_retail` exactly, e.g. Apr 2026: $7,820 retail / $7,820 paid) and LiftUp pays the full commission back separately. Some older code still treats "paid to LiftUp" as retail − commission — see Known issues.
- Always use "LiftUp" (not "manufacturer") in UI labels and documentation

## What this app is
Sales commission tracking app. Tracks monthly invoices, orders, SKU configs, and commission calculations across Shopify and Amazon channels. Manages the full billing cycle: Shopify sync → invoice generation → credit memos → payment tracking → email-driven automation. Also tracks real-time order shipments: new Shopify orders and UPS tracking numbers are captured from email (primarily the LiftUp rep's replies on Shopify order threads) and synced back to Shopify as fulfillments.

## Stack
- **Frontend**: React 18 + Vite, React Router v6. Lives in `frontend/`.
- **Backend**: Node.js + Express, PostgreSQL via `pg`. Lives in `backend/`.
- **Hosting**: Vercel (both frontend and backend as a monorepo)
- **Database**: Render PostgreSQL (free tier — verify upgrade status)

## Infrastructure

### GitHub
- Repo: https://github.com/V1-Brian/liftup
- Account: V1-Brian

### Vercel
- Project: `v1-ventures/liftup`
- Dashboard: https://vercel.com/v1-ventures/liftup
- Production alias: https://liftup-three.vercel.app
- All env vars set in Vercel (Production + Preview):
  `DATABASE_URL`, `NODE_ENV`, `SHOPIFY_STORE`, `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`,
  `CRON_SECRET`, `LIFTUP_EMAIL`, `OUR_EMAIL`,
  `ZOHO_CLIENT_ID`, `ZOHO_CLIENT_SECRET`, `ZOHO_REFRESH_TOKEN`, `ZOHO_ACCOUNT_ID`, `ZOHO_REGION`,
  `ZOHO_INVOICE_FOLDER_ID`, `ZOHO_PAYMENT_FOLDER_ID`, `ZOHO_CREDIT_FOLDER_ID`,
  `ZOHO_AMAZON_RETURNS_FOLDER_ID`, `ZOHO_ORDERS_FOLDER_ID`, `ZOHO_SHIPMENTS_FOLDER_ID`,
  `ZOHO_TRACKING_FOLDER_ID` (LiftUp rep's tracking replies — see "Shipments + tracking replies")
- **Also set** (blog module): `ANTHROPIC_API_KEY`, `SHOPIFY_BLOG_ID_HOME_CARE`, `SHOPIFY_BLOG_ID_PROFESSIONAL_CARE`, `SHOPIFY_BLOG_ID_BUYERSGUIDE`
- **Optional** (live return tracking): `UPS_CLIENT_ID`, `UPS_CLIENT_SECRET` — UPS developer app (developer.ups.com) with the Tracking product. Without them, return tracking numbers still show as links but no live status is fetched. **Set 2026-12-28**; first real refresh checked 7 returns with 0 errors.
- Known values for reference:
  - `LIFTUP_EMAIL` = `cyo@liftup.us`
  - `OUR_EMAIL` = `info@rizeup.care` (Zoho sender; also CCed on all outbound reports)
  - `ZOHO_CLIENT_ID` = `1000.J3YLNWJX3B3X3O359GNNDYI2ZWU7NX`
  - `ZOHO_CLIENT_SECRET` = `e22f7f89ea5980f797d2e86543c082841804ff18f1`
  - `ZOHO_REFRESH_TOKEN` = `1000.1211d3194ec70a33e04e5a445cff1ffe.84b93dd1aa9b59840f7df6416d4bf1b0`
  - `ZOHO_ACCOUNT_ID` = `7267523000000008002`
  - `ZOHO_REGION` = `com`
  - `ZOHO_INVOICE_FOLDER_ID` = `7267523000000148012`
  - `ZOHO_PAYMENT_FOLDER_ID` = `7267523000000264033`
  - `ZOHO_CREDIT_FOLDER_ID` = `7267523000000318023`
  - `ZOHO_AMAZON_RETURNS_FOLDER_ID` = `7267523000000422018`
- **Note**: when setting env vars via CLI, always use `printf '...' | vercel env add` — never `echo` (adds a trailing newline that breaks Zoho token refresh)
- **Deploys automatically on push to `master`** (Vercel Git integration; live ~30s after push). Manual alternative: `vercel --prod` from repo root (Vercel CLI must be logged in to `v1-ventures` scope)
- If CLI loses project link: `vercel link --project liftup --scope v1-ventures --yes`

### Render (Database)
- Instance: `liftup-db` (PostgreSQL 16)
- Dashboard: https://dashboard.render.com/d/dpg-d7f908n7f7vs739rfh30-a
- External connection string:
  `postgresql://liftup_user:g0z2pq31zdbRrJTkfnAHTCdfCJ7JSmNN@dpg-d7f908n7f7vs739rfh30-a.oregon-postgres.render.com:5432/liftup_31bl`
- API key for Render: `rnd_vnnVng4enQhOvIugY8647CtgVAAf`

## Vercel deployment architecture
- `vercel.json` at root builds the Vite frontend and routes all `/api/*` and `/health` requests to `api/index.js` as a serverless function
- `api/index.js` is a thin wrapper: `module.exports = require('../backend/index')`
- `backend/index.js` exports the Express app and only calls `app.listen()` when run directly (local dev)
- Root `package.json` holds the backend dependencies so Vercel can resolve them for the serverless function
- Frontend uses relative API URLs (`VITE_API_URL` defaults to `''`), so no env var needed on Vercel for the frontend

## Shopify API scopes
The Shopify custom app requires these Admin API scopes:
- `read_orders` — order lookup for sync and shipment matching
- `read_merchant_managed_fulfillment_orders` — fetch open fulfillment orders (required by new fulfillments API)
- `write_merchant_managed_fulfillment_orders` — create fulfillments with tracking
- `write_content` — blog post publishing

**Note**: `read_fulfillments` / `write_fulfillments` are for the deprecated legacy API and are NOT sufficient for the current fulfillment flow.

## Local dev
```bash
# Backend
cd backend && npm install
cp .env.example .env   # fill in DATABASE_URL + Zoho vars once obtained
npm run dev            # runs on :3001

# Frontend
cd frontend && npm install
npm run dev            # runs on :5173, proxies /api to :3001
```

---

## Database schema

### Initial schema (schema.sql — already applied)
- `sku_config` — 11 seeded SKUs, commission rates per channel
- `invoices` — one row per month, totals + payment status booleans
- `orders` — line items per invoice with comm_flat/mkt/amz/total
- `adjustments` — manual line item adjustments per invoice

### Migration v2 (migrate_v2.sql — applied 2026-04-27)
New columns on `invoices`:
- `mfr_amount_paid NUMERIC(12,2)` — cumulative amount paid to LiftUp
- `commission_amount_received NUMERIC(12,2)` — cumulative commission received from LiftUp

New tables:
- `payments` — records a payment event; `payment_type`: `'liftup_invoice'` (we pay LiftUp) or `'commission'` (LiftUp pays us); `source`: `'manual'` or `'email'`
- `payment_allocations` — links a payment to one or more invoices with the amount applied to each
- `credits` — auto-generated when an order has status `'after'`; `credit_type`: `'retail'` (reduces what we owe LiftUp) or `'commission'` (reduces what LiftUp owes us); `status`: `'open'` or `'applied'`
- `unmatched_emails` — inbound emails that could not be auto-matched; surfaced on Dashboard as a warning badge

### Migration v3 (migrate_v3.sql — applied 2026-04-29)
New columns on `invoices`:
- `email_invoice_total NUMERIC(12,2)` — total parsed from LiftUp's incoming invoice email
- `email_line_items JSONB` — parsed line items array from their invoice email
- `mismatch_notes TEXT` — human-readable discrepancy notes; null = no issues found

### Migration v4 (migrate_v4.sql — applied 2026-05-05)
New table:
- `processed_emails` — tracks message IDs already processed by the poll; prevents reprocessing when emails are re-read or folder-fetched without unread filter

### Migration blog (migrate_blog.js — applied 2026-05-05)
New table:
- `blog_posts_log` — tracks weekly auto-generated blog posts; prevents topic repeats

### Migration v5 (migrate_v5.js — applied 2026-07-01)
New column on `orders`:
- `amazon_order_id VARCHAR(40)` — Amazon Order ID for MCF orders (e.g. `113-XXXXXXX-XXXXXXX`); populated automatically during Shopify sync from `order.note_attributes`; used to match Amazon "Refund Initiated" emails to orders. Only populated on orders synced/re-saved after this migration shipped — earlier invoices (March–May 2026) largely predate it and need a re-sync to backfill. As of 2026-07-10, `extractAmazonOrderId()` runs regardless of detected sales channel (previously gated behind `channel === 'Amazon'`, which would have silently skipped a Shopify-storefront order fulfilled via Amazon MCF).

**Auto-reconciliation**: both the invoice save (`POST /api/invoices/:month`) and Shopify sync (`POST /api/sync/:month`) run a reconciliation UPDATE after inserting orders. Any `pending_returns` rows with `status='unmatched'` whose `amazon_order_id` now matches a newly written order are automatically promoted to `status='pending'`. The same UPDATE also re-links `status='pending'` rows whose `order_id` was nulled by the orders delete+reinsert (FK is `ON DELETE SET NULL`) — before 2026-12-01 these were skipped, leaving the Dashboard showing "No matching order found" and making the return unprocessable. So re-syncing or re-saving the relevant month's invoice is sufficient to auto-link a previously unmatched return — no manual DB update needed.

### Migration v6 (migrate_v6.js — applied 2026-07-01)
New table:
- `pending_returns` — one row per Amazon refund notification email; `status`: `'pending'` (matched to order), `'unmatched'` (no order found), `'processed'` (user confirmed), `'dismissed'`; `disposition`: `'before'` or `'after'` set on process
- FKs use `ON DELETE SET NULL` — invoice save deletes+reinserts orders, so `order_id` becomes NULL on re-save (acceptable for processed returns)

### Migration v6b — credits source column (applied 2026-07-02, run manually in TablePlus)
New column on `credits`:
- `source VARCHAR(20) NOT NULL DEFAULT 'invoice_save'` — distinguishes credits created by invoice save UI (`'invoice_save'`) from credits created by the returns flow (`'return_processed'`). Invoice save only deletes `source='invoice_save'` credits, so return-processed credits survive re-saves.

SQL: `ALTER TABLE credits ADD COLUMN IF NOT EXISTS source VARCHAR(20) NOT NULL DEFAULT 'invoice_save';`

### Migration v7 (migrate_v7.js — applied 2026-07-02)
New table:
- `shipments` — one row per Shopify order; tracks order_no, tracking_number, carrier, shipped_at, shopify_synced status; unique on order_no. Populated from email polling (Liftup Orders + Liftup Shipments Zoho folders). Completely independent from the invoicing tables — no FK to orders or invoices.

Run: `DATABASE_URL="..." node backend/migrate_v7.js`

### Migration v8 (migrate_v8.js — applied 2026-07-10)
New column on `credits`:
- `order_no VARCHAR(60)` — denormalized snapshot of the originating order's Shopify order number (like `sku_name`, not an FK — orders are deleted+reinserted on every invoice save, so an FK would go stale). Populated by both credit-creation paths (invoice save + returns flow); displayed on the Credits page so open/applied credits can be matched back to a specific order.

Run: `DATABASE_URL="..." node backend/migrate_v8.js`

### Migration v10 (migrate_v10.js — applied 2026-11-03)
New columns on `credits`, supporting a third status `'canceled'`:
- `canceled_at TIMESTAMPTZ` — when the credit was canceled
- `cancel_reason TEXT` — free-text reason (e.g. "Returned before invoice")

Run: `DATABASE_URL="..." node backend/migrate_v10.js`

### Migration v11 (migrate_v11.js — applied 2026-12-16; backfilled tracking on 52 of 53 stored returns)
New columns on `pending_returns` (return shipment tracking):
- `return_carrier VARCHAR(20)`, `return_tracking_number VARCHAR(40)` — parsed from the Amazon "Return authorization notification" email (`Return Shipping Carrier: UPS Tracking ID: 1Z…`). The migration backfills both from the stored `email_body`.
- `tracking_status VARCHAR(20)` — `'label_created'` | `'in_transit'` | `'delivered'` | `'exception'` | `'not_found'`; null = never checked
- `tracking_status_text`, `tracking_last_event_at`, `tracking_delivered_at`, `tracking_checked_at`, `tracking_error`

Run: `DATABASE_URL="..." node backend/migrate_v11.js`

---

## Email automation

### Architecture
Emails land in a **Zoho Mail** inbox. The system polls seven dedicated Zoho folders every 4 hours via a Vercel cron (and on-demand via the "✉ Check emails" Dashboard button). No third-party webhook or MX record setup required.

### Zoho folders (all created and configured)
| Folder | Folder ID | Env var |
|--------|-----------|---------|
| Liftup Invoices | `7267523000000148012` | `ZOHO_INVOICE_FOLDER_ID` |
| Liftup Payment Confirmation | `7267523000000264033` | `ZOHO_PAYMENT_FOLDER_ID` |
| Liftup Credit Memo | `7267523000000318023` | `ZOHO_CREDIT_FOLDER_ID` |
| Amazon Returns | `7267523000000422018` | `ZOHO_AMAZON_RETURNS_FOLDER_ID` |
| Liftup Orders | (set in Vercel) | `ZOHO_ORDERS_FOLDER_ID` |
| Liftup Shipments | (set in Vercel) | `ZOHO_SHIPMENTS_FOLDER_ID` |
| LiftUp rep tracking replies | (set in Vercel) | `ZOHO_TRACKING_FOLDER_ID` — every email here is treated as a tracking reply |

### Email sources
- **LiftUp invoices** — sent from QuickBooks (`@intuit.com` or `@quickbooks.com`). Subject varies: `"Invoice - April sales 4 Raizer M 1 Carry case"`, `"Invoice - March Sales"`, etc. Body contains `BALANCE DUE $X,XXX.00` but **no invoice number** — the invoice number is only in the PDF attachment filename (`INVOICE_XXXX.pdf`) or behind the tracking redirect link. The system extracts the billing month from the subject line (e.g., "April" → `2026-04`) and records the email total for reconciliation; `invoices.invoice_number` must be entered manually.
- **QB payment receipts** — also from QuickBooks. Subject: `"Payment receipt"` or similar. Contains amount paid, invoice number, payment date.
- **Bank transfer notifications** — from the bank. Subject contains "deposit", "transfer received", "ACH", or "wire". Contains amount and date; no invoice reference (requires manual allocation via the commission payment modal).
- **Amazon return notifications** — from Amazon (`@amazon.com`). Subject contains "refund" or "return" and includes Amazon Order ID (`XXX-XXXXXXX-XXXXXXX`). Creates a `pending_returns` row for user review. Matched to an order via `orders.amazon_order_id` (populated during Shopify sync — see note below). **Unlike the Orders/Shipments folders, this folder has no historical-cutoff filter** — the first-ever poll of this folder (2026-05-05) ingested Zoho's entire backlog as if every email were new, producing a burst of `pending_returns` rows that had already been resolved manually long before this feature existed (bulk-dismissed after the fact). Normal ongoing polling is unaffected. The email also carries the prepaid return label's carrier + tracking ID, stored on the row (see "Return shipment tracking" below).
- **Shopify new order notifications** — from Shopify (`@shopify.com`) or subject matches "new order #XXXX". Creates a `shipments` row with the order number.
- **UPS shipment notifications** — from UPS (`@ups.com`) or subject contains tracking number (`1Z...`). Extracts tracking number and "Reference Number 1" (LiftUp enters the Shopify order # here). Updates `shipments` row and creates a Shopify fulfillment to notify the customer. On first poll of the Liftup Shipments folder, emails received before 2026-07-02 are silently marked as processed without triggering Shopify updates. **Unreliable** — UPS often doesn't send one (only 2 of 78 shipments got tracking this way by 2026-12-28).
- **LiftUp rep tracking replies** — the primary tracking source. When a Shopify order email reaches LiftUp (`orders@liftup.us`), their rep (usually `cyo@liftup.us`) replies on the thread with the UPS tracking number(s): subject `RE: [Rize Up Home Care] Order #11479 placed by …`, body starts with `1Z…` (multi-box: `1 of 2 1Z… 2 of 2 1Z…`) above the quoted original. See "Shipments + tracking replies" below.

### Invoice mismatch detection
When a LiftUp invoice email is received, the system compares against our records:
- **Total amount** — their parsed `BALANCE DUE` total vs. our `total_retail`
- **Per-SKU line items** — only checked when their email contains a parseable HTML table; QB invoice emails typically do not, so only the total is compared
- **Shipping** — they break out shipping as a separate line; we include it in our total; noted but not flagged as an error

Results are stored in `invoices.mismatch_notes` (newline-separated strings; null = clean).
The `email_invoice_total` column is always updated; mismatches are flagged for review, not blocked.

**Frontend display** (pending): show mismatch_notes as a warning card on the invoice Status tab when non-null.

### Cron schedule
| Path | Schedule | Purpose |
|------|----------|---------|
| `GET /api/cron/monthly-sync` | `0 8 1 * *` | 1st of month, 8 AM UTC — sync Shopify → send sales report + commission invoice to LiftUp (CC `OUR_EMAIL`) |
| `GET /api/email/poll` | `0 */4 * * *` | Every 4 hours — poll all 7 Zoho folders for new inbound emails |
| `GET /api/cron/blog-post` | `0 10 * * 1` | Every Monday 10 AM UTC — generate + publish one SEO blog post to Shopify |

Both require `Authorization: Bearer <CRON_SECRET>` (sent automatically by Vercel). To trigger manually use `vercel curl /api/email/poll` or the Dashboard "✉ Check emails" button.

---

## Key files
- `backend/schema.sql` — initial DB schema + seed SKU data
- `backend/migrate_v2.sql` — v2 schema additions (payments, credits, unmatched_emails)
- `backend/commission.js` — `calcCommission(sku, price, channel) → {flat, mkt, amz, total}`
- `backend/shopify.js` — Shopify OAuth token exchange + paginated order fetch + channel detection + `updateShopifyTracking(store, token, orderName, trackingNumber)` (creates fulfillment via fulfillment_orders API)
- `backend/zoho-mail.js` — Zoho Mail API client: `fetchFolderMessages`, `fetchUnreadMessages`, `fetchMessageContent`, `markAsRead`, `sendEmail`, `uploadAttachment`; in-memory token cache
- `backend/email-parser.js` — parsers for all 7 email types: `parseLiftUpInvoiceEmail`, `parseQBPaymentEmail`, `parseBankTransferEmail`, `parseAmazonReturnEmail`, `parseShopifyOrderEmail`, `parseUPSShipmentEmail`, `parseTrackingReplyEmail`; `detectEmailType`; `compareInvoices`; `parseReturnTracking` (return label carrier + tracking ID, used by `parseAmazonReturnEmail` and the v11 backfill)
- `backend/ups.js` — UPS Tracking API client: `isUpsConfigured()`, `trackUpsPackage(trackingNumber)` → `{ status, description, last_event_at, delivered_at, location }`; in-memory OAuth token cache
- `backend/report-generator.js` — `buildSalesReport` and `buildCommissionInvoice`; uses pdfkit + V1 Ventures logo from `backend/assets/logo.png`
- `backend/blog-generator.js` — `generateAndPublishBlogPost()`: picks next topic, calls Claude API, posts to Shopify Articles API, logs to `blog_posts_log`
- `backend/blog-topics.js` — ordered array of 40 SEO keyword topics (four content pillars)
- `frontend/src/lib/api.js` — all API calls
- `frontend/src/lib/utils.js` — `calcCommission`, `fmt`, `fmtMonth`, `STATUS_OPTIONS`, `parseShopifyCSV`, `trackingUrl(carrier, number)`, `returnTrackingInfo(row)` (badge label/style + sort rank for a return's tracking status)
- `frontend/src/pages/` — Dashboard, InvoicePage, SkuPage, HistoryPage, CreditsPage, ShipmentsPage
- `frontend/src/components/RecordPaymentModal.jsx` — modal for recording LiftUp invoice payments and commission receipts
- `frontend/src/components/ProcessReturnModal.jsx` — modal for processing a pending return: lists every sold line on the Amazon order (all ticked at full qty by default) so the user can pick which units came back; before/after disposition; on "after" lets user toggle which credit type(s) — retail and/or commission — actually apply

## API endpoints
| Method | Path | Purpose |
|--------|------|---------|
| GET | `/health` | Health check |
| GET | `/api/skus` | List active SKUs |
| POST | `/api/skus` | Create SKU |
| PUT | `/api/skus/:id` | Update SKU |
| DELETE | `/api/skus/:id` | Soft-delete SKU |
| GET | `/api/invoices` | List all invoices |
| GET | `/api/invoices/:month` | Get invoice + orders + adjustments |
| POST | `/api/invoices/:month` | Save/upsert invoice (also generates credits, auto-applies open credits) |
| PATCH | `/api/invoices/:month/status` | Quick status field patch |
| DELETE | `/api/invoices/:month` | Delete invoice |
| GET | `/api/invoices/payment-status` | All invoices with net_owed_to_liftup, used by allocation modal |
| POST | `/api/sync/:month` | Manual Shopify sync |
| GET | `/api/cron/monthly-sync` | Vercel cron — runs 1st of month at 08:00 UTC |
| GET | `/api/cron/blog-post` | Vercel cron — runs every Monday at 10:00 UTC; generates + publishes one blog post |
| GET | `/api/payments` | List payments (optional `?type=commission`) |
| POST | `/api/payments` | Record/allocate a payment |
| GET | `/api/credits` | Returns `{ open: [...], applied: [...], canceled: [...] }` |
| POST | `/api/credits/:id/cancel` | Cancel an open credit `{ reason? }` — kept for reference, never applied |
| POST | `/api/credits/:id/restore` | Undo a cancel — back to `open` |
| DELETE | `/api/credits/:id` | Hard-delete a credit (for mistakes); removes its adjustment if applied |
| POST | `/api/credits/:id/apply` | Manually apply an open credit to a chosen invoice month |
| POST | `/api/credits/send-snapshot` | Email open credits summary to `LIFTUP_EMAIL` CC `OUR_EMAIL`; triggered by "✉ Send snapshot" button on Credits page |
| GET | `/api/email/poll` | Poll all 7 Zoho folders for new emails (cron every 4h + manual); also refreshes return tracking |
| GET | `/api/email/unmatched` | List unresolved unmatched emails |
| POST | `/api/email/unmatched/:id/resolve` | Mark unmatched email resolved |
| POST | `/api/email/unmatched/:id/reprocess` | Re-run the parser on a stored unmatched email (marks resolved on success) |
| GET | `/api/returns/pending` | List pending/unmatched returns with order + invoice details |
| GET | `/api/returns/:id/lines` | All `sold` order lines on the same Amazon order (same invoice, same `amazon_order_id`, falling back to `order_no`) — the units a return can cover |
| POST | `/api/returns/:id/process` | Process a return: `{ disposition: 'before' \| 'after', credit_types?: ['retail'\|'commission', ...], lines?: [{ order_id, qty }] }` — `lines` picks which units came back (omit = full return of every line); updates order status, generates credits for 'after' (defaults to both types; pass a subset when only one side actually applies), recalculates invoice totals |
| POST | `/api/returns/:id/dismiss` | Dismiss a return without action |
| POST | `/api/returns/refresh-tracking` | Re-check UPS status for open returns with a return label (skips delivered); returns `{ configured, checked, errors }`. Also runs at the end of every `/api/email/poll` |
| GET | `/api/shipments` | List all shipments ordered by created_at DESC |
| POST | `/api/shipments/:id/retry-sync` | Retry Shopify fulfillment sync for a failed shipment |

---

## ⚙️ Known issues / pending work

### Tracking-reply folder not yet configured (as of 2026-12-29)
The tracking-reply poller (see "Shipments + tracking replies") is deployed, but `ZOHO_TRACKING_FOLDER_ID` is **not set in Vercel yet** — until it is, the poll skips that folder (replies only get picked up if one lands in another polled folder). Next steps:
1. User creates a Zoho Mail folder (e.g. "Liftup Tracking"). Optional Zoho filter: subject contains `[Rize Up Home Care] Order`, subject starts with `RE:`, sender contains `liftup.us` → move to that folder. Rep replies currently sit in the inbox (folder `7267523000000008014`).
2. Look up the folder ID: `GET https://mail.zoho.com/api/accounts/7267523000000008002/folders` (token from the Zoho refresh-token flow in `backend/zoho-mail.js`).
3. `printf '<id>' | vercel env add ZOHO_TRACKING_FOLDER_ID production` (and `preview`), then redeploy.
4. Dashboard "✉ Check emails" → confirm shipments get tracking. Replies before 2026-12-28 are recorded only; push still-unfulfilled ones from the Shipments page.
5. Watch the first real multi-box order in Shopify (multi-number GraphQL step only tested against stubs).

Also from the 2026-12-28 return-tracking check: #11461, #11462, #11454, #11453 are delivered back to LiftUp (ready to process); #11443 has been label-only since Sep 22 (likely dismissable).

### Zoho attachment upload (PDF reports)
Outbound emails currently send HTML body only. Attaching PDFs fails with "0 bytes" from Zoho's attachment pre-upload endpoint when using Node.js native `fetch` + `FormData`. The `fileName` query-parameter workaround resolves the filename issue but not the content. PDF generation itself works (pdfkit, ~3–10 KB). Needs further investigation — likely requires switching to a manual multipart body or `node-fetch`/`form-data` npm package.

### Frontend — invoice mismatch display
`invoices.mismatch_notes` is stored in the DB when a LiftUp invoice email is parsed, but no UI yet shows it on the invoice Status tab. Should display as a warning card when non-null.

### "Paid to LiftUp" threshold inconsistent with practice
`POST /api/payments` and the QB-receipt email handler mark `mfr_invoice_paid=true` once payments reach `total_retail + adjustments − total_commission`. Since we actually pay full retail, a partial payment can flip an invoice to paid early. Fix: threshold should be `total_retail + retail adjustments` (exclude `commission_credit` adjustments), matching the Dashboard.

### Shopify re-sync drops lines that aren't in Shopify
`syncMonth()` deletes every order on the month's invoice and re-inserts what Shopify returns. Order *state* is carried over (see "Shopify sync preserves order state" below), but a line that exists only in our DB — added by hand in the invoice editor, or an order canceled in Shopify since — is removed by a re-sync. Canceled-in-Shopify removal is intended; hand-added lines are not.

### Data anomalies (as of 2026-11-03, not corrected)
- **Jul 2026**: `mfr_amount_paid` = $36,330 vs. $1,983 due — looks like a multi-month payment allocated entirely to July.
- **Mar 2026**: `mfr_invoice_paid=true` but `mfr_amount_paid` = $0 (flag set manually, no payment recorded). Dashboard outstanding is correct; only the all-time "Paid to LiftUp" total is understated.

### Blog module
Live as of 2026-05-05. Runs every Monday at 10 AM UTC.

---

## Dashboard
Leads with two outstanding-balance cards, each listing unpaid months oldest first (click → invoice), with "$X of $Y paid" for partial payments. Data comes from `GET /api/invoices/payment-status` (refetched whenever the invoice list changes).
- **Commission owed to us** = `total_commission + comm_adj_sum − commission_amount_received`, for invoices where `commission_paid=false`
- **We owe LiftUp** = `total_retail + retail_adj_sum − mfr_amount_paid`, for invoices where `mfr_invoice_paid=false`
- The paid flags win: a month flagged paid (including manually) shows $0 outstanding.

Below that: an **All-time totals** row (invoices, retail, commission, paid to LiftUp, commission received), then the full invoice table. Pending returns and unmatched-email warnings still appear at the top.

---

## Shopify sync preserves order state
Shopify always reports lines as `sold`, and `syncMonth()` deletes + re-inserts the month's orders. Before 2026-12-01 this silently reset returns / warranty / rental lines to `sold` (re-inflating invoice totals) and dropped notes. Now `carryOverOrderState(fresh, existing)` in `backend/index.js` copies `status` and `note` from the existing rows onto the fresh Shopify lines, matched by `order_no + sku`:
- Existing rows for a key form a pool of units; non-sold rows are consumed first, so a partial-return split (e.g. 2 `sold` + 1 `before`) comes back as the same split.
- Units Shopify reports beyond what existed come back `sold`; if Shopify's qty shrank, returned units are kept in preference to sold ones.
- Price, channel, date and `amazon_order_id` always come from Shopify.
- Lines missing from Shopify are dropped (see Known issues).

Applies to the invoice-page Sync button, the Dashboard sync button and the `monthly-sync` cron.

---

## Return shipment tracking
Amazon issues the prepaid return label at authorization, so a tracking number alone does **not** mean the customer shipped the item. `refreshReturnTracking()` in `backend/index.js` asks UPS for the live status of every open (`pending`/`unmatched`) return with a UPS label, except ones already `delivered`. It runs after every email poll (cron every 4h) and from the Dashboard "↻ Refresh tracking" button.

UPS activity type → `tracking_status`: `M`/`MV` → `label_created`; `D` → `delivered`; `X`/`RS` → `exception`; no record → `not_found`; anything else → `in_transit`.

Dashboard pending returns show `Shopify #… · Amazon …`, a status badge and a carrier tracking link, sorted delivered → exception → in transit → not shipped. **Delivered = back at LiftUp, awaiting inspection** — those are the returns that actually need processing. Times are stored as UPS reports them (scan-location local time, no zone) and displayed as UTC dates so the calendar date doesn't shift.

All Amazon return labels seen so far are UPS (tracking numbers `1Z035CV8…`, `1ZY228K5…`, `1ZA468W1…`). Non-UPS labels would show a link but are skipped by the refresh.

### UPS Tracking API setup (done 2026-12-28 — kept for reference / credential rotation)
1. A UPS **shipper account number** is required before an app can be created (ups.com → open a business account; identity verified by credit card or EIN; free unless used for shipping). Use our own account, not LiftUp's.
2. developer.ups.com → log in → **Create Application** (or **My Apps → Add Apps**) → "I want to integrate UPS technology into my business" → select the account number → contact/address form → app name (anything); Callback URL blank (client-credentials flow only) → add product **Tracking** (Authorization (OAuth) is pre-selected) → **Save**.
3. Copy Client ID + Client Secret from the app page (the secret may be shown only once).
4. `printf '…' | vercel env add UPS_CLIENT_ID production` and the same for `UPS_CLIENT_SECRET`, then redeploy (`vercel --prod` or any push) — env vars apply only to new deploys.
5. Dashboard → "↻ Refresh tracking". Verified against live UPS data 2026-12-28 (delivered / in transit / label-only all mapped correctly). Per-row failures land in `pending_returns.tracking_error` (shown as "⚠ tracking check failed" on hover).

---

## Shipments + tracking replies
UPS's own shipment emails rarely arrive, so the primary tracking source is the LiftUp rep's reply on each Shopify order thread (see "Email sources"). The user files those replies into the Zoho folder set as `ZOHO_TRACKING_FOLDER_ID`; every email there is processed as `tracking_reply`. A `RE: … Order #…` email landing in any other polled folder is detected as `tracking_reply` too (`detectEmailType` checks this first).

`parseTrackingReplyEmail()` takes the order # from the subject and every `1Z…` number from the reply text **before the first quoted `From:` header**, so numbers quoted from earlier messages in the thread are ignored. Verified against 48 real replies (Aug–Dec 2026): correct on all, including the 2-box #11476.

Handling (`tracking_reply` in `processEmail`):
- From `OUR_EMAIL` → skipped (our own replies in the thread)
- No tracking number (a question / chatter reply) → skipped, not logged as unmatched
- Numbers already stored for the order → skipped (duplicate)
- Otherwise the new numbers are merged into `shipments.tracking_number` (comma-separated for multi-box) and pushed to Shopify via `pushShipmentToShopify()`
- **Auto-push cutoff**: replies received before `TRACKING_REPLY_AUTO_PUSH_FROM` (2026-12-28) are only recorded, never pushed, so filing old replies can't send customers late "shipped" emails. Those rows show "→ Push to Shopify" (with a confirm) on the Shipments page.
- If the order was already fulfilled by an earlier email, a new number is stored but **not** pushed (it may be a correction or a second shipment, e.g. #11469 got two different numbers on 2026-12-03); the row is flagged "⚠ check" on the Shipments page.

`updateShopifyTracking()` (`backend/shopify.js`) creates the fulfillment via REST with the first number (`notify_customer: true`), then attaches all numbers through GraphQL `fulfillmentTrackingInfoUpdate` (falls back to `…V2` on older API versions; `notifyCustomer: false`). If that second step fails the order stays fulfilled with the first number and the row gets a warning. The same push is used by the UPS-email flow and the Shipments page Retry / Push buttons (`POST /api/shipments/:id/retry-sync`). Multi-number handling was tested against stubbed Shopify responses only — check the first real multi-box order in Shopify.

---

## Order status values
| Value | Label | Effect on totals |
|-------|-------|-----------------|
| `sold` | Sold | Counts toward retail + commission |
| `before` | Returned (before invoice) | Excluded from all totals — case-by-case |
| `after` | Returned (credit memo needed) | Counts toward `total_credit`; auto-generates 2 credit rows on save |
| `warranty` | Warranty replacement | Excluded from all totals |
| `rental` | Rental charge | Excluded from all totals |

## Credit auto-generation
Two paths create credits:

**1. Invoice save UI** (`source='invoice_save'`): when an order is manually set to `status='after'` in the invoice editor and the invoice is saved, two credits are created (retail + commission). These are deleted and recreated on each re-save as long as the order remains `after`.

**2. Returns flow** (`source='return_processed'`): when a pending return is processed with `disposition='after'` via `POST /api/returns/:id/process`, credits are created without changing the order's status or invoice totals (invoice was already sent). By default both a retail and a commission credit are created; `ProcessReturnModal` lets the user uncheck one side — e.g. when LiftUp invoiced us for the sale but we never invoiced LiftUp commission on it, only the retail credit applies. These credits survive subsequent invoice re-saves.

**Partial returns**: one Amazon order can have several lines (e.g. Raizer + carry case) and qty > 1. The modal lists every `sold` line on the order and the user picks which lines / how many units came back; credits are created per selected line for the returned qty only. The processed return's `notes` records what came back (e.g. `Returned: Raizer M Carry Case ×1`). Use this instead of adding credits by hand.

**Returns flow, `disposition='before'`**: the order is set to `before` (excluded from invoice totals) and both a retail and a commission credit are created **already `status='canceled'`** (reason "Returned before invoice"). They are a reference record of the return only. The invoice's `total_retail`, `total_commission` and `total_credit` are recalculated from its remaining orders. A partially returned line (returned qty < line qty) is split into the kept row (`sold`, qty reduced) and a new `before` row for the returned units (note "Partial return"). (`total_credit` = retail value of `after` orders, same formula as invoice save — previously it was reset to 0).

Credits start as `status='open'` (except the canceled-on-creation case above). They can be:
- **Auto-applied**: when a later-month invoice is saved, all open credits from prior months are automatically inserted as negative adjustment lines and marked `status='applied'`
- **Manually applied**: via the Credits page "Apply to invoice →" button, which calls `POST /api/credits/:id/apply`
- **Canceled**: via the Credits page "Cancel out" button (open credits only). A canceled credit is kept for reference but is never auto-applied, can't be re-linked from the invoice editor, and is excluded from the snapshot email. Invoice save never deletes or regenerates a canceled `invoice_save` credit (matched on order_no + sku + credit_type). "↺ Restore" returns it to open.
- **Deleted**: "×" hard-deletes the row (for credits created by mistake).

---

## ✅ Test cases to verify after deployment

### Feature 1 — LiftUp invoice email → amount reconciliation
1. Ensure a LiftUp QB invoice email lands in the invoices Zoho folder
2. Trigger poll; confirm `invoices.email_invoice_total` is updated on the matching month; `invoice_number` is NOT auto-populated (QB emails don't contain it — enter manually)
3. If parsed total differs from `total_retail`: confirm a mismatch note is recorded in `mismatch_notes`
4. Test with an email where billing month cannot be determined → confirm row in `unmatched_emails`
5. To replay a stored unmatched email after a parser fix: `POST /api/email/unmatched/:id/reprocess`

### Feature 2a — QB payment receipt email → record payment to LiftUp
1. Trigger poll; confirm `payments` row created with `source='email'`, correct `amount`, `reference`, `payment_date`
2. Confirm `payment_allocations` row created if invoice number matched
3. Confirm `invoices.mfr_amount_paid` updated; `mfr_invoice_paid=true` if amount ≥ net owed

### Feature 2b — Bank transfer email → commission receipt + manual allocation
1. Trigger poll; confirm `payments` row created with `payment_type='commission'`, `source='email'`, no allocations yet
2. Open modal, allocate across invoices → confirm `commission_amount_received` updated

### Feature 3 — Shipments + Shopify tracking sync
1. New Shopify order email arrives in Liftup Orders folder → `shipments` row created with order_no
2. UPS tracking email arrives in Liftup Shipments folder with matching Reference Number 1 → tracking_number populated, Shopify fulfillment created, customer notified
3. If sync fails: `shopify_sync_error` populated; "↺ Retry" button appears on Shipments page
4. After fixing permissions: retry button clears error and sets `shopify_synced=true`
5. LiftUp rep's `RE: … Order #…` reply with `1Z…` filed into the tracking folder → tracking stored, Shopify fulfillment created, customer notified
6. Multi-box reply (`1 of 2 1Z… 2 of 2 1Z…`) → both numbers on the shipment row and on the Shopify fulfillment
7. Reply received before 2026-12-28 → tracking stored only; "→ Push to Shopify" button shown
8. A question reply (no `1Z…`) or one of our own replies → nothing changes

### Feature 4 — Amazon returns flow
1. Amazon refund email → `pending_returns` row created; Dashboard shows "Pending Returns" section
2. Process with `disposition='after'` (both checkboxes checked) → 2 open credits created (`source='return_processed'`), each with `order_no` populated; order status and invoice totals unchanged
3. Process with only one checkbox checked (e.g. retail only, when we never invoiced LiftUp commission on that order) → only 1 open credit created
4. Re-save the source invoice → credits survive (not deleted by invoice save)
5. Navigate to Credits page → order # column matches the source order; apply credits to a future invoice manually
6. Process with `disposition='before'` → order excluded from invoice totals; 2 credits created with `status='canceled'`, visible under "Show canceled", never auto-applied
7. Multi-line order (e.g. #11453 Raizer + carry case): untick one line → credits only for the ticked line; `pending_returns.notes` lists the returned units
8. `before` with partial qty on a qty>1 line → row split into `sold` (kept) + `before` (returned); invoice totals drop by only the returned units

9. Dashboard return card shows `Shopify #…` next to the Amazon order ID, plus the return tracking link
10. With `UPS_CLIENT_*` set: "↻ Refresh tracking" fills `tracking_status`; delivered returns sort to the top with a green "Delivered to LiftUp … — awaiting inspection" badge. Without them, the button explains UPS isn't configured; links still work

### Feature 5 — Canceling credits
1. Credits page → "Cancel out" on an open credit → moves to Canceled list with reason + date
2. Save a later-month invoice for the first time → canceled credit is NOT auto-applied
3. Re-save the source invoice of a canceled `invoice_save` credit → it stays canceled (not recreated as open)
4. "↺ Restore" → back to open

### Regression checks
- Existing invoice save/load works unchanged
- Shopify sync completes without touching credits or payments
- Re-syncing a month keeps `before` / `after` / `warranty` / `rental` statuses, notes and partial-return splits; totals unchanged (verified 2026-12-01 on Jul + Aug 2026 with stubbed Shopify fetch + rollback)
- SKU page and History page load without errors
- `PATCH /api/invoices/:month/status` still works for manual overrides
