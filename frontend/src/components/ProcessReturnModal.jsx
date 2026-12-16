import { useState, useEffect } from 'react'
import { api } from '../lib/api'
import { fmt, fmtMonth, trackingUrl, returnTrackingInfo } from '../lib/utils'

export default function ProcessReturnModal({ returnItem, onClose, onProcessed }) {
  const [saving,  setSaving]  = useState(false)
  const [error,   setError]   = useState(null)
  const [retailCredit,     setRetailCredit]     = useState(true)
  const [commissionCredit, setCommissionCredit] = useState(true)
  const [lines,    setLines]    = useState(null)   // order lines on this Amazon order
  const [selected, setSelected] = useState({})     // order_id → returned qty (0 = not returned)

  const isMatched = !!returnItem.order_id || !!returnItem.order_no
  const tracking  = returnTrackingInfo(returnItem)

  useEffect(() => {
    if (!isMatched) return
    api.getReturnLines(returnItem.id)
      .then(ls => {
        setLines(ls)
        // Default: full return — every line, full quantity
        setSelected(Object.fromEntries(ls.map(l => [l.id, l.qty || 1])))
      })
      .catch(e => setError(e.message))
  }, [returnItem.id, isMatched])

  const picked = (lines || [])
    .filter(l => selected[l.id] > 0)
    .map(l => ({ line: l, qty: selected[l.id] }))
  const retailTotal = picked.reduce((s, p) => s + Number(p.line.sale_price) * p.qty, 0)
  const commTotal   = picked.reduce((s, p) => s + Number(p.line.comm_total) * p.qty, 0)

  async function handle(disposition) {
    setSaving(true)
    setError(null)
    try {
      const credit_types = disposition === 'after'
        ? [retailCredit && 'retail', commissionCredit && 'commission'].filter(Boolean)
        : undefined
      const sel = picked.map(p => ({ order_id: p.line.id, qty: p.qty }))
      await api.processReturn(returnItem.id, { disposition, credit_types, lines: sel })
      onProcessed()
    } catch (e) {
      setError(e.message)
      setSaving(false)
    }
  }

  async function handleDismiss() {
    setSaving(true)
    try {
      await api.dismissReturn(returnItem.id)
      onProcessed()
    } catch (e) {
      setError(e.message)
      setSaving(false)
    }
  }

  const noneSelected = picked.length === 0

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" style={{ maxWidth: 480 }} onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title">Process Return</div>
          <button className="modal-close" onClick={onClose}>✕</button>
        </div>
        <div className="modal-body">

          <div style={{ background: 'var(--bg2)', borderRadius: 6, padding: '0.75rem 1rem', marginBottom: '1.25rem', fontSize: 13 }}>
            <div style={{ marginBottom: 4 }}>
              <span style={{ color: 'var(--text2)' }}>Amazon Order: </span>
              <strong>{returnItem.amazon_order_id}</strong>
            </div>
            {returnItem.order_no && (
              <div style={{ marginBottom: 4 }}>
                <span style={{ color: 'var(--text2)' }}>Shopify Order: </span>
                <strong>{returnItem.order_no}</strong>
              </div>
            )}
            {returnItem.invoice_month && (
              <div style={{ marginBottom: 4 }}>
                <span style={{ color: 'var(--text2)' }}>Original invoice: </span>
                {fmtMonth(returnItem.invoice_month)}
              </div>
            )}
            {returnItem.refund_amount && (
              <div style={{ marginBottom: 4 }}>
                <span style={{ color: 'var(--text2)' }}>Refund amount: </span>
                <strong>{fmt(returnItem.refund_amount)}</strong>
              </div>
            )}
            {returnItem.return_tracking_number && (
              <div>
                <span style={{ color: 'var(--text2)' }}>Return shipment: </span>
                <a href={trackingUrl(returnItem.return_carrier, returnItem.return_tracking_number)} target="_blank" rel="noreferrer" style={{ color: 'var(--info)' }}>
                  {returnItem.return_carrier || 'Track'} {returnItem.return_tracking_number} ↗
                </a>
                {tracking.label && (
                  <div style={{ marginTop: 4 }}>
                    <span className="badge" style={tracking.style}>{tracking.label}</span>
                    {returnItem.tracking_status_text && (
                      <span style={{ color: 'var(--text2)', fontSize: 12, marginLeft: 6 }}>{returnItem.tracking_status_text}</span>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {!isMatched && (
            <div className="alert alert-warn" style={{ marginBottom: '1rem', fontSize: 13 }}>
              ⚠ No matching order found for this Amazon Order ID. Update <code>amazon_order_id</code> on the order manually, then reprocess.
            </div>
          )}

          {isMatched && lines === null && !error && (
            <p style={{ fontSize: 13, color: 'var(--text2)' }}>Loading order lines…</p>
          )}

          {isMatched && lines && lines.length === 0 && (
            <div className="alert alert-warn" style={{ marginBottom: '1rem', fontSize: 13 }}>
              ⚠ No sold lines left on this order — it may already have been marked returned in the invoice editor. Dismiss if so.
            </div>
          )}

          {isMatched && lines && lines.length > 0 && (
            <>
              <p style={{ fontWeight: 600, marginBottom: '0.5rem' }}>What was returned?</p>
              <div style={{ border: '1px solid var(--border)', borderRadius: 6, marginBottom: '0.5rem' }}>
                {lines.map(l => {
                  const max = l.qty || 1
                  const q   = selected[l.id] || 0
                  return (
                    <div key={l.id} style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.5rem 0.75rem', borderBottom: '1px solid var(--border)', fontSize: 13 }}>
                      <input
                        type="checkbox"
                        checked={q > 0}
                        onChange={e => setSelected(s => ({ ...s, [l.id]: e.target.checked ? max : 0 }))}
                      />
                      <span style={{ flex: 1 }}>
                        {l.sku_name || l.sku}
                        <span style={{ color: 'var(--text2)' }}> — {fmt(l.sale_price)} each</span>
                      </span>
                      {max > 1 ? (
                        <select
                          value={q}
                          onChange={e => setSelected(s => ({ ...s, [l.id]: Number(e.target.value) }))}
                        >
                          {Array.from({ length: max + 1 }, (_, n) => (
                            <option key={n} value={n}>{n} of {max}</option>
                          ))}
                        </select>
                      ) : (
                        <span style={{ color: 'var(--text2)' }}>× 1</span>
                      )}
                    </div>
                  )
                })}
              </div>
              <p style={{ fontSize: 12, color: 'var(--text2)', marginBottom: '1.25rem' }}>
                Selected: retail {fmt(retailTotal)} · commission {fmt(commTotal)}
              </p>

              <p style={{ fontWeight: 600, marginBottom: '0.5rem' }}>When did this return occur?</p>
              <p style={{ fontSize: 13, color: 'var(--text2)', marginBottom: '1rem' }}>
                This determines whether to exclude it from the original invoice totals (<em>same month</em> — credits are logged as canceled for reference, never applied) or generate a credit memo (<em>after invoice was sent</em>).
              </p>
              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '0.75rem' }}>
                <button className="btn" onClick={() => handle('before')} disabled={saving || noneSelected}>
                  Same month as invoice
                </button>
              </div>

              <div style={{ background: 'var(--bg2)', borderRadius: 6, padding: '0.75rem 1rem', marginBottom: '0.75rem' }}>
                <p style={{ fontSize: 13, fontWeight: 600, marginBottom: '0.5rem' }}>After invoice was sent (credit memo)</p>
                <p style={{ fontSize: 12, color: 'var(--text2)', marginBottom: '0.5rem' }}>
                  Normally LiftUp owes us back the retail amount and we owe LiftUp back the commission. If we never invoiced LiftUp commission on this order, uncheck that side.
                </p>
                <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: 13, marginBottom: '0.3rem' }}>
                  <input type="checkbox" checked={retailCredit} onChange={e => setRetailCredit(e.target.checked)} />
                  Retail credit — LiftUp owes us back
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: 13, marginBottom: '0.6rem' }}>
                  <input type="checkbox" checked={commissionCredit} onChange={e => setCommissionCredit(e.target.checked)} />
                  Commission credit — we owe LiftUp back
                </label>
                <button
                  className="btn btn-primary"
                  onClick={() => handle('after')}
                  disabled={saving || noneSelected || (!retailCredit && !commissionCredit)}
                >
                  Create credit{(retailCredit && commissionCredit) ? 's' : ''}
                </button>
              </div>
            </>
          )}

          <div style={{ marginTop: '1.25rem', paddingTop: '1rem', borderTop: '1px solid var(--border)' }}>
            <button className="btn" style={{ fontSize: 12, color: 'var(--text2)' }} onClick={handleDismiss} disabled={saving}>
              Dismiss without action
            </button>
          </div>

          {error && <div className="alert alert-error" style={{ marginTop: '1rem' }}>{error}</div>}
        </div>
      </div>
    </div>
  )
}
