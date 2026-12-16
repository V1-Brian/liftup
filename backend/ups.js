// UPS Tracking API client — used to follow Amazon return labels back to LiftUp.
//
// Needs a free UPS developer app (developer.ups.com) with the "Tracking" product:
//   UPS_CLIENT_ID, UPS_CLIENT_SECRET   (OAuth client-credentials)
// Without them, isUpsConfigured() is false and callers skip live tracking.

const UPS_BASE = 'https://onlinetools.ups.com';

let tokenCache = null; // { token, expiresAt }

function isUpsConfigured() {
  return !!(process.env.UPS_CLIENT_ID && process.env.UPS_CLIENT_SECRET);
}

async function getUpsToken() {
  if (tokenCache && tokenCache.expiresAt > Date.now() + 60_000) return tokenCache.token;
  const basic = Buffer.from(`${process.env.UPS_CLIENT_ID}:${process.env.UPS_CLIENT_SECRET}`).toString('base64');
  const res = await fetch(`${UPS_BASE}/security/v1/oauth/token`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${basic}` },
    body:    'grant_type=client_credentials',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    const msg = data?.response?.errors?.[0]?.message || `HTTP ${res.status}`;
    throw new Error(`UPS auth failed: ${msg}`);
  }
  tokenCache = {
    token:     data.access_token,
    expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
  };
  return tokenCache.token;
}

// UPS activity status.type → our tracking_status
//   M / MV = label created (billing info received, not yet scanned by UPS)
//   P / I / O / W / DO / DD = moving
//   D = delivered;  X / RS = exception / returned to sender
function mapStatusType(type) {
  switch ((type || '').toUpperCase()) {
    case 'D':               return 'delivered';
    case 'M': case 'MV':    return 'label_created';
    case 'X': case 'RS':    return 'exception';
    case '':                return 'not_found';
    default:                return 'in_transit';
  }
}

// UPS dates are YYYYMMDD + HHMMSS (local time at the scan location; no zone given)
function upsDateTime(date, time = '000000') {
  if (!date || date.length !== 8) return null;
  const t = (time || '000000').padEnd(6, '0');
  return `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}`;
}

/**
 * Look up one tracking number.
 * Returns { status, description, last_event_at, delivered_at, location }
 * status: 'label_created' | 'in_transit' | 'delivered' | 'exception' | 'not_found'
 */
async function trackUpsPackage(trackingNumber) {
  const token = await getUpsToken();
  const url = `${UPS_BASE}/api/track/v1/details/${encodeURIComponent(trackingNumber)}?locale=en_US&returnSignature=false`;
  const res = await fetch(url, {
    headers: {
      Authorization:  `Bearer ${token}`,
      transId:        `liftup-${Date.now()}`,
      transactionSrc: 'liftup',
    },
  });
  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    const err = data?.response?.errors?.[0];
    // No scans yet / unknown number — normal for a label the customer hasn't used
    if (res.status === 404 || /not found/i.test(err?.message || '')) {
      return { status: 'not_found', description: 'No UPS record yet', last_event_at: null, delivered_at: null, location: null };
    }
    throw new Error(`UPS tracking failed: ${err?.message || `HTTP ${res.status}`}`);
  }

  const shipment = data?.trackResponse?.shipment?.[0];
  const pkg      = shipment?.package?.[0];
  if (!pkg) {
    const warn = shipment?.warnings?.[0]?.message;
    return { status: 'not_found', description: warn || 'No UPS record yet', last_event_at: null, delivered_at: null, location: null };
  }

  const latest = pkg.activity?.[0]; // UPS returns newest first
  const status = mapStatusType(latest?.status?.type);
  const addr   = latest?.location?.address;
  const location = addr ? [addr.city, addr.stateProvince].filter(Boolean).join(', ') || null : null;
  const last_event_at = latest ? upsDateTime(latest.date, latest.time) : null;

  let delivered_at = null;
  if (status === 'delivered') {
    const del = (pkg.deliveryDate || []).find(d => d.type === 'DEL');
    delivered_at = del ? upsDateTime(del.date, pkg.deliveryTime?.endTime) : last_event_at;
  }

  return {
    status,
    description: pkg.currentStatus?.description || latest?.status?.description || null,
    last_event_at,
    delivered_at,
    location,
  };
}

module.exports = { isUpsConfigured, trackUpsPackage };
