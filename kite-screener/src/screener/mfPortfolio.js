// MF holdings helpers shared by the fund screener and the rebalance page, plus the
// NIFTY 50 dip → arbitrage allocation rule.

export const MF_REBALANCE_VIEW_ID = 'mf:rebalance';
export const REBALANCE_TOLERANCE = 0.01;

// [NIFTY 50 dip from its 1-year closing high, target arbitrage share of the MF portfolio].
// Linear between points; reproduces the 1%-step table exactly.
export const ARBITRAGE_GLIDE = [
  [0, 0.4],
  [0.1, 0.38],
  [0.15, 0.31],
  [0.2, 0.18],
  [0.25, 0],
];

const ISIN_RE = /^IN[A-Z0-9]{10}$/;

/** Kite MF holdings are per folio; merge them per ISIN. */
export function groupHoldings(list) {
  const byIsin = new Map();
  list.forEach((h) => {
    // Kite web keys MF holdings by `isin`; `tradingsymbol` is not always the ISIN.
    const isin = [h?.isin, h?.tradingsymbol].map((v) => String(v || '').trim().toUpperCase()).find((v) => ISIN_RE.test(v));
    const units = Number(h?.quantity) || 0;
    if (!isin || units <= 0) return;
    const row = byIsin.get(isin) || { isin, fund: h.fund || h.tradingsymbol || isin, units: 0, invested: 0, lastPrice: null, lastPriceDate: '', dayChange: null, dayChangePct: null, folios: [] };
    row.units += units;
    row.invested += units * (Number(h.average_price) || 0);
    if (Number(h.last_price) > 0) {
      row.lastPrice = Number(h.last_price);
      row.lastPriceDate = String(h.last_price_date || '').slice(0, 10);
    }
    // day_change is per unit (NAV change); day_change_percentage is in percent.
    if (h.day_change !== null && h.day_change !== undefined && Number.isFinite(Number(h.day_change))) row.dayChange = Number(h.day_change);
    if (h.day_change_percentage !== null && h.day_change_percentage !== undefined && Number.isFinite(Number(h.day_change_percentage))) {
      row.dayChangePct = Number(h.day_change_percentage) / 100;
    }
    if (h.folio) row.folios.push(h.folio);
    byIsin.set(isin, row);
  });
  return byIsin;
}

/** Value at the newer of Kite's last price and the Coin NAV. */
export function holdingPosition(h, m) {
  if (!h) return null;
  const useNav = m?.nav && (!h.lastPrice || (m.navDate || '') >= h.lastPriceDate);
  const price = useNav ? m.nav : h.lastPrice;
  const value = Number.isFinite(price) ? h.units * price : null;
  const pnl = value === null ? null : value - h.invested;
  return {
    ...h,
    value,
    pnl,
    pnlPct: pnl !== null && h.invested > 0 ? pnl / h.invested : null,
    dayPnl: h.dayChange === null ? null : h.units * h.dayChange,
  };
}

/** Target arbitrage share for a dip (0.12 = 12% below the high). */
export function targetArbitrageShare(dip) {
  const d = Math.max(0, Number(dip) || 0);
  for (let i = 1; i < ARBITRAGE_GLIDE.length; i += 1) {
    const [d1, t1] = ARBITRAGE_GLIDE[i];
    if (d <= d1) {
      const [d0, t0] = ARBITRAGE_GLIDE[i - 1];
      return t0 + ((d - d0) / (d1 - d0)) * (t1 - t0);
    }
  }
  return ARBITRAGE_GLIDE[ARBITRAGE_GLIDE.length - 1][1];
}

/** Dip of the latest close from the highest close in daily candles [ts, o, h, l, c, v]. */
export function closingHighDip(candles) {
  let high = null;
  let highDate = '';
  candles.forEach((c) => {
    const close = Number(c?.[4]);
    if (Number.isFinite(close) && (high === null || close >= high)) {
      high = close;
      highDate = String(c[0]).slice(0, 10);
    }
  });
  const last = candles[candles.length - 1];
  const current = Number(last?.[4]);
  if (high === null || !Number.isFinite(current)) return null;
  return { high, highDate, current, currentDate: String(last[0]).slice(0, 10), dip: Math.max(0, 1 - current / high) };
}

/**
 * Compares the arbitrage share of the portfolio with the dip target.
 * action: 'sell' (above target + tolerance), 'below' (under target − tolerance) or 'hold'.
 */
export function arbitrageSignal({ total, arbitrage, dip, tolerance = REBALANCE_TOLERANCE }) {
  if (!(total > 0) || !Number.isFinite(arbitrage) || !Number.isFinite(dip)) return null;
  const target = targetArbitrageShare(dip);
  const share = arbitrage / total;
  const gap = share - target;
  const action = gap > tolerance + 1e-9 ? 'sell' : gap < -tolerance - 1e-9 ? 'below' : 'hold';
  return { target, share, gap, action, targetValue: target * total, sellAmount: Math.max(0, arbitrage - target * total) };
}
