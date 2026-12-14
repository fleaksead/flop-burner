// Robust free-balance reader: WebSocket provider + retries, one address per call.
// WHY: bal-one.mjs uses an HTTP provider that the public RPC now answers with
// HTTP 429 (Too Many Requests) -> it returns nothing and the burner thinks the
// wallet has no funds. The WS provider (used by wallet-state.mjs) works.
//
// Usage: node bal-ws.mjs <addr> [<addr> ...]
import { ApiPromise, WsProvider } from '@polkadot/api';

const ADDRS = process.argv.slice(2);
const api = await ApiPromise.create({
  provider: new WsProvider('wss://testnet.flop.network', 60000),
  noInitWarn: true,
});
await api.isReady;

const head = await api.rpc.chain.getHeader();
console.log('HEAD', head.number.toNumber());
for (const a of ADDRS) {
  let acct = null;
  for (let i = 0; i < 5; i++) {
    try {
      acct = await api.query.system.account(a);
      break;
    } catch (e) {
      await new Promise((r) => setTimeout(r, 2000 + i * 1500));
    }
  }
  if (!acct) {
    console.log(`${a}  ERR unreadable`);
    continue;
  }
  const free = BigInt(acct.data.free.toString());
  const res = BigInt(acct.data.reserved.toString());
  console.log(`${a}  free=${(Number(free) / 1e18).toFixed(6)}  reserved=${(Number(res) / 1e18).toFixed(6)}  nonce=${acct.nonce.toNumber()}`);
}
await api.disconnect();
process.exit(0);
