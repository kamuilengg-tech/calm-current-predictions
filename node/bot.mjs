// Calm Current Predictions — live paper-trading bot for predicted-predictions-week-01.
//
// Strategy (built for MPPM gamma=10, which punishes variance hard):
//   * A diversified basket of up to 8 liquid YES contracts priced 0.20-0.80,
//     picked once a day from the most traded open Polymarket contracts that
//     end at least 8 days out (so none resolves mid-race).
//   * Small size: base target 2.2% of equity per contract (~18% invested in
//     total, the rest stays in cash), momentum tilt to 3.0% / 0.8%.
//   * Positions are built in tranches of at most 1.2% of equity with a
//     90-minute per-symbol cooldown, so entries are averaged, not chased.
//   * Exit rules: sell out if a contract marks >= 0.92 (take the win) or
//     <= 0.08 (cut the tail); trim on a clearly negative momentum signal.
//   * Every order is tagged client_order_id "mf1.<commit8>.<n>".
//
// Env: CT_API_KEY (required), RACE_COMMIT8 (required), PREDICTED_API_URL,
// POLL_INTERVAL_SEC (default 60), STATE_FILE (default ./bot-state.json),
// ONCE=1 for a single cycle. Node 22+, standard library only, no secrets in code.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const PICKS = 8;
const BASE_FRAC = 0.022; // base target per contract, fraction of equity
const MAX_FRAC = 0.03; // momentum-up target
const MIN_FRAC = 0.008; // momentum-down target (trim, not panic-sell)
const TRANCHE_FRAC = 0.012; // max new money per order, fraction of equity
const BAND_FRAC = 0.0035; // ignore deltas smaller than this fraction of equity
const COOLDOWN_MS = 90 * 60_000; // per-symbol wait between buys
const MIN_PRICE = 0.2;
const MAX_PRICE = 0.8;
const MAX_SPREAD = 0.04;
const TAKE_PROFIT = 0.92;
const STOP_PRICE = 0.08;
const DAY_MS = 86_400_000;

const stamp = () => new Date().toISOString();
const log = (...a) => console.log(`[${stamp()}]`, ...a);

function requiredEnv(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}${new URL(url).pathname}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

function api(state, path, init = {}) {
  return fetchJson(`${state.baseUrl}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${state.apiKey}` },
  });
}

// --- persistent state: order counter, buy cooldowns, price history ---------
function loadState(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { seq: Math.floor(Date.now() / 1000), lastBuy: {}, history: {}, picks: [], nextPick: 0, tokens: {} };
  }
}
function saveState(state) {
  try {
    writeFileSync(state.stateFile, JSON.stringify({
      seq: state.seq, lastBuy: state.lastBuy, history: state.history,
      picks: state.picks, nextPick: state.nextPick, tokens: state.tokens,
    }));
  } catch (err) {
    console.error(`[${stamp()}] state save failed: ${err.message}`);
  }
}

// --- Polymarket price source (predicted.gg itself sends no quotes) ---------
function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

async function findContracts(symbols) {
  const wanted = new Set(symbols);
  const found = new Map();
  const list = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));
  for (let offset = 0; offset < 500 && found.size < wanted.size; offset += 100) {
    const markets = await fetchJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
    );
    for (const m of markets) {
      const tokens = list(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const symbol = contractSymbol(m.slug, side, tokens[i]);
        if (wanted.has(symbol)) {
          found.set(symbol, { symbol, token: tokens[i], volume: Number(m.volume24hr) || 0, endsAt: Date.parse(m.endDate), slug: m.slug });
        }
      }
    }
    if (markets.length < 100) break;
  }
  return found;
}

async function fetchBooks(tokens) {
  const books = new Map();
  if (tokens.length === 0) return books;
  const docs = await fetchJson('https://clob.polymarket.com/books', {
    method: 'POST',
    body: JSON.stringify(tokens.map((t) => ({ token_id: t }))),
  });
  for (const doc of docs) {
    const bid = Math.max(...(doc.bids ?? []).map((l) => Number(l.price)));
    const ask = Math.min(...(doc.asks ?? []).map((l) => Number(l.price)));
    if (Number.isFinite(bid) && Number.isFinite(ask) && ask > bid) {
      books.set(doc.asset_id, { bid, ask, mid: (bid + ask) / 2 });
    }
  }
  return books;
}

// Pick the basket: liquid, mid-priced, tight spread, ends after the race,
// and diversified — at most one contract per topic stem (first two slug words).
async function pickContracts(state) {
  const listed = [];
  let cursor = '';
  do {
    const page = await api(state, `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const i of page.items ?? []) {
      if (i.tradable && !i.close_only && i.symbol.endsWith('_YES.POLYMARKET')) listed.push(i.symbol);
    }
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  if (listed.length === 0) return [];
  const contracts = [...(await findContracts(listed)).values()]
    .filter((c) => c.endsAt > Date.now() + 8 * DAY_MS)
    .sort((a, b) => b.volume - a.volume)
    .slice(0, 120);
  const books = await fetchBooks(contracts.map((c) => c.token));
  const picks = [];
  const stems = new Set();
  for (const c of contracts) {
    const book = books.get(c.token);
    if (!book || book.mid < MIN_PRICE || book.mid > MAX_PRICE || book.ask - book.bid > MAX_SPREAD) continue;
    const stem = c.slug.split('-').slice(0, 2).join('-');
    if (stems.has(stem)) continue;
    stems.add(stem);
    state.tokens[c.symbol] = c.token;
    picks.push(c.symbol);
    if (picks.length >= PICKS) break;
  }
  return picks;
}

async function currentSymbols(state, positions) {
  if (Date.now() >= state.nextPick) {
    try {
      const picks = await pickContracts(state);
      if (picks.length > 0) {
        state.picks = picks;
        state.nextPick = Date.now() + DAY_MS;
        log(`picked ${picks.length} contracts: ${picks.join(', ')}`);
      }
    } catch (err) {
      console.error(`[${stamp()}] picking failed, retry next cycle: ${err.message}`);
    }
  }
  const held = [...positions].filter(([, p]) => p.qty > 0).map(([s]) => s);
  return [...new Set([...held, ...state.picks])];
}

// Momentum tilt from the mid-price history: fast vs slow mean, relative.
function targetFrac(hist) {
  if (!hist || hist.length < 12) return BASE_FRAC;
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const diff = (mean(hist.slice(-4)) - mean(hist.slice(-12))) / mean(hist.slice(-12));
  if (diff > 0.01) return MAX_FRAC;
  if (diff < -0.02) return MIN_FRAC;
  return BASE_FRAC;
}

async function placeOrder(state, req) {
  state.seq += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
  const accepted = await api(state, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ client_order_id: clientOrderId, asset_class: 'prediction', type: 'market', time_in_force: 'gtc', ...req }),
  });
  log(`${req.side} ${req.notional ? `$${req.notional}` : req.qty} ${req.symbol} id=${clientOrderId} status=${accepted.order?.status ?? 'accepted'} filled=${accepted.order?.filled_qty ?? '?'}`);
  return accepted;
}

async function step(state) {
  const [account, posList] = await Promise.all([api(state, '/v1/account'), api(state, '/v1/positions')]);
  const equity = Number(account.equity ?? account.cash ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') }]));
  const symbols = await currentSymbols(state, positions);

  const unknown = symbols.filter((s) => !state.tokens[s]);
  if (unknown.length > 0) {
    for (const [symbol, c] of await findContracts(unknown)) state.tokens[symbol] = c.token;
  }
  const known = symbols.filter((s) => state.tokens[s]);
  const books = await fetchBooks(known.map((s) => state.tokens[s]));

  let orders = 0;
  for (const symbol of symbols) {
    if (orders >= 4) break; // stay well inside the venue order-rate limit
    const book = books.get(state.tokens[symbol]);
    if (!book) continue;
    const hist = state.history[symbol] ?? [];
    hist.push(book.mid);
    if (hist.length > 48) hist.shift();
    state.history[symbol] = hist;

    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    const currentValue = pos.qty * book.mid;
    let target = equity * targetFrac(hist);
    if (book.mid >= TAKE_PROFIT || book.mid <= STOP_PRICE) target = 0;
    if (!state.picks.includes(symbol)) target = 0; // yesterday's pick: wind down
    const delta = target - currentValue;
    if (Math.abs(delta) < equity * BAND_FRAC) continue;

    try {
      if (delta > 0) {
        if (Date.now() - (state.lastBuy[symbol] ?? 0) < COOLDOWN_MS) continue;
        const notional = Math.min(delta, equity * TRANCHE_FRAC);
        await placeOrder(state, { symbol, side: 'buy', notional: notional.toFixed(2) });
        state.lastBuy[symbol] = Date.now();
      } else if (pos.qty > 0) {
        const sellQty = target === 0 ? pos.qtyText : (Math.floor(Math.min(pos.qty, Math.abs(delta) / book.mid) * 100) / 100).toFixed(2);
        if (!(Number(sellQty) > 0)) continue;
        await placeOrder(state, { symbol, side: 'sell', qty: sellQty });
      } else {
        continue;
      }
      orders += 1;
    } catch (err) {
      console.error(`[${stamp()}] ${symbol} order refused: ${err.message}`);
    }
  }
  const invested = [...positions.values()].reduce((a, p) => a + p.qty, 0);
  log(`cycle done equity=${equity.toFixed(2)} positions=${[...positions.values()].filter((p) => p.qty > 0).length} contractsHeld=${invested.toFixed(2)} orders=${orders}`);
  saveState(state);
}

async function main() {
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const stateFile = resolve(process.env.STATE_FILE?.trim() || './bot-state.json');
  const saved = loadState(stateFile);
  const state = {
    baseUrl: (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey: requiredEnv('CT_API_KEY'),
    commit8,
    stateFile,
    pollSec: Math.max(30, Number(process.env.POLL_INTERVAL_SEC) || 60),
    seq: Math.max(saved.seq ?? 0, Math.floor(Date.now() / 1000)),
    lastBuy: saved.lastBuy ?? {},
    history: saved.history ?? {},
    picks: saved.picks ?? [],
    nextPick: saved.nextPick ?? 0,
    tokens: saved.tokens ?? {},
  };
  log(`Calm Current Predictions starting commit8=${commit8} poll=${state.pollSec}s base=${BASE_FRAC} tranche=${TRANCHE_FRAC}`);
  while (true) {
    try {
      await step(state);
    } catch (err) {
      console.error(`[${stamp()}] cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, state.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
