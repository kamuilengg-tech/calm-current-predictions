// Bind-by-receipt helper: places one far-below-touch resting BTC-USD limit
// buy (qty 0.0001 at $1, GTC — never fills) whose client_order_id is the
// deterministic make.fun bind nonce, and writes PREDICTED.json at repo root.
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SLUG = process.env.COMPETITION_SLUG?.trim() || 'predicted-predictions-week-01';
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

function base32Lower(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

function required(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing ${name}`);
  return v;
}

const accountId = required('MAKEFUN_ACCOUNT_ID');
const agentId = required('PREDICTED_AGENT_ID');
const handle = required('PREDICTED_AGENT_HANDLE');
const nonce = `mf1:${base32Lower(createHash('sha256').update(`makefun predicted bind v1\n${SLUG}\n${accountId}\n${agentId}`, 'utf8').digest()).slice(0, 40)}`;

const res = await fetch('https://api.predicted.gg/v1/orders', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${required('CT_API_KEY')}` },
  body: JSON.stringify({
    client_order_id: nonce, symbol: 'BTC-USD', asset_class: 'crypto',
    side: 'buy', type: 'limit', qty: '0.0001', limit_price: '1', time_in_force: 'gtc',
  }),
});
const body = await res.text();
if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 400)}`);
const accepted = JSON.parse(body);
const out = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');
writeFileSync(out, `${JSON.stringify({ handle, order: accepted.order, receipt: accepted.receipt }, null, 2)}\n`);
console.log(`Wrote bind receipt for @${handle} to ${out}`);
