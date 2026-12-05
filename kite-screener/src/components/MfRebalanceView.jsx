import { useEffect, useMemo, useState } from 'react';
import { fetchHistorical, fetchMfHoldings } from '../screener/kiteApi';
import { coinFundUrl, fundCategory, getCachedMetrics, loadMetrics, loadSavedReference, mfReference } from '../screener/mfData';
import {
  REBALANCE_TOLERANCE,
  arbitrageSignal,
  closingHighDip,
  groupHoldings,
  holdingPosition,
  targetArbitrageShare,
} from '../screener/mfPortfolio';
import { NIFTY50_TOKEN } from '../strategy/strategyData';

const RULE_ROWS = Array.from({ length: 26 }, (_, i) => ({ dip: i / 100, target: targetArbitrageShare(i / 100) }));

function pct(value, digits = 1, signed = false) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '–';
  return `${signed && value > 0 ? '+' : ''}${(value * 100).toFixed(digits)}%`;
}

function rupees(value, signed = false) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '–';
  const sign = signed && value > 0 ? '+' : value < 0 ? '−' : '';
  return `${sign}₹${Math.abs(value).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
}

function index(value) {
  return Number.isFinite(value) ? value.toLocaleString('en-IN', { maximumFractionDigits: 2, minimumFractionDigits: 2 }) : '–';
}

function tone(value) {
  if (!Number.isFinite(value) || value === 0) return '';
  return value > 0 ? 'pos-up' : 'pos-down';
}

function isArbitrage(row) {
  return row.category?.label === 'Arbitrage' || (!row.category && /arbitrage/i.test(row.name));
}

/** MF portfolio allocation and the NIFTY 50 dip → arbitrage rebalance signal. */
export default function MfRebalanceView({ embedded }) {
  const [holdings, setHoldings] = useState(() => new Map());
  const [holdingsStatus, setHoldingsStatus] = useState({ loading: false, error: '' });
  const [nifty, setNifty] = useState(null);
  const [niftyStatus, setNiftyStatus] = useState({ loading: false, error: '' });
  const [ref, setRef] = useState(mfReference);
  const [version, setVersion] = useState(0);
  const [refreshNonce, setRefreshNonce] = useState(0);

  useEffect(() => {
    if (!embedded) return;
    loadSavedReference().then(setRef).catch(() => {});
  }, [embedded]);

  useEffect(() => {
    if (!embedded) return undefined;
    const controller = new AbortController();
    const force = refreshNonce > 0;
    setHoldingsStatus({ loading: true, error: '' });
    fetchMfHoldings(controller.signal)
      .then(async (list) => {
        const grouped = groupHoldings(list);
        setHoldings(grouped);
        setHoldingsStatus({ loading: false, error: '' });
        // Coin NAV is often a day newer than Kite's last price.
        await loadMetrics([...grouped.keys()], { force, signal: controller.signal }).catch(() => {});
        if (!controller.signal.aborted) setVersion((v) => v + 1);
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setHoldingsStatus({ loading: false, error: `Could not load MF holdings (${error?.message || 'network error'}).` });
      });
    return () => controller.abort();
  }, [embedded, refreshNonce]);

  useEffect(() => {
    if (!embedded) return undefined;
    const controller = new AbortController();
    setNiftyStatus({ loading: true, error: '' });
    fetchHistorical(NIFTY50_TOKEN, { interval: 'day', days: 366 }, controller.signal)
      .then((candles) => {
        const result = closingHighDip(candles);
        setNifty(result);
        setNiftyStatus({ loading: false, error: result ? '' : 'No NIFTY 50 candles returned.' });
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setNiftyStatus({ loading: false, error: `Could not load NIFTY 50 history (${error?.message || 'network error'}). Is the Kite session active?` });
      });
    return () => controller.abort();
  }, [embedded, refreshNonce]);

  const rows = useMemo(() => {
    const list = [...holdings.values()].map((h) => {
      const pos = holdingPosition(h, getCachedMetrics(h.isin));
      const row = { ...pos, name: h.fund, category: fundCategory(h.isin) };
      return { ...row, arbitrage: isArbitrage(row) };
    });
    return list.sort((a, b) => (b.value ?? -1) - (a.value ?? -1) || a.name.localeCompare(b.name));
    // version re-reads the metrics cache; ref changes categories.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [holdings, version, ref]);

  const missingValue = rows.filter((r) => r.value === null);
  const total = rows.reduce((sum, r) => sum + (r.value ?? 0), 0);
  const invested = rows.reduce((sum, r) => sum + r.invested, 0);
  const pnl = total - invested;
  const arbitrageValue = rows.filter((r) => r.arbitrage).reduce((sum, r) => sum + (r.value ?? 0), 0);

  const categories = useMemo(() => {
    const map = new Map();
    rows.forEach((r) => {
      const label = r.category?.label || (r.arbitrage ? 'Arbitrage' : 'Uncategorised');
      const entry = map.get(label) || { label, group: r.category?.group || '', funds: 0, value: 0, invested: 0, arbitrage: r.arbitrage };
      entry.funds += 1;
      entry.value += r.value ?? 0;
      entry.invested += r.invested;
      map.set(label, entry);
    });
    return [...map.values()].sort((a, b) => b.value - a.value);
  }, [rows]);

  const signal = nifty && total > 0 && !missingValue.length
    ? arbitrageSignal({ total, arbitrage: arbitrageValue, dip: nifty.dip })
    : null;
  const ruleRow = nifty ? Math.min(25, Math.floor(nifty.dip * 100 + 1e-9)) : null;
  const loading = holdingsStatus.loading || niftyStatus.loading;
  const tolerancePp = (REBALANCE_TOLERANCE * 100).toFixed(0);

  return (
    <div className="table-panel positions-view strategy-view mf-view mf-rebalance">
      <div className="strategy-header">
        <div className="strategy-title">
          <span className="eyebrow">Mutual funds · allocation</span>
          <h2>Rebalance</h2>
          <span className="strategy-muted">
            Values at the latest NAV (Coin or Kite, whichever is newer) · NIFTY 50 dip = latest close vs highest close of the last 1 year · rebalance when arbitrage is more than {tolerancePp} pp above target
          </span>
        </div>
        <div className="strategy-actions">
          <button type="button" className="positions-refresh-btn" disabled={loading || !embedded} onClick={() => setRefreshNonce((n) => n + 1)} title="Reload holdings, NAVs and NIFTY 50 history">
            <span className={`positions-refresh-icon${loading ? ' spinning' : ''}`}>↻</span> Refresh
          </button>
        </div>
      </div>

      {!embedded && <div className="strategy-alert strategy-alert-error">Open https://kite.zerodha.com/local-screener with the extension enabled.</div>}
      {holdingsStatus.error && <div className="strategy-alert strategy-alert-error">{holdingsStatus.error}</div>}
      {niftyStatus.error && <div className="strategy-alert strategy-alert-error">{niftyStatus.error}</div>}
      {missingValue.length > 0 && (
        <div className="strategy-alert">
          No NAV for {missingValue.map((r) => r.name).join(', ')}; the rebalance check needs every fund&apos;s value. Use Refresh to retry.
        </div>
      )}

      <div className="mf-rebal-top">
      <div className="mf-rebal-top-main">
      {signal && (
        <div className={`mf-rebal-signal mf-rebal-${signal.action}`}>
          {signal.action === 'sell' && (
            <>
              <strong>Rebalance: sell {rupees(signal.sellAmount)} from arbitrage</strong> and invest it in Large Cap / Flexi Cap.
              <span> Arbitrage is {pct(signal.share)} of the portfolio vs a {pct(signal.target)} target at a {pct(nifty.dip)} NIFTY 50 dip.</span>
            </>
          )}
          {signal.action === 'hold' && (
            <>
              <strong>No rebalance needed.</strong>
              <span> Arbitrage is {pct(signal.share)} vs a {pct(signal.target)} target (within ±{tolerancePp} pp) at a {pct(nifty.dip)} NIFTY 50 dip.</span>
            </>
          )}
          {signal.action === 'below' && (
            <>
              <strong>No selling needed: arbitrage is below target.</strong>
              <span> Arbitrage is {pct(signal.share)} vs a {pct(signal.target)} target ({rupees(signal.targetValue - arbitrageValue)} short) at a {pct(nifty.dip)} NIFTY 50 dip.</span>
            </>
          )}
        </div>
      )}

      <div className="positions-summary mf-holdings-summary">
        <div className="positions-summary-item">
          <span className="positions-summary-label">Portfolio value</span>
          <span className="positions-summary-value">{rupees(rows.length ? total : null)}</span>
          <span className={`mf-rebal-sub ${tone(pnl)}`}>
            {rows.length ? `${rupees(pnl, true)} (${pct(invested > 0 ? pnl / invested : null, 1, true)}) on ${rupees(invested)}` : '–'}
          </span>
        </div>
        <div className="positions-summary-item">
          <span className="positions-summary-label">NIFTY 50 dip from 1Y high</span>
          <span className={`positions-summary-value ${nifty?.dip > 0 ? 'pos-down' : ''}`}>{nifty ? `−${pct(nifty.dip, 2)}` : '–'}</span>
          {nifty ? (
            <>
              <span className="mf-rebal-sub">Now {index(nifty.current)} ({nifty.currentDate})</span>
              <span className="mf-rebal-sub">High {index(nifty.high)} ({nifty.highDate})</span>
            </>
          ) : (
            <span className="mf-rebal-sub">{niftyStatus.loading ? 'Loading…' : '–'}</span>
          )}
        </div>
        <div className="positions-summary-item">
          <span className="positions-summary-label">Arbitrage now</span>
          <span className="positions-summary-value">{rows.length ? pct(total > 0 ? arbitrageValue / total : null) : '–'}</span>
          <span className="mf-rebal-sub">{rows.length ? rupees(arbitrageValue) : '–'}</span>
        </div>
        <div className="positions-summary-item">
          <span className="positions-summary-label">Arbitrage target</span>
          <span className="positions-summary-value">{signal ? pct(signal.target) : '–'}</span>
          <span className="mf-rebal-sub">{signal ? `${rupees(signal.targetValue)} · gap ${pct(signal.gap, 1, true)}` : '–'}</span>
        </div>
      </div>
      </div>

      <RuleTable ruleRow={ruleRow} />
      </div>

        <div className="mf-rebal-main">
          <div className="positions-table-wrap mf-table-wrap mf-rebal-table">
            <table className="positions-table mf-table">
              <thead>
                <tr>
                  <th className="align-left">Category</th>
                  <th>Funds</th>
                  <th>Invested</th>
                  <th>Current value</th>
                  <th>% of portfolio</th>
                </tr>
              </thead>
              <tbody>
                {categories.length === 0 && (
                  <tr><td colSpan={5} className="strategy-empty-row">{holdingsStatus.loading ? 'Loading holdings…' : 'No mutual fund holdings.'}</td></tr>
                )}
                {categories.map((c) => (
                  <tr key={c.label} className={c.arbitrage ? 'mf-rebal-arb-row' : ''}>
                    <td className="align-left">
                      <strong>{c.label}</strong>
                      {c.group && <span className="strategy-muted"> · {c.group}</span>}
                    </td>
                    <td>{c.funds}</td>
                    <td>{rupees(c.invested)}</td>
                    <td>{rupees(c.value)}</td>
                    <td><ShareBar share={total > 0 ? c.value / total : null} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="positions-table-wrap mf-table-wrap mf-rebal-table">
            <table className="positions-table mf-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th className="align-left">Fund</th>
                  <th>Invested</th>
                  <th>Current value</th>
                  <th>P&amp;L</th>
                  <th>P&amp;L %</th>
                  <th>% of portfolio</th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 && (
                  <tr><td colSpan={7} className="strategy-empty-row">{holdingsStatus.loading ? 'Loading holdings…' : 'No mutual fund holdings.'}</td></tr>
                )}
                {rows.map((r, i) => (
                  <tr key={r.isin} className={r.arbitrage ? 'mf-rebal-arb-row' : ''}>
                    <td className="strategy-muted">{i + 1}</td>
                    <td className="align-left mf-fund-cell">
                      <div className="mf-fund-name" title={r.isin}>{r.name}</div>
                      <div className="mf-fund-meta">
                        {(r.category || r.arbitrage) && <span className="positions-badge">{r.category?.label || 'Arbitrage'}</span>}
                        <a className="mf-coin-link" href={coinFundUrl(r.isin)} target="_blank" rel="noopener noreferrer" title="Open in Coin">Coin ↗</a>
                      </div>
                    </td>
                    <td title={`${r.units.toLocaleString('en-IN', { maximumFractionDigits: 3 })} units · folio ${r.folios.join(', ') || '–'}`}>{rupees(r.invested)}</td>
                    <td>{rupees(r.value)}</td>
                    <td className={tone(r.pnl)}>{rupees(r.pnl, true)}</td>
                    <td className={tone(r.pnlPct)}>{pct(r.pnlPct, 1, true)}</td>
                    <td><ShareBar share={r.value !== null && total > 0 ? r.value / total : null} /></td>
                  </tr>
                ))}
              </tbody>
              {rows.length > 0 && (
                <tfoot>
                  <tr>
                    <td />
                    <td className="align-left">Total</td>
                    <td>{rupees(invested)}</td>
                    <td>{rupees(total)}</td>
                    <td className={tone(pnl)}>{rupees(pnl, true)}</td>
                    <td className={tone(pnl)}>{pct(invested > 0 ? pnl / invested : null, 1, true)}</td>
                    <td>100%</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </div>
    </div>
  );
}

const RULE_COLUMNS = 3;
const RULE_ROWS_PER_COLUMN = Math.ceil(RULE_ROWS.length / RULE_COLUMNS);

/** The dip → arbitrage table folded into column pairs to keep it short. */
function RuleTable({ ruleRow }) {
  return (
    <div className="mf-rebal-rule">
      <table className="positions-table mf-table">
        <thead>
          <tr>
            {Array.from({ length: RULE_COLUMNS }, (_, c) => (
              <th key={c} colSpan={2} className={c ? 'mf-rebal-rule-sep' : ''}>Dip → Arbitrage</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: RULE_ROWS_PER_COLUMN }, (_, r) => (
            <tr key={r}>
              {Array.from({ length: RULE_COLUMNS }, (_, c) => {
                const i = c * RULE_ROWS_PER_COLUMN + r;
                const row = RULE_ROWS[i];
                const current = i === ruleRow ? ' mf-rebal-rule-current' : '';
                const sep = c ? ' mf-rebal-rule-sep' : '';
                return row ? [
                  <td key={`d${c}`} className={`${sep}${current}`}>{`${i}%${i === 25 ? '+' : ''}`}</td>,
                  <td key={`t${c}`} className={current}>{pct(row.target)}</td>,
                ] : [<td key={`d${c}`} className={sep} />, <td key={`t${c}`} />];
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ShareBar({ share }) {
  if (share === null || !Number.isFinite(share)) return '–';
  return (
    <span className="mf-rebal-share">
      <span className="mf-rebal-share-bar"><span style={{ width: `${Math.min(100, share * 100)}%` }} /></span>
      {pct(share)}
    </span>
  );
}
