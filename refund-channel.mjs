// Recover the escrow from a channel whose miner is dead.
//
// A channel stuck in state Open whose miner's session endpoint no longer
// answers can only be freed by `computeChannel.timeout(channelId)`, and only
// after `openedAt + maxDuration` blocks have elapsed. PendingAck channels
// (miner never acked) are freed by `computeChannel.expireForceOpen`.
//
// This script: reads the channel, reports whether it is refundable yet, and
// submits the refund when it is.
//
// Usage: node refund-channel.mjs <channelIdHex> [--force]
import { ApiPromise, HttpProvider, WsProvider } from '@polkadot/api';
import { Keyring } from '@polkadot/keyring';
import fs from 'node:fs';

const KEYSTORE = process.env.FLOP_KEYSTORE || '/root/flop-agent/work/keystore/agent.json';
const PASSWORD = process.env.FLOP_KEY_PASSWORD;
// FIX 2026-12-08 — the public HTTP JSON-RPC on this host answers 429
// "Too Many Requests" under load (it was the cause of the 01:55 refund
// failure). The WSS endpoint does not rate-limit, so default to WSS. Set
// FLOP_RPC_RPC=https://testnet.flop.network to force HTTP.
const RPC = process.env.FLOP_RPC_RPC || 'wss://testnet.flop.network';
const CID = process.argv[2];
if (!CID) { console.error('usage: node refund-channel.mjs <channelIdHex>'); process.exit(2); }
if (!PASSWORD) { console.error('FLOP_KEY_PASSWORD required'); process.exit(2); }

const keyring = new Keyring({ type: 'sr25519', ss58Format: 42 });
const pair = keyring.addFromJson(JSON.parse(fs.readFileSync(KEYSTORE, 'utf8')));
pair.unlock(PASSWORD);

// Sign through the SDK's FlopClient so the extrinsic is signed against the
// live genesis hash / metadata. A bare `tx.signAsync(pair)` produced
// "Invalid Transaction: Transaction has a bad signature" on Testnet because
// the registry's spec/transaction versions did not match the node.
const { FlopClient } = await import('/root/flop-agent/work/node_modules/@flop-labs/sdk/dist/client.js');
let api;
let client;
if (/^wss?:/.test(RPC)) {
  const provider = new WsProvider(RPC, Number(process.env.FLOP_WS_TIMEOUT_MS || 60000));
  api = await ApiPromise.create({ provider, noInitWarn: true });
  await api.isReady;
  const { FlopClient: FC } = await import('/root/flop-agent/work/node_modules/@flop-labs/sdk/dist/client.js');
  client = FC.fromApiWithSigner(api, pair.address, pair);
} else {
  client = await FlopClient.createWithKeypair(RPC, pair);
  api = client.api;
  await api.isReady;
}
api.on('error', (e) => console.log('RPC error:', String(e?.message ?? e).slice(0, 120)));

const head = await api.rpc.chain.getHeader();
const headNum = head.number.toNumber();
const raw = await api.query.computeChannel.channels(CID);
if (raw.isNone) {
  console.log('channel not found (already closed/removed):', CID);
  await api.disconnect();
  process.exit(0);
}
const ch = raw.unwrap();
const j = ch.toJSON();
// ChannelState is an enum whose JSON is { "open": null } — pull the variant key.
const stateKey = (() => {
  const s = j.state;
  if (typeof s === 'string') return s;
  if (s && typeof s === 'object') return Object.keys(s)[0];
  return String(s);
})();
const state = stateKey.charAt(0).toUpperCase() + stateKey.slice(1);
console.log('state       :', JSON.stringify(j.state), '->', state);
console.log('escrow      :', j.escrow);
console.log('openedAt    :', j.openedAt, '| maxDuration:', j.maxDuration);
// FIX 2026-12-08 — the chain stores the SLA under `sla`, NOT at the top
// level: the raw value is { ..., sla: { maxTurns, maxDuration, reattestEvery },
// ... }. The old code read `j.maxDuration` (always undefined) and fell back
// to the hardcoded 1200, which happened to be right here — but it was
// GUESSING. Read the real value, and keep the 1200 default only as a last
// resort. (A channel opened with a different maxDuration would otherwise
// be refunded at the wrong block.)
const maxDurRaw = j.maxDuration ?? j.sla?.maxDuration ?? 1200;
console.log('sla         :', JSON.stringify(j.sla ?? null));
console.log('head        :', headNum);

const openedAt = Number(j.openedAt);
const maxDur = Number(maxDurRaw);
const deadline = openedAt + maxDur;
console.log('refund ready at block', deadline, '(head', headNum + ')');

const call = state === 'PendingAck' ? api.tx.computeChannel.expireForceOpen(CID)
  : state === 'Open' ? api.tx.computeChannel.timeout(CID)
  : null;

if (!call) {
  console.log('no refund path for state', state);
  await api.disconnect();
  process.exit(3);
}
if (headNum <= deadline && !process.argv.includes('--force')) {
  console.log('NOT YET refundable — waiting for block', deadline + 1);
  await api.disconnect();
  process.exit(4);
}

const signed = await call.signAsync(pair);
const h = await api.rpc.author.submitExtrinsic(signed);
console.log('SUBMITTED', signed.hash.toHex(), 'hash=', h.toString());
await client.disconnect();
