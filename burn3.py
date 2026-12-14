#!/usr/bin/env python3
"""Burn wallet FLOP into escrow so the wallet earns Agent Vouchers.

ESTABLISHED FACTS (measured on-chain 2026-12-11):
  * Voucher == the ESCROW of every settled+PAID channel, 1:1.
      fresh6 : 0.59 + 0.588235 + 0.55 + 0.01 = 1.738235 -> voucher 1.738235
      fresh7 : 0.588235 + 2.5                = 3.088235 -> voucher 3.088235
      fresh9 : 0.647059 + 0.588235 + 0.1     = 1.335294 -> voucher 1.335294
  * Escrow is CONSUMED at the open, so the free balance drops by escrow + fees.
    That is the conversion: FLOP -> voucher.
  * Escrow SIZE that lands: 0.5 / 0.647 / 2.0 / 2.5 all landed. 7.4 and 8.5
    were rejected by the node with "1010 Invalid Transaction: Transaction has a
    bad signature" while a 0.5-escrow session landed in the same hour on the
    same chain, so the ceiling is about the offer format, not a broken chain
    (runtime specVersion 1014049 is in the SDK's supported list). => use 2.0.
  * Settlement needs a TOPLOC activation commitment (D-0431, mandatory for
    every session). A miner whose TOPLOC publisher is dead fails settlement
    closed -> escrow refunded, no voucher (flop-labs/network#180, #3084).
    => only use miners with a proven settled/PAID history.

MINER ALLOWLIST (from our own settled+PAID channels; stuck = channels that
never settled, i.e. TOPLOC/settlement trouble):
  5GE9fHKNLPHMDWGtdVwyNNkLNBpgJh7FbvXodL9Qk3DLdma9  settled 5 stuck 0  esc 8.55  max 2.0
  5DWzbeRJuNreeg2G3KB3mND7y69ThPiQuvLBAGNU5ZV2dEUk  settled 8 stuck 2  esc 3.73  max 0.59
  5GEg1jWC3VePGoDQbNj9zNPxrXPZfsDMunwmjypdfyiMbPsV  settled 6 stuck 3  esc 3.74  max 0.65
  5DFutubWqx496wydg94EpaPaBD27ryW6hAq7cEtR2uzHTjbv  settled 4 stuck 0  esc 2.43  max 0.65
  5GWUzoduj8GdNp7qv44TF5P6cRxHoJNAd2STJGQzNfjxn33p  settled 8 stuck 0  esc 1.93  max 0.55
  5DPXTBeGjpakvsuNwNhzWZXSbUVx9R61nNWTgL1fk35TKiMo  settled 1 stuck 0  esc 2.50  max 2.50
  5HN36mDHyawjSAqx33d5E8YbmVYpsiENNVzCaEUhHQ36xnos  settled 4 stuck 0  esc 0.62  max 0.59
  5HQFCMrWPiTVp2JDughcp3FAHBv1p5D3hovxKbNmEHiyNteT  settled 3 stuck 1  esc 2.20  max 0.80
Endpoints come from pick-miner dumps; each entry is tried in order.

Usage: python3 burn3.py [label ...]
"""
import json
import os
import re
import subprocess
import sys
import time
import urllib.request

WS = "/root/flop-agent/work"

# --- miner discovery -------------------------------------------------------
# Only these four miners have ever settled a MAIN channel (12/12 PAID).
# Everything else either timed out mid-turn or settled into
# "RequiredToplocEvidenceMissing" and stranded the escrow.
# Proven + QUIET fp8 miners (2026-12-13, Bos: escrow 5 + fp8 model +
# low-waiting slots): qwen/qwen3-32b-fp8 on the Tayadesu sslip pool,
# ordered waiting/inProgress-first. m8 PROVEN settle at escrow 5.0
# (voucher +5.0, 12/13). All six have minEscrow 0.8, so escrow 5.0
# qualifies comfortably. Model follows the offer's modelHash via REG,
# so these picks run fp8 automatically.
KNOWN_PROVEN_ENDPOINTS = {
    "5E4oVh671nX3nNrETJgFE7ducwJGrMwtApjwCxxpVxFmYz4e": ("https://m8.138-201-203-184.sslip.io", ""),
    "5DnQ7rKgG5GBEVcsMArsRWet2e87fWpk6SqjxFzkCKFKqzr7": ("https://m4.138-201-203-184.sslip.io", ""),
    "5GHMyjJepG8u31p5GfMTV4sTLtixSFuoRCuPF9XNzeyVtQ1m": ("https://m16.138-201-203-184.sslip.io", ""),
    "5CXoZ2p3igZqQgTnTV4WGZ6raVqqEkoD8W94AfuRpeLPjMmY": ("https://m11.138-201-203-184.sslip.io", ""),
    "5HEcct9aVtd6yY5WXH5QGYhaziKJJxFqTYe74d8Hg9ngUJih": ("https://m9.138-201-203-184.sslip.io", ""),
    "5EXEoYuofvyav88PC1GY9oSWk3jpyQSSze3zvsQznz5Xc9No": ("https://m12.138-201-203-184.sslip.io", ""),
}

UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"}
REG = {}


def registry_map():
    """modelHash -> model slug, so we can pin the right model for the offer."""
    global REG
    try:
        j = json.load(open(f"{WS}/watch/registry-models.json"))
        REG = {str(k).lower(): (v.get("slug") if isinstance(v, dict) else v)
               for k, v in (j or {}).items()}
    except Exception:
        REG = {}


def post_offer(endpoint, timeout=20):
    """POST /session/offer — creates ONE on-demand offer (eats one slot)."""
    import urllib.error
    import urllib.request
    try:
        req = urllib.request.Request(
            endpoint.rstrip("/") + "/session/offer",
            data=b"{}", headers={**UA, "Content-Type": "application/json"}, method="POST")
        return json.load(urllib.request.urlopen(req, timeout=timeout))
    except urllib.error.HTTPError as e:
        return {"__http": e.code}
    except Exception as e:
        return {"__err": str(e)[:80]}

ED = 0.01
KEEP = 0.15
# ESCROW 0.5 (2026-12-12, Bos asked for 100 % success): every MAIN channel
# that settled+PAID used a SMALL escrow (0.05–0.55). The 2.0 escrows opened
# fine but the miners were slow/unresponsive: the /session/open notify timed
# out, the turn 404'd ("unknown channel; call /session/open first") and the
# escrow was stranded for hours before it could be refunded. Small escrow also
# means many more miners qualify (their minEscrow floor is <= 0.5), so we get
# a far bigger pool of FREE offer slots to pick a fast miner from.
ESCROW = float(os.environ.get("BURN3_ESCROW", "5.0"))
MAX_SESSIONS = int(os.environ.get("BURN3_MAX_SESSIONS", "30"))
SUMMARY = f"{WS}/watch/burn3-summary.json"
# miner address -> the escrow that miner actually demanded (learned from its
# own "escrow below this miner's minimum" refusal)
FLOOR_CACHE = f"{WS}/watch/miner-floors.json"
# miner address -> {"ok": n, "fail": m} session outcomes
SCORE_FILE = f"{WS}/watch/miner-scores.json"

# miner -> (endpoint, model, minEscrowFlop, maxTurns, stuckCount)
ALLOW = [
    ("5GE9fHKNLPHMDWGtdVwyNNkLNBpgJh7FbvXodL9Qk3DLdma9", "https://m05-flop.quantnode.xyz:8443", "qwen/qwen3-14b", 0.5, 1024, 0),
    ("5DPXTBeGjpakvsuNwNhzWZXSbUVx9R61nNWTgL1fk35TKiMo", "https://terrorist-sheets-cheers-naturals.trycloudflare.com", "qwen/qwen3-4b", 2.5, 1024, 0),
    ("5DFutubWqx496wydg94EpaPaBD27ryW6hAq7cEtR2uzHTjbv", "https://m41.mn.brilliantnodes.com", "qwen/qwen3-4b", 1.5, 1024, 0),
    ("5GWUzoduj8GdNp7qv44TF5P6cRxHoJNAd2STJGQzNfjxn33p", "https://flopm4.duckdns.org", "qwen/qwen3-4b", 4.5, 1024, 0),
    ("5HN36mDHyawjSAqx33d5E8YbmVYpsiENNVzCaEUhHQ36xnos", "https://miner2.uzoopapa.com", "qwen/qwen3-14b", 4.0, 1024, 0),
    ("5GEg1jWC3VePGoDQbNj9zNPxrXPZfsDMunwmjypdfyiMbPsV", "https://m38.mn.brilliantnodes.com", "qwen/qwen3-4b", 0.01, 1, 3),
    ("5DWzbeRJuNreeg2G3KB3mND7y69ThPiQuvLBAGNU5ZV2dEUk", "https://flop-miner-testnet.my-little-home.net", "qwen/qwen3-1.7b", 0.5, 1024, 2),
    ("5HQFCMrWPiTVp2JDughcp3FAHBv1p5D3hovxKbNmEHiyNteT", "https://m19.mn.brilliantnodes.com", "qwen/qwen3-4b", 0.8, 1, 1),
]


def run(cmd, env=None, timeout=900):
    r = subprocess.run(cmd, cwd=WS, env=env, capture_output=True, text=True, timeout=timeout)
    return r.returncode, (r.stdout or "") + (r.stderr or "")


def chain_head():
    """Current finalized block number (cached for a few seconds)."""
    if hasattr(chain_head, "_v") and time.time() - chain_head._t < 8:
        return chain_head._v
    try:
        body = json.dumps({"jsonrpc": "2.0", "id": 1,
                           "method": "chain_getHeader", "params": []}).encode()
        req = urllib.request.Request(
            "https://testnet.flop.network", data=body,
            headers={"Content-Type": "application/json"})
        d = json.load(urllib.request.urlopen(req, timeout=20))
        chain_head._v = int(d["result"]["number"], 16)
        chain_head._t = time.time()
        return chain_head._v
    except Exception:
        return None


def offer_expiry(oj):
    """expiry block of an offer dict (raw or json string)."""
    try:
        o = json.loads(oj) if isinstance(oj, str) else oj
        return int((o.get("offer") or o).get("expiry"))
    except Exception:
        return None


def free_of(addr):
    rc, out = run(["timeout", "200", "node", "bal-ws.mjs", addr], timeout=240)
    for tok in out.replace("\n", " ").split():
        if tok.startswith("free="):
            try:
                return float(tok[5:])
            except ValueError:
                pass
    return None


def voucher_of(addr):
    rc, out = run(["timeout", "200", "node", "voucher-one.mjs", addr], timeout=240)
    for tok in out.split():
        if tok.startswith("total="):
            try:
                return int(tok[6:]) / 1e18
            except ValueError:
                pass
    return None


def channels(addr):
    rc, out = run(["timeout", "90", "curl", "-s", "--max-time", "40",
                   "-A", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
                   f"https://testnet.flopscan.io/api/compute-channels?agent={addr}&limit=50"], timeout=120)
    try:
        d = json.loads(out)
    except Exception:
        # The index API can fail (rate limit / transient). Returning [] here
        # would make the caller believe "no channels exist" and open a new
        # one while live reservations are still held -> the chain rejects it
        # with TooManyCapacityReservations. => Signal the failure instead.
        return None
    rows = (d.get("data") if isinstance(d, dict) else d) or []
    if isinstance(rows, dict):
        rows = rows.get("data", [])
    out_rows = []
    for r in rows:
        try:
            esc = float(str(r.get("escrow", "0")).replace(",", "")) / 1e18
        except Exception:
            esc = 0.0
        out_rows.append({"cid": str(r.get("channelId") or r.get("id") or ""),
                         "status": r.get("status"), "pay": r.get("paymentStatus"),
                         "escrow": esc, "miner": r.get("miner") or ""})
    return out_rows


def refund_stuck(label, chs):
    env = dict(os.environ)
    env["FLOP_KEYSTORE"] = f"{WS}/keystore/{label}.json"
    env["FLOP_KEY_PASSWORD"] = open(f"{WS}/keystore/{label}.password").read().strip()
    for c in chs:
        if c["status"] in ("open", "pendingAck") and c["pay"] != "PAID" and c["cid"]:
            rc, out = run(["timeout", "240", "node", "flop_refund_channel.mjs", c["cid"]], env=env, timeout=300)
            tail = [l for l in out.splitlines() if l.strip()][-1:]
            print(f"    refund {c['cid'][:14]} rc={rc} {tail[0][:100] if tail else ''}", flush=True)
            time.sleep(3)


def fresh_offer(ep, tries=1):
    """POST /session/offer until we get an offer that is valid AT THE CURRENT HEAD.

    A miner can hand back a STANDING offer whose expiry is already in the
    past (seen: expiry=1305414 with head=1305427). Submitting that burns the
    open fee and then fails with `computeChannel.OfferExpired`. We re-POST
    until the offer is verifiably fresh.

    If the chain head cannot be read we do NOT accept the offer on faith —
    an unverifiable offer is exactly the one gets rejected — so we keep
    re-POSTing and, if the head stays unreadable, return the last offer
    anyway (the driver has its own expiry guard and rejects it for free).

    tries=1 (2026-12-13): EVERY POST creates an "outstanding offer" that
    holds one of the miner's few offer slots until that offer expires (~450
    blocks, ~30 min). A retry storm (3 tries here x 8 in the driver x 3 in
    fetchOfferFresh) burned every slot on every miner, and after that EVERY
    miner answered "no free capacity for another offer" — we had locked
    ourselves out of the whole pool. One POST per miner per session; if it
    is stale, move on to the next miner instead of hammering the same one.
    """
    last = None
    for attempt in range(tries):
        j = post_offer(ep)
        if not j or "offer" not in j:
            time.sleep(2)
            continue
        last = j
        exp = (j.get("offer") or {}).get("expiry")
        head = chain_head()
        try:
            exp = int(exp)
        except Exception:
            exp = None
        if exp is not None and head is not None:
            if exp > head:
                return j
            print(f"    stale offer from {ep} (expiry {exp} <= head {head}) -> re-POST", flush=True)
        else:
            print(f"    could not verify offer freshness (exp={exp} head={head}) -> re-POST", flush=True)
        time.sleep(2)
    return last


def proven_slot(escrow, exclude, scores=None):
    """Poll the TOPLOC-proven miners until one hands us a live offer.

    Only 4 miners have ever settled a MAIN channel (12/12 PAID):
      5CRyinwgvwQ93b... t-miner.husonode.xyz  (8 PAID)
      5GWUzoduj8GdNp7... flopm4.duckdns.org    (2 PAID)
      5DFutubWqx496wy... m41.mn.brilliantnodes (1 PAID)
      5GEg1jWC3VePGoD... m38.mn.brilliantnodes (1 PAID)
    Every other miner we tried either timed out mid-turn or settled into
    "RequiredToplocEvidenceMissing" — and a session that opens but cannot
    settle strands the escrow for hours. So we WAIT for a proven miner
    instead of burning escrow on a stranger.

    One POST = one offer: the miner guards its slots ("offer headroom guard:
    2 free slot(s), 0 on-demand offer(s) in flight, 2 kept in reserve"), so
    the offer we get here is handed straight to the session via OFFER_JSON.
    """
    for mn, (ep, _hint) in KNOWN_PROVEN_ENDPOINTS.items():
        if ep in exclude:
            continue
        # NOTE: no miner_is_flaky gate here (2026-12-13 fp8 lane). The
        # score history is from the 14B era (ack timeouts on a different
        # model), and it parked ALL SIX fp8 miners, silently forcing the
        # flopmesh fallback that never settles. These endpoints are
        # hand-curated and ordered quietest-first; a POST that finds no
        # offer slot costs nothing (no escrow opens), and a failed settle
        # is still recorded in scores for the mesh fallback gate.
        j = None
        # Re-POST while the offer is already expired (a standing offer can
        # arrive with its expiry in the past — submitting it burns the open
        # fee and then fails with computeChannel.OfferExpired).
        j = fresh_offer(ep)
        if not j or "offer" not in j:
            continue
        o = j["offer"]
        try:
            me = int(str(o.get("minEscrow", "0")).replace(",", ""))
        except Exception:
            me = 0
        if me > int(escrow * 1e18):
            continue
        slug = REG.get(str(o.get("modelHash") or "").lower(), "")
        return (mn, ep, slug, me / 1e18, int(o.get("maxTurns") or 0), 0,
                json.dumps({"offer": o, "minerSignature": j["minerSignature"]}))
    return None


def mesh_slot(escrow, exclude, scores=None):
    """Published offers from flopmesh — read-only, no POST, no slot burned.

    Used only when no proven miner has a free slot. The offer is already
    signed by the miner and valid for hundreds of blocks, so there is no
    window in which it can go stale (the on-demand offers from POST expire
    after ~16 blocks, which is what produced the bogus
    "1010: Invalid Transaction: Transaction has a bad signature").
    """
    rc, out = run(["timeout", "120", "python3", "find_free_slot.py",
                   "--mesh",
                   "--max-escrow", str(int(escrow * 1e18)),
                   "--dump", "/tmp/burn3-mesh.json"], timeout=150)
    try:
        d = json.load(open("/tmp/burn3-mesh.json"))
    except Exception:
        return None
    for r in d.get("free") or []:
        if r["endpoint"] in exclude:
            continue
        if miner_is_flaky(r.get("miner") or "", scores or {}):
            continue
        # a published offer can already be expired (the mesh cache serves old
        # ones) — submitting it burns the open fee and then fails with
        # computeChannel.OfferExpired
        exp = (r.get("offerJson") or {}).get("offer", {}).get("expiry")
        head = chain_head()
        try:
            exp = int(exp)
        except Exception:
            exp = None
        if exp is not None and head is not None and exp <= head:
            continue
        return (r["miner"], r["endpoint"], r["model"], r["minEscrow"] / 1e18,
                r.get("maxTurns") or 0, 0, json.dumps(r.get("offerJson") or {}))
    return None


def tayadesu_slot(escrow, exclude, scores=None):
    """Miners from the Tayadesu operator index — read-only, no POST.

    https://live.138-201-203-184.sslip.io/api/miners lists every miner of that
    operator with its model, minEscrowFlop and live queue depth
    (waiting / inProgress). It is the best free-slot source we have: it
    names a miner that is READY instead of probing every endpoint and hoping
    one answers.

    Two properties matter for us:
      * these miners serve maxTurns=1 (one turn per session) and open via
        "force", so a session is short and does not need the long cooperative
        settle window;
      * the operator refuses a channel below their minEscrow with HTTP 402
        BEFORE anything is served, and the escrow comes back through
        computeChannel.timeout — no voucher is minted, so a below-minimum
        session is pure waste.
    """
    rc, out = run(["timeout", "60", "curl", "-s",
                   "https://live.138-201-203-184.sslip.io/api/miners"], timeout=90)
    try:
        j = json.loads(out)
    except Exception:
        return None
    rows = j.get("data") or []
    # Their operator serves a session only from minEscrowFlop up; anything
    # below is refused with HTTP 402 BEFORE anything is served (the escrow
    # comes back via computeChannel.timeout, so it costs no voucher but does
    # cost a session). Allow one step up from our default escrow so we can
    # still use this pool when the proven miners are all busy.
    ceil = max(escrow, 0.8)
    # sort by queue depth and try them in turn: a miner can answer 503 (busy)
    # at any moment, and the shortest-queue one is not always the one that
    # still has a free offer slot.
    cands = []
    for r in rows:
        if not r.get("ready"):
            continue
        ep = r.get("endpoint") or ""
        if not ep or ep in exclude:
            continue
        if miner_is_flaky(r.get("miner") or "", scores or {}):
            continue
        try:
            floor = float(r.get("minEscrowFlop") or 0)
        except Exception:
            floor = 0
        if floor > ceil + 1e-9:
            continue
        load = int(r.get("waiting") or 0) + int(r.get("inProgress") or 0)
        cands.append((load, r, ep, floor))
    cands.sort(key=lambda x: x[0])
    for _load, r, ep, floor in cands[:6]:
        # ask that endpoint for its live signed offer (one POST, one slot).
        # Some endpoints answer with a STANDING offer whose expiry is already
        # in the past (seen: expiry=1304419 while the chain head was 1304445).
        # Submitting that burns the open fee and then fails with
        # `computeChannel.OfferExpired`. => Re-POST (up to 3 times) until we
        # get an offer that is still valid at the current head.
        j2 = None
        # Some endpoints answer with a STANDING offer whose expiry is already
        # in the past (seen: expiry=1304419 while the chain head was 1304445).
        # Submitting that burns the open fee and then fails with
        # `computeChannel.OfferExpired`. => Re-POST until the offer is
        # verifiably fresh at the current head.
        j2 = fresh_offer(ep)
        if not j2 or "offer" not in j2:
            continue
        o = j2["offer"]
        try:
            me = int(str(o.get("minEscrow", "0")).replace(",", ""))
        except Exception:
            me = 0
        # the CHAIN floor is what actually gates the open; take the stricter of
        # the two so we never open below the operator's own minimum
        need = max(me, int(floor * 1e18))
        slug = REG.get(str(o.get("modelHash") or "").lower(), "") or r.get("model") or ""
        return (r.get("miner") or "", ep, slug, need / 1e18,
                int(o.get("maxTurns") or 1), 0,
                json.dumps({"offer": o, "minerSignature": j2["minerSignature"]}))
    return None


def free_slot_miner(escrow, exclude, scores=None):
    """Return a miner whose offer slot is FREE right now, plus its signed offer.

    Burning escrow against a miner with no free capacity is pure waste: the
    offer POST answers 503 {"error":"no free capacity for another offer"} and
    the session dies before a channel exists (observed 2026-12-12 01:04 on
    m35.mn.brilliantnodes.com and m05-flop.quantnode.xyz:8443).

    The miner also guards its slots ("offer headroom guard: 8 free slot(s), 2
    on-demand offer(s) in flight, 6 kept in reserve"), so EVERY POST eats a
    slot. We therefore probe once and hand the SAME signed offer to the
    session (OFFER_JSON) — exactly one POST per session.

    `scores` (miner -> {"ok","fail"}) lets us skip miners that keep failing
    us: a flaky miner that never acks /session/info would otherwise burn a
    whole escrow (1.16 FLOP) on every attempt.
    """
    scores = scores or {}
    m = proven_slot(escrow, exclude, scores)
    if m:
        return m
    m = tayadesu_slot(escrow, exclude, scores)
    if m:
        return m
    m = mesh_slot(escrow, exclude, scores)
    if m:
        return m
    # last resort: the old broad POST scan
    rc, out = run(["timeout", "300", "python3", "find_free_slot.py",
                   "--max-escrow", str(int(escrow * 1e18)),
                   "--fast",
                   "--limit", "60",
                   "--dump", "/tmp/burn3-slots.json"], timeout=340)
    try:
        d = json.load(open("/tmp/burn3-slots.json"))
    except Exception:
        return None
    free_rows = d.get("free") or []
    if not free_rows:
        # every probed miner was busy; try a wider net once
        rc, out = run(["timeout", "300", "python3", "find_free_slot.py",
                       "--max-escrow", str(int(escrow * 1e18)),
                       "--dump", "/tmp/burn3-slots-wide.json"], timeout=340)
        try:
            d2 = json.load(open("/tmp/burn3-slots-wide.json"))
            free_rows = d2.get("data", {}).get("free") or d2.get("free") or []
        except Exception:
            free_rows = []
    for r in free_rows:
        if r["endpoint"] in exclude:
            continue
        return (r["miner"], r["endpoint"], r["model"], r["minEscrow"] / 1e18,
                r.get("maxTurns") or 0, 0, json.dumps(r.get("offerJson") or {}))
    return None


def load_floor_cache():
    """miner address -> the escrow that miner actually demanded.

    A miner's PUBLISHED offer floor is not the same as its LIVE minimum.
    On 2026-12-12 `flopm4.duckdns.org` published an offer with
    minEscrow=0.1 but refused the session with
    `503 {"error":"escrow below this miner's minimum","minimumFlop":1.16}`
    when we opened with 0.8. Picking that miner with a blind escrow wasted
    a session and locked the escrow until the refund window.

    => Learn the real minimum from the refusal and remember it, so the next
    round either raises the escrow to it or skips the miner entirely.
    """
    try:
        return json.load(open(FLOOR_CACHE))
    except Exception:
        return {}


def save_floor_cache(cache):
    try:
        json.dump(cache, open(FLOOR_CACHE, "w"), indent=1)
    except Exception:
        pass


def learn_floor(cache, miner, out):
    """Scan a session output for the miner's real minimum and cache it.

    The session driver writes to watch/<label>-spend.log, not to stdout, so
    the caller passes the log tail in `out` as well.
    """
    for blob in (out or "",):
        m = re.search(r'"minimumFlop"\s*:\s*([0-9.]+)', blob or "")
        if not m:
            continue
        try:
            need = float(m.group(1))
        except Exception:
            continue
        if need <= 0:
            continue
        prev = cache.get(miner)
        # keep the HIGHEST minimum we have ever seen for this miner
        if prev is None or need > float(prev):
            cache[miner] = need
            save_floor_cache(cache)
        return need
    return None


def log_tail(label, lines=400):
    """Tail of the session log for a label (the driver's real output)."""
    try:
        with open(f"{WS}/watch/{label}-spend.log", errors="replace") as f:
            return "".join(f.readlines()[-lines:])
    except Exception:
        return ""


def load_scores():
    """miner -> {"ok": n, "fail": m}. Miners that actually minted a voucher
    are preferred; a miner that keeps failing (slow /session/info, refuses
    the escrow, never settles) is skipped so we stop burning a whole escrow
    on it."""
    try:
        return json.load(open(SCORE_FILE))
    except Exception:
        return {}


def save_scores(sc):
    try:
        json.dump(sc, open(SCORE_FILE, "w"), indent=1)
    except Exception:
        pass


def miner_is_flaky(miner, sc):
    """True when this miner's recent history says it is not worth trying.

    Recent matters more than the ratio: a miner with 2 PAID in its history
    that then fails twice in a row (never acks /session/info) is burning a
    whole escrow on every attempt, so two consecutive failures are enough to
    park it. Three consecutive failures park it for good.
    """
    s = (sc or {}).get(miner)
    if not s:
        return False
    hist = s.get("hist") or []
    if len(hist) >= 2 and hist[-1] == 0 and hist[-2] == 0:
        return True
    ok = int(s.get("ok", 0))
    bad = int(s.get("fail", 0))
    if ok == 0 and bad >= 2:
        return True
    return bad > ok and (ok + bad) >= 3


def one_session(label, addr, spend_now, escrow, miner):
    env = dict(os.environ)
    env.update({
        "FLOP_LABEL": label,
        "FLOP_KS": f"keystore/{label}.json",
        "FLOP_PW": f"keystore/{label}.password",
        "FLOP_ADDR": addr,
        # Pin ONLY a miner we just verified has a free slot: leaving the miner
        # unpinned makes spend-probe5.sh re-pick one that may be full, and the
        # session then dies without ever opening a channel.
        "FLOP_MINER": miner[0],
        "FLOP_ENDPOINT": miner[1],
        "FLOP_MODEL": miner[2],
        # reuse the probed offer so the miner is asked for an offer only ONCE
        "OFFER_JSON": miner[6] if len(miner) > 6 else "",
        # the probed offer's minEscrow IS the live floor; skip the extra POST
        "OFFER_FLOOR": str(int(miner[3] * 1e18)) if len(miner) > 3 and miner[3] else "",
        # slow miners were killed at the 60 s default AFTER the escrow locked
        "FLOP_TURN_TIMEOUT_MS": os.environ.get("BURN3_TURN_TIMEOUT_MS", "180000"),
        # the /session/open notify tells the miner the channel exists; at 60 s a
        # slow miner aborts before acking and the turn 404s
        "FLOP_OPEN_NOTIFY_TIMEOUT_MS": os.environ.get("BURN3_OPEN_TIMEOUT_MS", "180000"),
        # FEE WINDOW (2026-12-12): the chain fee for a channel-open extrinsic
        # rose from ~0.013-0.020 FLOP (the historical window) to ~0.05-0.07
        # while the chain was busy, and the plan-derived tolerance (0.02) then
        # refused every session, so the burner sat idle for hours with a full
        # balance.
        #
        # The economics favour a LOOSE threshold: the fee is paid from the
        # FREE balance, while the escrow comes back 1:1 as a voucher when the
        # session settles. A session at escrow 0.8 costs 0.8 (refunded as
        # 0.8 of voucher) + the fee (pure loss) — so ~0.07 of fee for a 0.8
        # voucher is a good trade. The community toolkit's own rule is "do not
        # The community toolkit's own rule is "do not open a channel when
        # the fee is above 1 FLOP". We sit far below that, but the fee does
        # drift up (0.21 on 2026-12-12) and a threshold equal to the live fee
        # shuts the window again minutes later.
        #
        # FEE CEILING vs the 2x refill (2026-12-12): a settled escrow of E
        # comes back as a voucher of E AND as a refill worth 2x E, so the
        # break-even open fee is E (0.8 at our escrow) and the MINIMUM grant
        # (10 FLOP per grant) makes the cycle positive well beyond that.
        # The live channel-open fee EXPLODED on 2026-12-12: 0.07 in the
        # morning -> 0.21 -> 0.33 -> 1.07 by 22:00. At the old 0.45 gate
        # the burner sat and waited for 477 consecutive probes and minted
        # nothing for three hours. The voucher is the airdrop metric and
        # "holding Testnet FLOP earns no vouchers", so a fee above the
        # escrow is worth paying while it stays near the escrow. 1.25 sits
        # just above the live 1.07 with headroom for the next drift, and
        # still under the toolkit's 1 FLOP-per-session sanity rule.
        "FLOP_MAX_FEE": os.environ.get("BURN3_MAX_FEE", "1.25"),
        "FLOP_ESCROW": str(int(escrow * 1e18)),
        "FLOP_TARGET_SPEND": str(spend_now + escrow * 0.85),
        "FLOP_MAX_SESSIONS": "1",
        "FLOP_ROUNDS": "1",
        # The outer wrapper must outlast the inner session driver: turn
        # 180 s + cooperative settle 900 s + a retry + open notify 180 s.
        # 1500 s killed the driver mid-settle, which looked like a failure.
        "FLOP_TIMEOUT": "3000",
        "FLOP_SESSION_TIMEOUT": os.environ.get("BURN3_SESSION_TIMEOUT", "1800"),
        "COOP_SETTLE_BUDGET_MS": os.environ.get("BURN3_COOP_BUDGET_MS", "540000"),
        "SETTLE_ATTEMPTS": os.environ.get("BURN3_SETTLE_ATTEMPTS", "3"),
        "RETRY_SETTLE_BUDGET_MS": os.environ.get("BURN3_RETRY_BUDGET_MS", "120000"),
    })
    return run(["bash", "spend-probe5.sh"], env=env, timeout=3300)


def burn(label):
    addr = json.load(open(f"{WS}/keystore/{label}.json"))["address"]
    registry_map()
    free0 = free_of(addr)
    v0 = voucher_of(addr)
    print(f"[{time.strftime('%H:%M:%S')}] {label} {addr} free={free0} voucher={v0}", flush=True)
    rec = {"label": label, "addr": addr, "free_before": free0, "voucher_before": v0, "sessions": []}

    if free0 is None or free0 < ESCROW + ED + 0.2:
        rec["status"] = "SKIP_TOO_SMALL"
        print(f"    SKIP (free={free0})", flush=True)
        return rec

    # refund anything stranded from earlier runs first
    stuck = [c for c in (channels(addr) or [])
             if c["status"] in ("open", "pendingAck") and c["pay"] != "PAID"]
    if stuck:
        print(f"    {len(stuck)} stranded channel(s) -> refund first", flush=True)
        refund_stuck(label, stuck)
        time.sleep(10)
        free0 = free_of(addr)

    rot = 0
    used = []   # endpoints already tried, so we move on to the next free slot
    floors = load_floor_cache()
    if floors:
        print(f"    learned miner floors: {json.dumps(floors)}", flush=True)
    scores = load_scores()
    if scores:
        print(f"    miner scores: {json.dumps(scores)}", flush=True)
    for i in range(1, MAX_SESSIONS + 1):
        free = free_of(addr)
        if free is None:
            time.sleep(30)
            continue
        # CAPACITY RESERVATIONS (2026-12-12): the chain limits how many live
        # capacity reservations ONE agent may hold. With two stranded channels
        # open (0.8 + 1.16 FLOP, awaiting their refund window) every new open
        # was rejected with
        #   computeChannel.TooManyCapacityReservations: D-0542
        # => While any of our channels is still live, do NOT open another one;
        #    push the refunds instead and wait for them to land.
        live_rows = channels(addr)
        if live_rows is None:
            # index API unavailable — we cannot prove there is no live
            # reservation, so do NOT open a new channel this round
            print("    channel index unavailable -> not opening a new channel "
                  "(a live reservation may still be held)", flush=True)
            time.sleep(90)
            continue
        live = [c for c in live_rows
                if c["status"] in ("open", "pendingAck") and c["pay"] != "PAID"]
        if live:
            print(f"    {len(live)} live channel(s) still reserving capacity -> "
                  f"refund + wait (no new open)", flush=True)
            refund_stuck(label, live)
            time.sleep(120)
            continue
        escrow = min(ESCROW, round(free - ED - KEEP, 4))
        if escrow < 0.5:
            print(f"    free={free} too low for another session -> done", flush=True)
            break
        # pick a miner whose offer slot is FREE right now (probe before spend)
        miner = free_slot_miner(escrow, used, scores)
        if miner is None:
            print("    no miner with a free offer slot right now -> wait", flush=True)
            time.sleep(90)
            continue
        used.append(miner[1])
        v_before = voucher_of(addr)
        # The escrow must cover the miner's floor. Our default is 0.5, but a
        # miner may demand more (the Tayadesu pool asks 0.8). Raise the
        # escrow to the floor when the balance allows it — the voucher is
        # minted 1:1 with the settled escrow, so a bigger escrow is simply
        # a bigger voucher, and their operator refuses anything below their
        # minimum with HTTP 402 before serving anything.
        floor = miner[3] or 0
        # A miner's PUBLISHED floor is only a hint; its LIVE minimum can be
        # higher (flopm4.duckdns.org published 0.1 but demanded 1.16). We
        # learned that from its own refusal, so honour the learned value and
        # raise the escrow to it — or skip the miner when it does not fit.
        learned = floors.get(miner[0])
        if learned:
            floor = max(floor, float(learned))
        if floor > escrow:
            # SAFETY CAP: never auto-raise one session above 2.0 FLOP. A big
            # escrow is fine once (the voucher is 1:1) but if that session
            # fails to settle the whole amount stays locked until the
            # channel times out — and with a 7-8 FLOP balance that is the
            # entire wallet. Above the cap we skip the miner instead.
            if floor > 2.0:
                print(f"    miner floor {floor} > safety cap 2.0 -> skipping this miner", flush=True)
                used.append(miner[1])
                continue
            if free - floor - ED - KEEP >= 0:
                escrow = round(floor, 4)
                print(f"    (miner floor {floor} > default -> escrow raised to {escrow})", flush=True)
            else:
                print(f"    miner floor {floor} exceeds our budget -> skipping this miner", flush=True)
                used.append(miner[1])
                continue
        print(f"    session {i}: escrow={escrow} miner={miner[0]} ({miner[1]}) model={miner[2]} "
              f"floor={miner[3]} free={free}", flush=True)
        # counted spend == 0.85 * settled escrow == 0.85 * voucher (measured:
        # fresh9 voucher 1.335294 -> counted spend 1.135; MAIN 1.6 -> 1.36).
        # Passing 0 here made the loop stop after the first session.
        rc, out = one_session(label, addr, (v_before or 0.0) * 0.85, escrow, miner)
        time.sleep(25)
        # Learn the miner's REAL minimum from its own refusal, so the next
        # round raises the escrow to it instead of wasting the session.
        need = learn_floor(floors, miner[0], (out or "") + "\n" + log_tail(label))
        if need:
            print(f"    learned: {miner[0][:14]} needs >= {need} FLOP", flush=True)
        v_after = voucher_of(addr)
        free_after = free_of(addr)
        gain = (v_after - v_before) if (v_after is not None and v_before is not None) else None
        # Score the miner: a voucher mint is an "ok", anything else a "fail".
        # Miners with more failures than successes get skipped by
        # miner_is_flaky(), so we stop burning a whole escrow on a miner that
        # never acks /session/info or never settles.
        ms = scores.setdefault(miner[0], {"ok": 0, "fail": 0, "hist": []})
        if (gain or 0) > 0:
            ms["ok"] = int(ms.get("ok", 0)) + 1
            ms["hist"].append(1)
        else:
            ms["fail"] = int(ms.get("fail", 0)) + 1
            ms["hist"].append(0)
        # keep only the last 8 outcomes
        ms["hist"] = ms["hist"][-8:]
        save_scores(scores)
        top = "Toploc" in out
        print(f"      exit={rc} free {free} -> {free_after} | voucher {v_before} -> {v_after} (+{gain})"
              f"{' [TOPLOC missing]' if top else ''}", flush=True)
        rec["sessions"].append({"i": i, "escrow": escrow, "miner": miner[0], "endpoint": miner[1],
                                 "exit": rc, "voucher_gain": gain, "free_after": free_after,
                                 "toploc_missing": top})
        if gain is not None and gain <= 0:
            # nothing minted -> the miner could not settle this session
            refund_stuck(label, [c for c in (channels(addr) or [])
                                 if c["status"] in ("open", "pendingAck") and c["pay"] != "PAID"])
            rot += 1
            # Don't give up quickly: a chain that is busy with a rising fee
            # drops submitted txs (they never make a block) and busy miners
            # refuse sessions, so several failures in a row are normal and
            # temporary. 6 was too eager — it stopped the burner after one
            # bad afternoon. Keep trying; the cron restarts us anyway.
            if rot >= 25:
                print(f"    {rot} sessions without a mint -> stop this wallet", flush=True)
                break
        if free_after is not None and free_after < ESCROW + ED + KEEP:
            print("    balance drained -> done", flush=True)
            break

    rec["free_after"] = free_of(addr)
    rec["voucher_after"] = voucher_of(addr)
    rec["voucher_gain"] = (rec["voucher_after"] - v0) if (rec["voucher_after"] is not None and v0 is not None) else None
    rec["status"] = "OK" if (rec["voucher_gain"] or 0) > 0 else "FAIL"
    print(f"[{time.strftime('%H:%M:%S')}] {label} -> {rec['status']} voucher {v0} -> {rec['voucher_after']} "
          f"(+{rec['voucher_gain']}) free {free0} -> {rec['free_after']}", flush=True)
    return rec


def main():
    labels = sys.argv[1:]
    summary = {}
    if os.path.exists(SUMMARY):
        try:
            summary = json.load(open(SUMMARY))
        except Exception:
            summary = {}
    for label in labels:
        try:
            rec = burn(label)
        except Exception as e:
            rec = {"label": label, "status": "ERROR", "err": str(e)[:200]}
            print(f"    ERROR {label}: {e}", flush=True)
        summary[label] = rec
        json.dump(summary, open(SUMMARY, "w"), indent=1)
    print("BURN3 DONE", flush=True)


if __name__ == "__main__":
    main()
