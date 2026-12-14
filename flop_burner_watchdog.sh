#!/usr/bin/env bash
# FLOP burner watchdog — the ONLY cron job for FLOP (target for no-agent cron).
#
# PURPOSE: keep ONE FLOP burner alive, rotating across our wallets, and
# report ONLY when a voucher is actually minted. Empty stdout = nothing
# delivered = zero spam, zero LLM tokens (no_agent=True).
#
# WHAT IT DOES
#   1. Pick the ACTIVE wallet (rotation): keep burning the current one until
#      its free balance drops below SWITCH_AT, then move to the next wallet
#      that still has balance. Each wallet burns its own escrow; the faucet
#      refill (2x settled spend, see the FAUCET RULES block) tops the active
#      wallet up when it gets low.
#   2. If the burner for the active wallet is not running, start it detached
#      (burn3.py <label>). Escrow 0.8 FLOP per session.
#   3. Compare the active wallet's voucher total against the last reported
#      value. Changed -> one short line. Unchanged -> print nothing.
#
# STATE FILES
#   ~/.hermes/cron/flop_burner_state.txt  last voucher total announced
#   ~/.hermes/cron/flop_burner.pid        pid of the running burner
#   $W/watch/burner-rotate.txt            index into LABELS of the active wallet
#   $W/watch/voucher-state.txt            "label=voucher" per wallet
set -uo pipefail

W=/root/flop-agent/work
STATE=/root/.hermes/cron/flop_burner_state.txt
PIDFILE=/root/.hermes/cron/flop_burner.pid
LOG="$W/watch/burner-cron.log"
ROTATE="$W/watch/burner-rotate.txt"
VSTATE="$W/watch/voucher-state.txt"
SENTINEL="(none)"

# The rotation, in order. Boss: burn MAIN until its FLOP is low, then move
# on to the next wallet, and so on.
LABELS=(agent probe5 anon4 anon6 ladder1 fresh4 fresh8 fresh9 fresh13 fresh14 fresh10 fresh6 fresh7 fresh11 fresh15 fresh12 probe-new)

# A wallet stays "active" while its free balance is at least this much.
# Below it we try a faucet refill for it and then move on to the next wallet.
SWITCH_AT="${FLOP_SWITCH_AT:-6.0}"
# Below this we try to claim a refill for the active wallet.
REFILL_TRIGGER="${FLOP_REFILL_TRIGGER:-4.0}"
# Sessions per burner run before it exits and the watchdog restarts it.
# Restarting is what lets the rotation happen (and it is also the moment we
# re-check the balances).
BURN3_MAX_SESSIONS="${BURN3_MAX_SESSIONS:-4}"

mkdir -p "$(dirname "$STATE")" "$W/watch" 2>/dev/null || true
cd "$W" || exit 0

addr_of() {
  python3 -c "import json;print(json.load(open('keystore/$1.json'))['address'])" 2>/dev/null
}
# /proc/<pid>/cmdline separates the arguments with NUL bytes, NOT spaces:
# it reads "python3\0burn3.py\0agent\0". So `grep "burn3.py agent"` NEVER
# matches, the watchdog concluded "no burner running" on every single tick,
# killed the live burner and started a new one — throwing away the whole
# fee-wait window every 10 minutes. Convert the NULs to spaces first.
cmdline_of() {
  tr '\0' ' ' < "/proc/$1/cmdline" 2>/dev/null
}
burns_wallet() {
  # $1 = pid, $2 = label
  case "$(cmdline_of "$1")" in
    *"burn3.py $2 "*) return 0 ;;
    *"burn3.py $2")   return 0 ;;
  esac
  return 1
}
# Kill a process AND its descendants. Killing only the burner left the
# session driver (`node offer-session.mjs`) running as an orphan: it kept
# burning CPU, and because it holds a session key it could still open a
# channel on the SAME wallet — racing the live burner's nonce.
kill_tree() {
  local p="$1" c
  for c in $(pgrep -P "$p" 2>/dev/null); do
    kill_tree "$c"
  done
  kill "$p" 2>/dev/null
}
free_of() {
  timeout 120 node bal-ws.mjs "$1" 2>/dev/null \
    | grep -oE 'free=[0-9.]+' | head -1 | cut -d= -f2
}
voucher_of() {
  timeout 120 node voucher-one.mjs "$1" 2>/dev/null \
    | grep -oE 'flop=[0-9.]+' | head -1 | cut -d= -f2
}

# --- 0. choose the active wallet ------------------------------------------
IDX="$(cat "$ROTATE" 2>/dev/null || printf '0')"
case "$IDX" in (''|*[!0-9]*) IDX=0 ;; esac
N=${#LABELS[@]}
[ "$IDX" -ge "$N" ] && IDX=0
ACTIVE="${LABELS[$IDX]}"
ADDR="$(addr_of "$ACTIVE")"

CUR_FREE="$(free_of "$ADDR")"
if [ -z "$CUR_FREE" ]; then
  # An UNREADABLE balance is UNKNOWN, not "empty". The RPC degrades regularly
  # on this testnet, and treating a failed read as "this wallet is thin"
  # made the rotation SKIP wallets that were still fat (it jumped over
  # probe5 at 18.2 FLOP and anon4 at 19.4 FLOP to land on anon6).
  # => A failed read means: stay where we are and try again next tick.
  {
    printf '[%s] balance unreadable for %s — staying on it (no rotation)\n' \
      "$(TZ=Asia/Jakarta date '+%Y-%m-%d %H:%M:%S WIB')" "$ACTIVE"
  } >> "$LOG"
elif awk -v f="$CUR_FREE" -v s="$SWITCH_AT" 'BEGIN{exit !(f < s)}'; then
  # The active wallet is low: find the next one with balance.
  NEXT=""; NEXTIDX=""; NEXTFREE=""; PREVLAB="$ACTIVE"; PREVADDR="$ADDR"
  for k in $(seq 1 $N); do
    j=$(( (IDX + k) % N ))
    cand="${LABELS[$j]}"
    ca="$(addr_of "$cand")"
    [ -n "$ca" ] || continue
    cf="$(free_of "$ca")"
    # A candidate with an unreadable balance is skipped — it may be fat.
    [ -n "$cf" ] || continue
    if awk -v f="$cf" -v s="$SWITCH_AT" 'BEGIN{exit !(f >= s)}'; then
      NEXT="$cand"; NEXTIDX="$j"; NEXTFREE="$cf"
      break
    fi
  done
  if [ -n "$NEXT" ]; then
    printf '%s' "$NEXTIDX" > "$ROTATE"
    ACTIVE="$NEXT"; ADDR="$(addr_of "$ACTIVE")"
    {
      printf '[%s] ROTATE -> %s (%s) free=%s | previous %s free=%s\n' \
        "$(TZ=Asia/Jakarta date '+%Y-%m-%d %H:%M:%S WIB')" \
        "$ACTIVE" "$ADDR" "${NEXTFREE:-?}" "$PREVLAB" "${CUR_FREE:-?}"
    } >> "$LOG"
    # TOP UP THE WALLET WE ARE LEAVING, not the one we are burning.
    # Boss: one wallet at a time, burn it thin, then move on. Refilling the
    # ACTIVE wallet would keep it topped up forever, so it would never get
    # thin and the rotation would never happen. Claiming for the wallet we
    # just left banks the free grant for the next lap instead.
    if [ -n "${PREVADDR:-}" ]; then
      # ASYNC claim: one worker per label, all asking the faucet at the same
      # time. The sequential version walked the labels one at a time and
      # slept the server's retryAfterSeconds (25-120 s) between them, so five
      # wallets took five times as long as one. The faucet has ONE shared
      # queue and does not care how many of our clients ask at once.
      # Measured 2026-12-13: 3 labels in parallel -> grant landed in 2m23s.
      (cd "$W" && timeout 200 bash claim-ipv6-rot-async.sh 3 "$PREVLAB" >> "$LOG" 2>&1) || true
    fi
    CUR_FREE="${NEXTFREE:-}"
    # the running burner must switch wallet too
    if [ -f "$PIDFILE" ]; then
      OLD="$(cat "$PIDFILE" 2>/dev/null)"
      if [ -n "$OLD" ] && kill -0 "$OLD" 2>/dev/null; then kill_tree "$OLD"; fi
      rm -f "$PIDFILE"
      sleep 3
    fi
  fi
fi

# --- 1. keep the burner alive for the ACTIVE wallet ------------------------
if [ -f "$PIDFILE" ]; then
  PID="$(cat "$PIDFILE" 2>/dev/null)"
  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null \
     && grep -qa "burn3.py" "/proc/$PID/cmdline" 2>/dev/null; then
    # The running burner must be burning the ACTIVE wallet. If the rotation
    # moved on while it was still running, this burner is on the old wallet —
    # adopting it would keep burning the wrong wallet forever.
    if burns_wallet "$PID" "$ACTIVE"; then
      RUNNING=1
    else
      kill_tree "$PID"
      sleep 2
      rm -f "$PIDFILE"
    fi
  else
    rm -f "$PIDFILE"
  fi
fi

# Adopt a burner that was started OUTSIDE this script. Two burners on the
# same wallet race each other's nonces -> "1010: Invalid Transaction:
# Transaction has a bad signature". A burner on a DIFFERENT wallet is stale
# (we may have just rotated), so we only adopt one that matches $ACTIVE.
if [ "${RUNNING:-0}" != "1" ]; then
  for p in $(pgrep -f 'burn3\.py' 2>/dev/null); do
    [ "$p" = "$$" ] && continue
    [ "$p" = "$PPID" ] && continue
    grep -qa '^python3' "/proc/$p/cmdline" 2>/dev/null || continue
    burns_wallet "$p" "$ACTIVE" || continue
    printf '%s' "$p" > "$PIDFILE"
    RUNNING=1
    break
  done
fi

if [ "${RUNNING:-0}" != "1" ]; then
  # ESCROW 5.0 + fp8 lane (2026-12-13, Bos: "gas itu pake 5 aja biar cepet
  # abis + usahain model nya yang tadi [qwen3-32b-fp8] terus slot waiting
  # nya dikit"): proven settle at 5.0 on m8 fp8 (voucher +5.0, 12/13).
  # Settle success is amount-independent in 0.8-5.0 — failures are miner
  # ack timeouts / no offer capacity / WS drops. Proven-first pick order
  # in burn3.py is the fp8 sslip pool ordered by waiting (m8, m4, m16,
  # m11, m9, m12; all minEscrow 0.8). A stranded 5.0 refunds at
  # openedAt + sla.maxDuration (~1200 blocks); burn3 refunds it next run.
  export BURN3_ESCROW="${BURN3_ESCROW:-5.0}"
  export BURN3_MAX_SESSIONS="$BURN3_MAX_SESSIONS"
  setsid nohup python3 burn3.py "$ACTIVE" >>"$LOG" 2>&1 < /dev/null &
  echo $! > "$PIDFILE"
  printf '%s' "$ACTIVE" > "$W/watch/burner-label.txt"
  sleep 2
  {
    printf '[%s] burner started pid=%s wallet=%s\n' \
      "$(TZ=Asia/Jakarta date '+%Y-%m-%d %H:%M:%S WIB')" "$(cat "$PIDFILE")" "$ACTIVE"
  } >> "$LOG"
  # A fresh start is not news by itself — say nothing, only a minted voucher
  # is worth a message.
fi

# --- 1b. exactly ONE burner may run ---------------------------------------
# Two burners on the SAME wallet race each other's nonces and the loser gets
# "1010: Invalid Transaction: Transaction has a bad signature". A burner on a
# DIFFERENT wallet is not a nonce race, but it doubles the RPC load and the
# miner pool pressure, and it keeps burning a wallet we already rotated away
# from. The test harness and hand-started burners both left orphans behind,
# so enforce the invariant here instead of hoping.
sleep 1
KEEP="$(cat "$PIDFILE" 2>/dev/null)"
for p in $(pgrep -f 'burn3\.py' 2>/dev/null); do
  [ "$p" = "$$" ] && continue
  [ "$p" = "$PPID" ] && continue
  [ "$p" = "$KEEP" ] && continue
  grep -qa '^python3' "/proc/$p/cmdline" 2>/dev/null || continue
  grep -qa 'burn3.py' "/proc/$p/cmdline" 2>/dev/null || continue
  {
    printf '[%s] killing extra burner pid=%s (%s)\n' \
      "$(TZ=Asia/Jakarta date '+%Y-%m-%d %H:%M:%S WIB')" "$p" \
      "$(tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null | cut -c1-60)"
  } >> "$LOG"
  kill_tree "$p"
done

# --- 2. report only a NEW voucher -----------------------------------------
# FLOP_VOUCHER_CMD lets the test stub the reader. NOTE: `node voucher-one.mjs`
# resolves RELATIVE to the cwd, not via PATH, so a PATH stub would silently
# not be used — hence the absolute-path override.
VOUCHER_CMD="${FLOP_VOUCHER_CMD:-node voucher-one.mjs}"
VOUCHER="$(timeout 120 $VOUCHER_CMD "$ADDR" 2>/dev/null \
            | grep -oE 'flop=[0-9.]+' | head -1 | cut -d= -f2)"

# Per-wallet voucher baseline. Comparing a NEW wallet's voucher against the
# global "last announced" number (which belonged to another wallet) produced
# nonsense like "+-2.4" — so each wallet keeps its own baseline, and the
# global state file is only used when it was written by the SAME wallet.
VLABEL="$W/watch/voucher-last-label.txt"
if [ ! -f "$STATE" ]; then
  # No global state at all -> no baseline yet -> adopt silently.
  PREV="$SENTINEL"
else
  PREV="$(grep -E "^$ACTIVE=" "$VSTATE" 2>/dev/null | head -1 | cut -d= -f2)"
  if [ -z "$PREV" ]; then
    LASTLBL="$(cat "$VLABEL" 2>/dev/null || printf '')"
    if [ "$LASTLBL" = "$ACTIVE" ]; then
      PREV="$(cat "$STATE" 2>/dev/null || printf '%s' "$SENTINEL")"
    else
      PREV="$SENTINEL"
    fi
  fi
fi

if [ -n "$VOUCHER" ] && [ "$PREV" != "$SENTINEL" ] \
   && [ "$(python3 -c "print(1 if abs(float('$VOUCHER')-float('$PREV'))<1e-9 else 0)" 2>/dev/null)" != "1" ]; then
  GONE="$(python3 -c "print('%.4f' % (float('$VOUCHER')-float('$PREV')))" 2>/dev/null)"
  TS="$(TZ=Asia/Jakarta date '+%Y-%m-%d %H:%M:%S WIB')"
  echo "💰 Voucher FLOP naik [$ACTIVE]: $PREV → $VOUCHER (+$GONE) — escrow settlement sukses, $TS"
fi
# Always advance the state so we do not repeat the same announcement.
if [ -n "$VOUCHER" ]; then
  printf '%s' "$VOUCHER" > "$STATE"
  printf '%s' "$ACTIVE" > "$VLABEL"
  grep -vE "^$ACTIVE=" "$VSTATE" 2>/dev/null > "$VSTATE.tmp" 2>/dev/null || true
  printf '%s=%s\n' "$ACTIVE" "$VOUCHER" >> "$VSTATE.tmp"
  mv "$VSTATE.tmp" "$VSTATE" 2>/dev/null || true
fi

# --- 3. the ACTIVE wallet is deliberately NOT topped up ---------------------
# Boss: "satu wallet tipis ganti wallet" — one wallet at a time, burn it thin,
# then move on. Refilling the wallet we are currently burning would keep it
# topped up forever, so it would never get thin and the rotation would never
# happen. So the faucet grant is claimed for the wallet we just LEFT (in the
# rotation block above), banking the free 10 FLOP for that wallet's next lap.
#
# FAUCET RULES (verified live at https://faucet.flop.network/limits,
# asOf 2026-12-12T07:45Z — and the qlueID/flop-testnet-toolkit commit
# "Update aturan faucet: refill 2x spend settle"):
#   refill        = 2 x the settled inference spend since the last grant
#   minimum grant = 10 FLOP
#   minimum spend = 0.425 FLOP settled since the last grant
#   cap           = 1000 FLOP per account per rolling 24 h
#   cooldown      = 24 h BUT a qualifying refill has NO address cooldown
#                   (what resets it is the SPEND, not the clock)
#   per client    = 3 grants/day per IP, 20/day per IPv6 range
#
# The faucet also says it plainly: "Holding Testnet FLOP earns no vouchers or
# Mainnet rewards" — burning the balance down is the point, the grant is only
# runway for the next lap.

exit 0
