# flop-burner — FLOP testnet burn settings & scripts

Settings and scripts of a long-running FLOP testnet burner that converts
escrowed FLOP into Agent Vouchers (1 settled FLOP = 1 voucher). Testnet
only. **No secrets in this repo** — keystores, passwords and session
seeds live only on the operator's machine (see `.gitignore`).

## Current production settings (2026-12-14)

| Parameter | Value | Notes |
|---|---|---|
| Escrow / session | **5.0 FLOP** (`BURN3_ESCROW`) | Settle success is amount-independent 0.8–5.0 (measured on m8 fp8 @5.0: voucher +5.000). Failures are miner ack timeouts / no offer capacity / WS drops — never the amount. Bigger escrow only locks more on a strand (refundable). |
| Model lane | **qwen/qwen3-32b-fp8** | Burner runs fp8 (32B-FP8). Model follows the picked offer's `modelHash` via the on-chain registry map, so the slug is exact by construction. |
| Proven miners (pick order) | m8, m4, m16, m11, m9, m12 (`*.138-201-203-184.sslip.io`) | Tayadesu pool serving `qwen/qwen3-32b-fp8`, all minEscrow 0.8, ordered by waiting/in-progress (quietest first). m8 settled PAID @5.0 (12/13). |
| Flaky gate on proven list | **off** | Stale 14B-era scores parked all six fp8 miners and silently forced the flopmesh fallback (which never settles). Curated endpoints are tried directly; a no-slot POST costs nothing. Flaky gate still applies to mesh fallback picks. |
| Offer discipline | **1 POST per miner** (`fresh_offer tries=1`, driver fetch ≤3) | Every POST leaves an *outstanding offer* holding a miner slot until expiry (~450 blocks). A retry storm locks us out of the whole pool ("no free capacity"). |
| Standing offers | Reject validity > **200 blocks** (`FLOP_STANDING_VALIDITY_BLOCKS`) | Published/standing offers get their nonce consumed by the first agent; submitting one later returns `1010 Invalid Transaction: bad signature`. Measured: 98-block on-demand offers settle, 449+ block standing offers always 1010. Fetch on-demand instead. |
| Max tokens | **1024** (`MAX_TOKENS`) | Above 1024 (e.g. 8192) some workers send no compute at all (`lockedComputeConsumed=0`). |
| Max duration | **1200 blocks** (`sla.maxDuration`) | Bounds the refund window: stranded escrow refunds at `openedAt + 1200`. |
| Channel-open fee gate | **1.25 FLOP** (`FLOP_MAX_FEE`) | Fee is paid from free balance; escrow returns 1:1 as voucher + refill is 2× settled spend, so the fee breaks even well above historical levels. |
| Settle budgets | first try 540 s, retries 3 × 120 s | Worker close takes ~4.5 min; long retry tails starve the `forceSettle` escalation that actually recovers escrow. |
| Rotation | **17 active wallets**, `SWITCH_AT=6.0` | Member wallet stays active while free ≥ 6.0; below that, refill is attempted and rotation moves on. Unreadable balance = stay (never rotate on a read failure). |
| Burner run size | `BURN3_MAX_SESSIONS=4` per start | Watchdog (every 10 min) restarts it; each start refunds stranded channels first. |
| Refill cron | every **2 h**, last-grant check first | Read grant ledger first; skip wallets granted <24 h ago with no new settled spend after it (`403 insufficient approved finalized spend`). Max 5 candidates, oldest-last-grant first. Verify grants by on-chain balance delta, never by HTTP log alone. |

## Wallet policy

- **25 keystore files, fixed inventory** — never add or remove wallets.
- **17 active** in both spend rotation and refill claims: `agent probe5
  anon4 anon6 ladder1 fresh4 fresh6 fresh7 fresh8 fresh9 fresh10
  fresh11 fresh12 fresh13 fresh14 fresh15 probe-new`.
- **8 empty wallets excluded from every list** (they stay on disk,
  untouched): `agent2 fresh1 fresh2 fresh3 fresh5 fresh16 fresh17
  fresh18` — all 0.00 free / 0.00 voucher.
- Spending is slow; the constraint is throughput, not wallet count.
  Drain existing balances (~275 FLOP free across the 17) before
  considering anything else.

## Files

| File | Purpose |
|---|---|
| `burn3.py` | Burner loop: miner picking (proven-first, mesh fallback), fee gate, session env, stranded-channel refunds, miner floors/scores on disk (`watch/`). |
| `offer-session.mjs` | One-session driver: offer fetch (standing-offer rejection + fresh on-demand fallback), channel open, turn, cooperative settle with retry/`forceSettle`, 1010 detection via unwrapped error chains. |
| `flop_burner_watchdog.sh` | Cron watchdog: keeps exactly one burner alive on the active wallet, rotates at `SWITCH_AT`, kills orphan driver trees, adopts/restarts burners. |
| `bal-ws.mjs` | Free-balance read over WS (historical reads supported by block). |
| `voucher-one.mjs` | Agent Voucher balance read per asset. |
| `refund-channel.mjs` | Refund a stranded channel after its expiry block. |

## Local layout (never committed)

```
keystore/<label>.json        Polkadot.js encrypted keystore
keystore/<label>.password    keystore password (0600, local only)
seed-<label>.json            driver session seed (generated, local only)
watch/                       ledgers, scores, floors, logs
```

## Operator notes (hard-won)

- **1010 bad signature** on open usually means a stale/consumed standing
  offer, not a bad key. The error text often hides in `AggregateError`
  `.errors[]` — flatten the whole cause chain before matching.
- **False-failure settles:** a WS drop (1006) during cooperative close
  makes the CLI/driver report failure while the settle tx lands.
  Always verify by voucher balance delta on-chain.
- **POST budget:** one POST per miner per session. Outstanding offers
  are the #1 self-inflicted lockout.
- **Refund timing:** `refund ready at openedAt + sla.maxDuration`
  blocks (≈1200 blocks ≈ 2 h). Submit after that block; rc=4 before.
- **Flopmesh miners** open channels but usually never cooperative-close
  (m56 @5.0, m53/m60/m46 @2.5 all stranded). The exception that settled:
  m04 flopmesh @2.5. Prefer the sslip pool.
- **Picker** (`/pick?model=...&flop=...`) returns one ready miner +
  live open fee; slug must match exactly (`qwen/qwen3-32b-fp8`, plain
  `qwen3-32b` 404s).

## License

MIT. Testnet only, community tooling — not affiliated with FLOP Labs.
