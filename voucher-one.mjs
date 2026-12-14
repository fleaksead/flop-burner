// On-chain voucher total for ONE address (campaign instruments), fast + no
// explorer dependency. The flopscan /vouchers endpoint intermittently answers
// 503 ("Era-T reader unavailable"), so the burner must not rely on it.
//
// Usage: node voucher-one.mjs <addr>
import { ApiPromise, WsProvider } from '@polkadot/api';

const ADDR = process.argv[2];
const api = await ApiPromise.create({
  provider: new WsProvider('wss://testnet.flop.network', 60000),
  noInitWarn: true,
});
await api.isReady;

let instruments = [];
try {
  const c = await api.query.campaign.campaign();
  instruments = c.toJSON()?.active?.deployment?.instruments ?? [];
} catch (e) {
  console.log('CAMPAIGN_ERR', String(e.message).slice(0, 100));
}
if (!instruments.length) instruments = ['0x9eeb574d95c5fec6786b691f65a4b78ca519c5241883113a15418f44f7f076ee'];

let total = 0n;
const parts = [];
for (const id of instruments) {
  try {
    const b = await api.query.assets.account(id, ADDR);
    const bal = BigInt(b.toJSON()?.balance ?? '0');
    total += bal;
    parts.push(`${id.slice(0, 10)}=${bal}`);
  } catch (e) {
    parts.push(`${id.slice(0, 10)}=ERR`);
  }
}
console.log(`VOUCHER ${ADDR} total=${total} flop=${(Number(total) / 1e18).toFixed(6)} parts=${parts.join(',')}`);
await api.disconnect();
process.exit(0);
