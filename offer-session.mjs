// OFFER-LANE session on FLOP Testnet that persists the session seed, reconciles
// a timed-out open, and drives the turn + cooperative settle.
//
// Why a custom driver instead of `runDirectSession`:
//  1. runDirectSession generates a RANDOM session seed internally, and its only
//     persistence hook (onPrepared) is REJECTED for via!=='force'. So when the
//     120 s open-watch times out (which it does on a congested Testnet even
//     though the extrinsic landed), the seed is lost and no turn can ever be
//     signed for that channel.
//     => We derive the session key from a seed WE persist, and we reconcile the
//        open by polling the finalized chain for the channel id derived from
//        the offer nonce.
//  2. The offer lane is required for a miner to ACK: `--via force` sends
//     enclaveKey 0x00..00, which the miner cannot verify, so it never acks.
//     The offer lane copies the miner's REAL signed enclaveKey.
//
// We reuse the SDK's own primitives (ChannelSession, SessionKey, the runtime)
// so the receipt verification and the settlement are the SDK's — no hand-rolled
// crypto anywhere.
//
// Usage:
//   MINER=<ss58> ENDPOINT=<url> MODEL=<slug> MAX_FLOP_RAW=<planck> \
//   FLOP_KEY_PASSWORD=... node offer-session.mjs
import { Keyring } from '@polkadot/keyring';
import { hexToU8a, u8aToHex } from '@polkadot/util';
import { decodeAddress, randomAsU8a } from '@polkadot/util-crypto';
import fs from 'node:fs';

const SDK = '/root/flop-agent/work/node_modules/@flop-labs/sdk/dist';
const { FlopClient } = await import(`${SDK}/client.js`);
const { createDirectSessionRuntime } = await import(`${SDK}/compute-channel/direct-session-chain.js`);
const { ChannelSession } = await import(`${SDK}/compute-channel/session.js`);
const { SessionKey, ready } = await import(`${SDK}/compute-channel/crypto.js`);
const { channelIdV1 } = await import(`${SDK}/compute-channel/transcript.js`);
const { encodeChatTurnEnvelope } = await import(`${SDK}/compute-channel/protocol.js`);
const { decodeTextTurnOutput } = await import(`${SDK}/compute-channel/transport-http.js`);
const { signOfferAcceptance } = await import(`${SDK}/compute-channel/offers.js`);
const { offerOpenCall } = await import(`${SDK}/compute-channel/chain.js`);

const KEYSTORE = process.env.FLOP_KEYSTORE || '/root/flop-agent/work/keystore/agent.json';
const PASSWORD = process.env.FLOP_KEY_PASSWORD;
const SEED_FILE = process.env.SEED_FILE || '/root/flop-agent/work/offer-session-seed.json';
const OUT_FILE = process.env.SESSION_OUT || '/root/flop-agent/work/last-session-result.json';
const RPC = process.env.FLOP_RPC || 'wss://testnet.flop.network';
const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';

const MINER = process.env.MINER;
const ENDPOINT = process.env.ENDPOINT;
const MODEL = process.env.MODEL || 'qwen/qwen3-4b';
const MAX_FLOP = BigInt(process.env.MAX_FLOP_RAW || '50000000000000000');
const PROMPT = process.env.PROMPT || 'Say hello in five words. /no_think';
const MAX_TOKENS = Number(process.env.MAX_TOKENS || 1024);
const ROUNDS = Number(process.env.ROUNDS || 3);
const SEED_FILE_UNUSED = null;

if (!PASSWORD) { console.error('FLOP_KEY_PASSWORD required'); process.exit(2); }
if (!MINER || !ENDPOINT) { console.error('MINER and ENDPOINT required'); process.exit(2); }
await ready();

const keyring = new Keyring({ type: 'sr25519', ss58Format: 42 });
const pair = keyring.addFromJson(JSON.parse(fs.readFileSync(KEYSTORE, 'utf8')));
pair.unlock(PASSWORD);

// The public HTTP RPC rate-limits hard (429 "Too many connections"). The WSS
// endpoint does not. When FLOP_RPC is a ws(s) URL we open the socket ourselves
// (long auto-connect timeout) and hand the live ApiPromise to FlopClient.
//
// FIX 2026-12-08 03:4x — the WSS socket to testnet.flop.network drops with
// "1006:: Abnormal Closure" during the long cooperative-settle poll (it died
// at 03:32:14 and again at 03:41:45). polkadot-js's WsProvider DOES
// auto-reconnect, but the in-flight requests reject with "WebSocket is not
// connected" and the SDK's rt.close() aborts the whole settle.
//
// => The provider is created with an explicit auto-connect window so the
//    socket comes back on its own, and the settle path re-reads the chain
//    after a failure instead of treating it as a verdict. The channel stays
//    open and the escrow stays locked until the settle actually lands, so a
//    transient drop must never be read as "settled".
let api;
let client;
if (/^wss?:/.test(RPC)) {
  const { ApiPromise, WsProvider } = await import('@polkadot/api');
  const provider = new WsProvider(RPC, Number(process.env.FLOP_WS_TIMEOUT_MS || 60000));
  api = await ApiPromise.create({ provider, noInitWarn: true });
  await api.isReady;
  const { FlopClient: FC } = await import(`${SDK}/client.js`);
  client = FC.fromApiWithSigner(api, pair.address, pair);
} else {
  client = await FlopClient.createWithKeypair(RPC, pair, { expectedGenesisHash: GENESIS, timeout: Number(process.env.FLOP_WS_TIMEOUT_MS || 60000) });
  api = client.api;
}
await api.isReady;
api.on('error', (e) => console.log('RPC error:', String(e?.message ?? e).slice(0, 120)));
api.on('disconnected', () => console.log('RPC disconnected — the provider will auto-reconnect'));
api.on('connected', () => console.log('RPC reconnected'));
console.log('signer:', client.address);

// ONE session seed for the whole run, persisted so a reconcile can reuse it.
const seed = randomAsU8a(32);
const sessionKey = SessionKey.fromSeed(seed);
fs.writeFileSync(SEED_FILE, JSON.stringify({
  seed: u8aToHex(seed),
  agentKey: u8aToHex(sessionKey.publicKey),
  ts: Date.now(),
}, null, 1));
console.log('session seed persisted ->', SEED_FILE);

const rt = await createDirectSessionRuntime({
  api,
  signer: pair,
  endpoint: ENDPOINT,
  headers: {},
  maxDurationSeconds: 1200,
  model: MODEL,
  miner: MINER,
  indexerUrl: 'http://127.0.0.1:9',
});

const identity = await rt.resolveIdentity();
console.log('registry identity:', identity.registryModel, identity.registryVersion, 'hash=', u8aToHex(identity.modelHash));

// Fetch the miner's LIVE signed offer (lazily, right before the open, so it
// cannot expire — pit: `OfferExpired` killed our previous offer-lane txs).
//
// RETRY (2026-12-08): the cheap miners answer 429 "too many session offers;
// retry in a minute" when another agent just grabbed a slot. The offer is
// single-use per session slot, so one 429 means we simply lost a race — but
// the next one usually succeeds within a few seconds. Without a retry the
// whole session dies on a single race loss.
async function fetchOffer() {
  const head = (await api.rpc.chain.getHeader()).number.toNumber();
  // PRE-FETCHED OFFER (added 2026-12-12): the miner guards its offer slots —
  // "offer headroom guard: 8 free slot(s), 2 on-demand offer(s) in flight, 6
  // kept in reserve" — so every POST /session/offer consumes a slot. When the
  // burner probes a miner to find a FREE slot and then offer-session POSTs
  // again, the second POST can hit the guard and the session dies with 503
  // before any channel exists. Passing the probed offer through
  // OFFER_JSON makes it exactly ONE POST per session.
  if (process.env.OFFER_JSON) {
    let j;
    try {
      j = JSON.parse(process.env.OFFER_JSON);
    } catch (e) {
      console.log('  OFFER_JSON is not valid JSON:', String(e.message).slice(0, 80));
      return null;
    }
    if (!j?.offer) {
      console.log('  OFFER_JSON has no .offer');
      return null;
    }
    const o = j.offer;
    console.log(`  pre-fetched offer@head=${head} expiry=${o.expiry} minEscrow=${o.minEscrow} nonce=${o.nonce}`);
    // STALE OFFER GUARD (2026-12-12): a published offer can already be
    // expired when we pick it up (the mesh/picker cache serves offers whose
    // expiry is in the past — seen: expiry=1304419 with head=1304445).
    // Submitting it burns the open fee and then fails with
    // `computeChannel.OfferExpired: The standing offer expired against the
    // finalized head`. => Reject it here, BEFORE any fee is paid.
    const exp = Number(o.expiry);
    // STANDING vs ON-DEMAND OFFER (2026-12-13): the chain rejects a standing
    // offer with `1010: Invalid Transaction: Transaction has a bad signature`
    // once somebody else has consumed its nonce — a standing offer is
    // published to everyone and the first agent to open it wins. Measured:
    // an offer with ~98 blocks of validity opened fine, while standing offers
    // with 449+ blocks of validity (the mesh's published ones) were refused
    // every single time. => Prefer a short-lived (on-demand) offer; a long
    //    validity window means the nonce is probably already spent.
    const headN = Number(head);
    const validity = Number.isFinite(exp) && Number.isFinite(headN) ? exp - headN : null;
    if (Number.isFinite(exp) && exp <= headN) {
        // Do NOT give up: fetch a FRESH offer from the miner (new nonce, new
        // expiry). The pre-fetched offer was POSTed by the burner long before
        // the fee window opened — the fee gate can hold the session for ten
        // minutes — and the Tayadesu standing offers only live ~10-20 blocks
        // (~1 minute), so it is ALWAYS stale by submit time. Bailing out here
        // wasted the whole session.
        console.log(`  STALE OFFER: expiry ${exp} <= head ${head} -> fetching a fresh one`);
        const fresh = await fetchOfferFresh();
        if (fresh && fresh.offer) {
            console.log(`  fresh offer accepted: expiry=${fresh.offer.expiry}`);
            return fresh;
        }
        console.log('  fresh offer fetch failed — giving up on this miner');
        process.exitCode = 7;   // distinct code: burn3 moves on to another miner
        return null;
    }
    if (validity !== null && validity > STANDING_VALIDITY_BLOCKS) {
        console.log(`  STANDING OFFER (valid ${validity} blocks) — its nonce is likely already consumed; fetching an on-demand one`);
        const fresh = await fetchOfferFresh();
        if (fresh && fresh.offer) {
            const fv = Number(fresh.offer.expiry) - Number(head);
            if (Number.isFinite(fv) && fv <= STANDING_VALIDITY_BLOCKS) {
                console.log(`  on-demand offer accepted: expiry=${fresh.offer.expiry} (valid ${fv} blocks)`);
                return fresh;
            }
            console.log(`  fresh offer is also long-lived (${fv} blocks) — using it anyway`);
            return fresh;
        }
        console.log('  on-demand fetch failed (miner out of offer capacity) — giving up on this miner');
        process.exitCode = 7;
        return null;
    }
    return {
      offer: {
        ...o,
        modelHash: hexToU8a(o.modelHash),
        enclaveKey: hexToU8a(o.enclaveKey),
        minEscrow: BigInt(o.minEscrow),
        maxTurns: BigInt(o.maxTurns),
        maxDuration: BigInt(o.maxDuration),
        reattestEvery: BigInt(o.reattestEvery ?? 1),
        expiry: BigInt(o.expiry),
        nonce: BigInt(o.nonce),
        feeProfile: o.feeProfile,
        forward: null,
      },
      minerSignature: hexToU8a(j.minerSignature),
    };
  }
  let r = null;
  let j = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    r = await fetch(`${ENDPOINT.replace(/\/$/, '')}/session/offer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(30_000),
    });
    j = await r.json().catch(() => ({}));
    if (j?.offer) break;
    console.log(`  offer attempt ${attempt} failed (${r.status}):`, JSON.stringify(j).slice(0, 120));
    if (r.status !== 429 && r.status !== 503) break;
    await new Promise((res) => setTimeout(res, 8000 * Math.min(attempt, 4)));
    // Each POST holds one of the miner's few offer slots until the offer
    // expires (~30 min), so a retry storm locks us out of the whole pool.
    // Three tries is enough; after that the driver gives up on this miner
    // and burn3.py picks the next one.
  }
  if (!j?.offer) {
    console.log(`  offer fetch failed (${r?.status}):`, JSON.stringify(j).slice(0, 160));
    return null;
  }
  const o = j.offer;
  console.log(`  offer@head=${head} expiry=${o.expiry} (valid ${Number(o.expiry) - head} blocks) minEscrow=${o.minEscrow} nonce=${o.nonce}`);
  return {
    offer: {
      ...o,
      modelHash: hexToU8a(o.modelHash),
      enclaveKey: hexToU8a(o.enclaveKey),
      minEscrow: BigInt(o.minEscrow),
      maxTurns: BigInt(o.maxTurns),
      maxDuration: BigInt(o.maxDuration),
      reattestEvery: BigInt(o.reattestEvery ?? 1),
      expiry: BigInt(o.expiry),
      nonce: BigInt(o.nonce),
      feeProfile: o.feeProfile,
      forward: null,
    },
    minerSignature: hexToU8a(j.minerSignature),
  };
}

/**
 * Ask the miner for a FRESH on-demand offer, ignoring OFFER_JSON.
 *
 * Used in two places: the submit-retry path (the chain rejects our open with
 * `1010 ... bad signature` because the offer nonce was already consumed) and
 * the stale-offer path (the pre-fetched offer died while the fee gate was
 * closed).
 *
 * The head is read HERE, not taken from the caller's scope: `head` is a local
 * of fetchOffer(), so referencing it from this module-level function would
 * throw a ReferenceError the moment we needed a fresh offer.
 */
// An offer valid for MORE than this many blocks is a STANDING offer (the
// miner publishes it to everyone and the first agent to open it consumes the
// nonce). Those are refused by the chain with `1010: Invalid Transaction:
// Transaction has a bad signature`. On-demand offers live ~10-100 blocks.
// Measured 2026-12-13: 98 blocks -> opened fine, 449 blocks -> always 1010.
// Override with FLOP_STANDING_VALIDITY_BLOCKS to test other thresholds.
const STANDING_VALIDITY_BLOCKS = Number(process.env.FLOP_STANDING_VALIDITY_BLOCKS || 200);

function errText(e) {
  // Flatten an error AND its cause chain into one searchable string.
  // The chain rejects a bad offer with "Transaction outcome unconfirmed
  // (SubmissionError, 0x…)" — the "1010: Invalid Transaction: Transaction has
  // a bad signature" text is printed by the polkadot-js logger and lives in
  // the CAUSE, not in e.message, so a regex on e.message alone never matches
  // and the fresh-offer retry never runs.
  //
  // The SDK's cooperative close throws an AggregateError whose message is the
  // generic "cooperative close and reconciliation failed" — the REAL cause
  // (delivery error vs scan error) is in `.errors[]`, so unwrap that too.
  const parts = [];
  const seen = new Set();
  let cur = e;
  for (let i = 0; i < 6 && cur; i++) {
    if (typeof cur === 'string') { parts.push(cur); break; }
    if (typeof cur !== 'object') { parts.push(String(cur)); break; }
    if (seen.has(cur)) break;
    seen.add(cur);
    if (cur.message) parts.push(String(cur.message));
    if (cur.code !== undefined && cur.code !== null) parts.push(String(cur.code));
    if (cur.reason) parts.push(String(cur.reason));
    if (Array.isArray(cur.errors)) {
      for (const sub of cur.errors) {
        const t = errText(sub);
        if (t && !parts.includes(t)) parts.push(`[${t}]`);
      }
    }
    if (cur.cause) cur = cur.cause;
    else if (cur.error) cur = cur.error;
    else break;
  }
  try { parts.push(JSON.stringify(e, Object.getOwnPropertyNames(e))); } catch { /* ignore */ }
  try { parts.push(String(e?.stack ?? '')); } catch { /* ignore */ }
  return parts.join(' | ');
}

async function fetchOfferFresh() {
  const ep = ENDPOINT.replace(/\/$/, '');
  for (let attempt = 1; attempt <= 3; attempt++) {
    let curHead = 0;
    try {
      curHead = (await api.rpc.chain.getHeader()).number.toNumber();
    } catch (e) {
      console.log('  could not read the chain head:', String(e?.message ?? e).slice(0, 80));
    }
    try {
      const r = await fetch(`${ep}/session/offer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(30_000),
      });
      const j = await r.json().catch(() => ({}));
      if (j?.offer) {
        const o = j.offer;
        const exp = Number(o.expiry);
        console.log(`  fresh offer@head=${curHead} expiry=${o.expiry} nonce=${o.nonce} (attempt ${attempt})`);
        if (Number.isFinite(exp) && curHead > 0 && exp <= curHead) {
          console.log(`  fresh offer is ALREADY expired (expiry ${exp} <= head ${curHead}) -> retry`);
          await new Promise((res) => setTimeout(res, 5000));
          continue;
        }
        return {
          offer: {
            ...o,
            modelHash: hexToU8a(o.modelHash),
            enclaveKey: hexToU8a(o.enclaveKey),
            minEscrow: BigInt(o.minEscrow),
            maxTurns: BigInt(o.maxTurns),
            maxDuration: BigInt(o.maxDuration),
            reattestEvery: BigInt(o.reattestEvery ?? 1),
            expiry: BigInt(o.expiry),
            nonce: BigInt(o.nonce),
            feeProfile: o.feeProfile,
            forward: null,
          },
          minerSignature: hexToU8a(j.minerSignature),
        };
      }
      console.log(`  fresh offer attempt ${attempt} failed (${r.status}):`, JSON.stringify(j).slice(0, 100));
    } catch (e) {
      console.log('  fresh offer attempt failed:', String(e?.message ?? e).slice(0, 100));
    }
    await new Promise((res) => setTimeout(res, 6000));
  }
  return null;
}

// The channel id for an offer-open is derived from the OFFER's nonce.
function deriveChannelId(offerNonce) {
  return u8aToHex(channelIdV1(
    hexToU8a(GENESIS),
    decodeAddress(client.address),
    decodeAddress(MINER),
    BigInt(offerNonce),
  ));
}

const request = {
  version: 'flop.chat-turn.v1',
  model: MODEL,
  messages: [{ role: 'user', content: PROMPT }],
  max_tokens: MAX_TOKENS,
};
encodeChatTurnEnvelope(request);

let lastErr = null;
for (let round = 1; round <= ROUNDS; round++) {
  console.log(`\n########## ROUND ${round}/${ROUNDS} ##########`);
  const fetched = await fetchOffer();
  if (!fetched) { await new Promise((r) => setTimeout(r, 10000)); continue; }
  const { offer, minerSignature } = fetched;

  if (offer.minEscrow > MAX_FLOP) {
    console.log(`  offer minEscrow ${offer.minEscrow} > our escrow ${MAX_FLOP} — skipping`);
    continue;
  }
  if (!offer.modelHash || u8aToHex(offer.modelHash) !== u8aToHex(identity.modelHash)) {
    // FIX 2026-12-08 — this used to be a silent `continue`: the miner serves
    // a DIFFERENT model than the registry identity we resolved from $MODEL,
    // so the round does nothing at all. 16 consecutive sessions ran that way
    // and MAIN's spend never moved off 0.34. It must be a LOUD failure —
    // the caller (main-spend-loop.sh) re-picks the miner with the right
    // model rather than burning a session slot on a guaranteed no-op.
    console.log('  FATAL: offer modelHash != registry modelHash');
    console.log('    offer modelHash :', u8aToHex(offer.modelHash));
    console.log('    registry modelHash:', u8aToHex(identity.modelHash), '(', identity.registryModel, ')');
    console.log('    requested MODEL :', MODEL);
    console.log('    -> the miner serves a different model; re-pick with the miner\'s own model slug');
    process.exit(3);
  }

  // `cid` is a HEX STRING (deriveChannelId returns hex). It is `let` because a
  // rejected submit makes us fetch a fresh offer, and the channel id is
  // derived from the offer nonce — a new offer means a new channel id.
  let cid = deriveChannelId(offer.nonce);

  // FIX 2026-12-12 — the shared SEED_FILE is overwritten by the NEXT run, so
  // a later session destroyed the only key that belonged to this channel and
  // the turn could never be signed for it (escrow stuck Open forever).
  // => Persist a PER-CHANNEL copy of the seed next to it.
  const writeChannelSeed = () => {
    try {
      fs.writeFileSync(SEED_FILE.replace(/\.json$/, `-${cid.slice(2, 10)}.json`), JSON.stringify({
        seed: u8aToHex(seed),
        agentKey: u8aToHex(sessionKey.publicKey),
        channel: cid,
        ts: Date.now(),
      }, null, 1));
    } catch (e) {
      console.log('  per-channel seed copy failed:', String(e?.message ?? e).slice(0, 100));
    }
  };

  // Build + submit the offer open ourselves so we control the reconcile.
  //
  // SUBMIT RETRY (2026-12-12): a submit can be rejected outright with
  // `1010: Invalid Transaction: Transaction has a bad signature` and the
  // channel then never exists on-chain. The usual cause is a STALE OFFER:
  // the offer nonce we were handed has already been consumed, so the chain
  // refuses the acceptance signature. The fix is to ask the miner for a
  // FRESH offer (a new nonce) and submit that instead — so on a rejected
  // submit we re-POST and try again, up to 3 times.
  const buildOpen = (offerObj, minerSig) => {
    const accepted = {
      agent: client.address,
      offer: offerObj,
      measuredRoot: identity.measuredRoot,
      decodePolicyHash: identity.decodePolicyHash,
      agentKey: sessionKey.publicKey,
      escrow: MAX_FLOP,
    };
    return {
      ...accepted,
      minerSignature: minerSig,
      agentSignature: signOfferAcceptance(hexToU8a(GENESIS), accepted, sessionKey),
    };
  };

  let submitted = null;
  let offerObj = offer;
  let minerSig = minerSignature;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const open = buildOpen(offerObj, minerSig);
    cid = deriveChannelId(offerObj.nonce);
    console.log('  derived channel id:', cid);
    let rejected = false;
    try {
      // Use the SDK's own call builder so the argument layout is byte-identical
      // to what `runDirectSession` would submit (offerOpenCall applies
      // toExtrinsicSessionOffer + the forward-contract checks), and the SDK's own
      // chain client so the SIGNING is the SDK's (pit: a bare ApiPromise registry
      // produced "bad signature" txs on this chain).
      //
      // `rt.chain.openChannelWithOffer` throws when the SDK's 120 s watch gives
      // up — which it does on a congested Testnet EVEN THOUGH the extrinsic
      // landed (our tx 0xd6139f76… did). So we swallow that specific failure and
      // let the reconcile loop below decide, using the channel id we derive
      // ourselves from the offer nonce.
      //
      // BUT a REJECTION (1010 / bad signature / Invalid Transaction) is not a
      // watch timeout: the extrinsic was refused, so no channel exists and
      // reconciling would poll for a channel that can never appear. Let that
      // one through to the catch block below, which fetches a FRESH offer
      // (new nonce) and retries. Swallowing it cost us every session whose
      // pre-fetched offer had a consumed nonce even though its expiry had
      // not passed yet (observed 2026-12-13 11:37: the offer was still valid
      // on paper — expiry 1340981 > head 1340866 — but the miner had already
      // replaced it, so the chain refused the acceptance signature).
      const res = await rt.chain.openChannelWithOffer(open).catch((e) => {
        const msg = errText(e);
        if (/bad signature|Invalid Transaction|\b1010\b/i.test(msg)) throw e;
        console.log('  open watch ended (relying on reconcile):', msg.slice(0, 140));
        return null;
      });
      if (res) {
        submitted = res.txHash ?? null;
        console.log('  SUBMITTED', submitted, '| channelId:', res.channelId ? u8aToHex(res.channelId) : '(no id)');
        break;
      }
      console.log('  open outcome unknown — reconciling from the chain');
      break;
    } catch (e) {
      const msg = errText(e);
      console.log('  open submit failed:', msg.slice(0, 220));
      rejected = /bad signature|Invalid Transaction|\b1010\b/i.test(msg);
      if (!rejected) break;
      if (attempt >= 3) break;
      // fetch a FRESH offer from the miner (new nonce) and retry
      console.log(`  -> stale offer suspected, fetching a fresh one (attempt ${attempt + 1}/3)`);
      const fresh = await fetchOfferFresh();
      if (!fresh || !fresh.offer) {
        console.log('  fresh offer fetch failed — giving up');
        break;
      }
      offerObj = fresh.offer;
      minerSig = fresh.minerSignature;
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  writeChannelSeed();

  // RECONCILE: poll the finalized chain until the channel appears and the
  // miner acks. The SDK's own watch times out on a congested Testnet.
  let channel = null;
  let block = 0;
  let lastBlock = 0;
  let stuckPolls = 0;
  for (let i = 0; i < 90; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    try {
      const snap = await rt.snapshot(hexToU8a(cid));
      block = snap.block;
      // The finalized head NOT moving means the chain is stuck or the tx
      // never landed — waiting out the full 90 polls (7.5 min) for nothing.
      // Observed 2026-12-13: 29 consecutive polls on the same block.
      if (block && block === lastBlock) {
        stuckPolls++;
        if (stuckPolls >= 6) {
          console.log(`  poll ${i}: block stuck at ${block} for ${stuckPolls} polls — giving up on this channel`);
          break;
        }
      } else {
        stuckPolls = 0;
        lastBlock = block;
      }
      if (snap.channel) {
        channel = snap.channel;
        console.log(`  poll ${i}: state=${channel.state} block=${block}`);
        if (channel.state === 'Open') break;
        if (channel.state !== 'PendingAck') { channel = null; break; }
      } else {
        console.log(`  poll ${i}: not finalized yet (block=${block})`);
      }
    } catch (e) {
      console.log(`  poll ${i}: ${String(e?.message ?? e).slice(0, 90)}`);
    }
  }
  if (!channel || channel.state !== 'Open') {
    console.log('  channel not Open — aborting round');
    continue;
  }

  console.log('  CHANNEL OPEN. escrow=', (Number(channel.escrow) / 1e18).toFixed(4), 'FLOP pricePerGn=', channel.pricePerGn?.toString());
  fs.writeFileSync('/root/flop-agent/work/open-channel.txt', cid);

  // Verify the miner identity and drive the turn.
  // INFO FETCH IS SLOW ON SOME MINERS (2026-12-12): the /session/info fetch
  // timed out and the DOMException was uncaught, which CRASHED the driver
  // right after the channel opened — the escrow was then stranded until the
  // refund window opened. Treat it as a failed round instead of dying.
  let info = null;
  try {
    info = await rt.info(hexToU8a(cid), sessionKey);
  } catch (e) {
    console.log('  /session/info FAILED (miner too slow?):', String(e).slice(0, 120));
    continue;
  }
  console.log('  miner /session/info: miner=', info.minerAddress, 'ready=', info.isReady);
  console.log('    enclave=', u8aToHex(info.enclaveKey), '| expected=', u8aToHex(channel.enclaveKey));
  console.log('    modelIdentity:', JSON.stringify(info.modelIdentity));

  const transport = rt.transport(hexToU8a(cid), sessionKey);
  const session = ChannelSession.fromOpenChannel({
    chain: rt.chain,
    transport,
    enclaveKey: channel.enclaveKey,
    agentKey: sessionKey,
    measuredRoot: identity.measuredRoot,
    modelIdentity: info.modelIdentity,
    maxUnackedGn: info.maxUnackedGn,
    basePerTurn: rt.basePerTurn,
  }, { channelId: hexToU8a(cid), decodePolicyHash: identity.decodePolicyHash, escrow: MAX_FLOP, pricePerGn: channel.pricePerGn });

  // FIX 2026-12-12 — rt.open() posts the miner's /session/open notify. A miner
  // that cannot publish fresh session evidence answers 503
  // ("session evidence publication unavailable; existing sessions retained")
  // EVEN THOUGH the channel is already Open on chain. That exception used to
  // kill the whole driver, leaving the escrow locked and the spend unmoved.
  // => The notify failure must NOT be fatal: the turn can still run.
  try {
    await rt.open(hexToU8a(cid), sessionKey);
  } catch (e) {
    console.log('  miner /session/open notify failed (non-fatal):', String(e?.message ?? e).slice(0, 200));
  }

  console.log('\n  === running the turn ===');
  let receipt;
  try {
    receipt = await session.chatTurn(request, (turn) => {
      console.log('    receipt: gN=', turn.gN?.toString(), 'tokens=', turn.completionTokens, 'finish=', turn.finishReason);
    });
  } catch (e) {
    console.log('  TURN FAILED:', String(e?.message ?? e).slice(0, 250));
    continue;
  }
  console.log('  TURN OK. output bytes:', receipt.output?.length);

  console.log('\n  === cooperative settle ===');
  const scanFrom = (await rt.snapshot(hexToU8a(cid))).block;
  let settlement;
  // FIX 2026-12-08 01:0x — the cooperative close was allowed to consume the
  // WHOLE remaining channel lifetime: rt.close's deadline is
  // `remaining_blocks * blockMs + 60s`, and the chain's maxDuration is 1200
  // blocks at ~1.25 s/block => ~25 MINUTES. The driver's 540 s cap killed it
  // first (exit 124), so the settle was NEVER submitted, the channel stayed
  // `open`, the 0.188 FLOP escrow stayed locked, and the faucet-counted
  // spend never moved. That is exactly what happened on 2026-12-08 00:27.
  //
  // => Bound the cooperative attempt to COOP_SETTLE_BUDGET_MS (default
  //    8 min, the SDK's own note says a worker's close takes ~4.5 min), and
  //    on timeout fall back to the UNILATERAL close (forceSettle), which the
  //    agent can submit itself and which the chain accepts after the
  //    challenge window.
  const COOP_BUDGET_MS = Number(process.env.COOP_SETTLE_BUDGET_MS || 900_000);
  try {
    settlement = await Promise.race([
      session.closeCooperative(async (claim) => {
        const result = await rt.close(claim, sessionKey, scanFrom);
        if (!result) throw new Error('miner has no cooperative chain submitter');
        return result;
      }),
      new Promise((_, rej) => setTimeout(() => rej(new Error(`cooperative close exceeded ${COOP_BUDGET_MS}ms budget`)), COOP_BUDGET_MS)),
    ]);
  } catch (e) {
    console.log('  COOPERATIVE SETTLE FAILED:', errText(e).slice(0, 400));
    //
    // FIX 2026-12-08 03:5x — THE MOST IMPORTANT FIX IN THIS FILE.
    //
    // The cooperative close POSTs the claim to the miner and then polls the
    // chain for the finalized `computeChannel.settle` event. The WSS socket
    // to testnet.flop.network drops ("1006:: Abnormal Closure") during that
    // long poll, which aborts rt.close() even though the miner has already
    // received the claim and is submitting the settle.
    //
    // The settlement MUST be retried HERE, in-process, because ONLY this
    // process holds the transcript (the verified leaves that make up
    // agent.verifiedRoot() and agent.aggregateGn()). A reconstructed session
    // in a fresh process has aggregateGn=0 / finalRoot=0x00..00, and the
    // miner rejects the claim with
    //     "close claim does not match durable signed prefix"
    // — i.e. the transcript is NOT recoverable from the seed alone.
    //
    // => Retry the close delivery (the claim is identical, so a repeat is
    //    idempotent from the miner's point of view) and re-poll the chain,
    //    tolerating a transient RPC drop.
    const maxAttempts = Number(process.env.SETTLE_ATTEMPTS || 6);
    // BUG FIX 2026-12-12: every retry used to burn the FULL cooperative
    // budget (900 s), so 6 retries = 5400 s — longer than the session
    // driver's own timeout (2700 s). The driver was killed mid-retry, so the
    // unilateral escalation below (the path that actually recovers the
    // escrow) was never reached and the escrow stayed locked until the
    // channel timed out hours later.
    // => The FIRST attempt gets the full budget (the SDK says a worker's
    //    close takes ~4.5 min); the retries only need to cover a dropped
    //    WSS socket, so they get a short one.
    const RETRY_BUDGET_MS = Number(process.env.RETRY_SETTLE_BUDGET_MS || 120_000);
    for (let attempt = 1; attempt <= maxAttempts && !settlement; attempt++) {
      console.log(`  --- settle retry ${attempt}/${maxAttempts} (budget ${RETRY_BUDGET_MS}ms) ---`);
      // Wait for the RPC socket before attempting the close. The SDK's
      // cooperative close starts with a `getFinalizedHead()` lifetime
      // lookup, and that throws "WebSocket is not connected" the instant the
      // socket dropped — so a retry fired into a dead connection burned its
      // whole budget on nothing. The testnet node drops the socket during the
      // settle; it comes back a few seconds later ("RPC reconnected").
      if (api && api.isConnected === false) {
        console.log('  waiting for the RPC socket to come back...');
        for (let w = 0; w < 12 && api && api.isConnected === false; w++) {
          await new Promise((r) => setTimeout(r, 2000));
        }
        console.log('  socket:', api && api.isConnected ? 'connected' : 'STILL DOWN');
      }
      try {
        settlement = await Promise.race([
          session.closeCooperative(async (claim) => {
            const result = await rt.close(claim, sessionKey, scanFrom);
            if (!result) throw new Error('miner has no cooperative chain submitter');
            return result;
          }),
          new Promise((_, rej) => setTimeout(() => rej(new Error(`cooperative close exceeded ${RETRY_BUDGET_MS}ms budget`)), RETRY_BUDGET_MS)),
        ]);
        if (settlement) {
          console.log('  SETTLE OK on retry', attempt);
          break;
        }
      } catch (e2) {
        console.log('  retry failed:', errText(e2).slice(0, 400));
      }
      // Give the socket time to come back before the next attempt.
      await new Promise((r) => setTimeout(r, 20000));
    }
    if (settlement) {
      console.log('  SETTLE OK:', JSON.stringify({
        cooperative: settlement?.cooperative,
        txHash: settlement?.txHash?.toString?.() ?? null,
        minerPaid: settlement?.minerPaid?.toString?.() ?? null,
      }));
      const reply = new TextDecoder().decode(decodeTextTurnOutput(receipt.output));
      console.log('\n=== REPLY ===\n' + reply);
      fs.writeFileSync(OUT_FILE, JSON.stringify({
        channel: cid,
        settle_tx: settlement?.txHash?.toString?.() ?? null,
        cooperative: settlement?.cooperative ?? null,
        reply,
        ts: Date.now(),
      }, null, 1));
      break;   // the round is done — the channel settled
    }
    // A timeout does NOT mean the settle failed: the SDK's rt.close keeps
    // scanning for the finalized Settled event in the background, and the
    // miner may still be submitting. Only escalate to the unilateral path
    // when the channel is demonstrably still `open` on-chain.
    //
    // FIX 2026-12-08 03:5x — the old code initialised `stillOpen = false`
    // and only ever set it TRUE inside the try. When the state read THREW
    // (which is exactly what happens when the WSS drops — "WebSocket is not
    // connected"), `stillOpen` stayed FALSE and the driver concluded "the
    // settle likely landed. NOT escalating." while the channel was in fact
    // still `open` with the escrow LOCKED. That is how MAIN ended up at
    // 0.0342 FLOP free with 0.188 FLOP stuck in an open channel.
    //
    // => An UNREADABLE state must be treated as "unknown", never as
    //    "settled". Retry the read over a fresh connection; escalate to the
    //    unilateral path unless we can prove the channel is no longer open.
    let stateKnown = false;
    let stillOpen = true;   // fail safe: assume the escrow is still locked
    for (let attempt = 1; attempt <= 4 && !stateKnown; attempt++) {
      try {
        const snap = await rt.snapshot(hexToU8a(cid));
        stateKnown = true;
        stillOpen = !snap.channel || snap.channel.state === 'Open';
        console.log('  post-failure channel state:', snap.channel?.state ?? 'MISSING', '| stillOpen =', stillOpen);
      } catch (e3) {
        console.log(`  post-failure state read failed (attempt ${attempt}/4):`, String(e3?.message ?? e3).slice(0, 140));
        await new Promise((r) => setTimeout(r, 5000 * attempt));
      }
    }
    if (!stateKnown) {
      console.log('  => channel state UNKNOWN (RPC down). Assuming the escrow is STILL LOCKED.');
    }
    if (!stillOpen) {
      console.log('  => the channel is no longer Open; the settle landed. NOT escalating.');
      continue;
    }
    console.log('  => falling back to the unilateral forceSettle (agent submits it itself)');
    console.log('     NOTE: a unilateral forceSettle POSTS the settlement; the payout needs a later');
    console.log('           computeChannel.finalize after the challenge window.');
    try {
      settlement = await session.close();
      console.log('  UNILATERAL SETTLE OK:', JSON.stringify({
        cooperative: settlement?.cooperative,
        challengeEnd: settlement?.challengeEnd?.toString?.() ?? null,
        txHash: settlement?.txHash?.toString?.() ?? null,
      }));
    } catch (e2b) {
      console.log('  UNILATERAL SETTLE FAILED:', String(e2b?.message ?? e2b).slice(0, 250));
      continue;
    }
  }
  if (!settlement) {
    console.log('  SETTLE produced no result — channel stays open, escrow must be refunded');
    continue;
  }
  console.log('  SETTLE OK:', JSON.stringify({
    cooperative: settlement?.cooperative,
    txHash: settlement?.txHash?.toString?.() ?? null,
    minerPaid: settlement?.minerPaid?.toString?.() ?? null,
  }));

  const reply = new TextDecoder().decode(decodeTextTurnOutput(receipt.output));
  console.log('\n=== REPLY ===\n' + reply);

  fs.writeFileSync(OUT_FILE, JSON.stringify({
    channel: cid,
    settle_tx: settlement?.txHash?.toString?.() ?? null,
    cooperative: settlement?.cooperative ?? null,
    reply,
    ts: Date.now(),
  }, null, 1));

  await client.disconnect();
  process.exit(0);
}

console.log('NO SETTLEMENT ACHIEVED');
await client.disconnect();
process.exit(1);
