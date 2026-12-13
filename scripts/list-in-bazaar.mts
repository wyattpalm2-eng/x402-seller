/**
 * list-in-bazaar.mts: buy each route once so Coinbase's Bazaar lists it.
 *
 *   npx tsx scripts/list-in-bazaar.mts            # buy every route not yet in the Bazaar, cheapest first
 *   npx tsx scripts/list-in-bazaar.mts --dry-run  # show the plan, spend nothing
 *   npx tsx scripts/list-in-bazaar.mts --via payai # same for PayAI's directory (settles via PayAI)
 *   npx tsx scripts/list-in-bazaar.mts --refresh /price,/stock  # re-buy listed routes so the directory
 *                                                   # picks up a changed description / new networks
 *
 * The Bazaar indexes a route only after that route's first payment settles through Coinbase's CDP
 * facilitator, and our server routes settlement to CDP first. Each purchase is a real USDC transfer
 * from the burner (wallet.json) to our own payTo, so the money comes straight back; the facilitator
 * pays gas. Every tx hash is appended to data/self_tests.json, which every sales count, buyer list,
 * scoreboard rank and trust score excludes. These are settlement tests, not revenue.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm";
import { privateKeyToAccount } from "viem/accounts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "https://x402-seller.sweetteacleaning.workers.dev";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const DRY = process.argv.includes("--dry-run");
const PAYAI = process.argv.includes("payai");
const ROUTES_KEY = PAYAI ? "payai_routes" : "routes";
const ri = process.argv.indexOf("--refresh");
const REFRESH = new Set(ri > 0 ? String(process.argv[ri + 1] ?? "").split(",").map((x) => x.trim()).filter(Boolean) : []);

const pk = JSON.parse(fs.readFileSync(path.join(ROOT, "wallet.json"), "utf8")).privateKey as `0x${string}`;
const account = privateKeyToAccount(pk);

async function usdc(addr: string): Promise<number> {
  const r = await fetch("https://mainnet.base.org", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: USDC, data: "0x70a08231" + "0".repeat(24) + addr.slice(2).toLowerCase() }, "latest"] }) });
  return Number(BigInt((await r.json() as any).result)) / 1e6;
}

// Routes already in the directory
const listed = new Set<string>();
const DISCOVERY = PAYAI ? "https://facilitator.payai.network/discovery/resources" : "https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources";
for (let off = 0; off < 60_000; off += 1000) {
  const j: any = await (await fetch(`${DISCOVERY}?limit=1000&offset=${off}`)).json();
  for (const it of j.items ?? []) {
    const url = typeof it.resource === "string" ? it.resource : it.resource?.url;
    if (String(url).startsWith(BASE)) listed.add(new URL(url).pathname.replace(/\/0x[0-9a-fA-F]{40}/g, "/{address}"));
  }
  if ((j.items ?? []).length < 1000) break;
}
console.log(`already in ${PAYAI ? "PayAI" : "Bazaar"}:`, [...listed]);

// Routes we already bought (the Bazaar can take a while to index them; never buy a route twice)
const testsFile0 = path.join(ROOT, "data", "self_tests.json");
const bought = new Set<string>(Object.keys(JSON.parse(fs.readFileSync(testsFile0, "utf8"))[ROUTES_KEY] ?? {}));
if (bought.size) console.log("already bought, waiting on Bazaar indexing:", [...bought]);

// Build one valid call per route from the examples feed
const ex: any = await (await fetch(`${BASE}/examples`)).json();
const plan = (ex.endpoints as any[]).map((e) => {
  let p = String(e.call).replace(/^GET /, "").replace(BASE, "");
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries<any>(e.input ?? {})) {
    const val = v.example ?? v.default ?? v.enum?.[0];
    if (val === undefined) continue;
    // PEPE's address is an Ethereum token; on chain=base it would 404 (uncharged, so never listed).
    const v2 = String(val).toLowerCase() === "0x6982508145454ce325ddbe47a25d4ec3d2311933" ? "0x940181a94A35A4569E4529A3CDfB74e38FD98631" : String(val);
    if (p.includes(`{${k}}`)) p = p.replace(`{${k}}`, encodeURIComponent(v2));
    else if (p.includes(`:${k}`)) p = p.replace(`:${k}`, encodeURIComponent(v2));
    else q.set(k, v2.includes(",") ? v2.split(",").map((a) => a.toLowerCase() === "0x6982508145454ce325ddbe47a25d4ec3d2311933" ? "0x940181a94A35A4569E4529A3CDfB74e38FD98631" : a).join(",") : v2);
  }
  const template = String(e.call).replace(/^GET /, "").replace(BASE, "").replace(/:(\w+)/g, "{$1}");
  return { template, url: BASE + p + (q.toString() ? "?" + q : ""), price: Number(String(e.price).replace("$", "")) };
}).filter((x) => (REFRESH.size ? REFRESH.has(x.template) : !listed.has(x.template) && !bought.has(x.template))).sort((a, b) => a.price - b.price);

let bal = await usdc(account.address);
console.log(`burner ${account.address} holds $${bal}; ${plan.length} routes to list, $${plan.reduce((a, x) => a + x.price, 0).toFixed(3)} total`);
if (DRY) { for (const x of plan) console.log(`  $${x.price}  ${x.url}`); process.exit(0); }

const payFetch = wrapFetchWithPaymentFromConfig(fetch, { schemes: [{ network: "eip155:8453", client: new ExactEvmScheme(account) }] });
const testsFile = path.join(ROOT, "data", "self_tests.json");
const results: { route: string; status: number | string; tx?: string; network?: string }[] = [];
for (const x of plan) {
  if (x.price > bal + 1e-9) { results.push({ route: x.template, status: "skipped: not enough in the burner" }); continue; }
  try {
    const res = await payFetch(x.url, { method: "GET", headers: PAYAI ? { "x-settle-via": "payai" } : {} });
    const h = res.headers.get("payment-response") ?? res.headers.get("x-payment-response");
    const s: any = h ? decodePaymentResponseHeader(h) : null;
    await res.text();
    const tx = s?.transaction ?? s?.txHash;
    if (tx) {
      const t = JSON.parse(fs.readFileSync(testsFile, "utf8"));
      t.txs = [...new Set([...(t.txs ?? []), String(tx).toLowerCase()])];
      t[ROUTES_KEY] = { ...(t[ROUTES_KEY] ?? {}), [x.template]: String(tx).toLowerCase() };
      fs.writeFileSync(testsFile, JSON.stringify(t, null, 2) + "\n");
      bal -= x.price;
    }
    results.push({ route: x.template, status: res.status, tx, network: s?.network });
    console.log(`  ${res.status}  $${x.price}  ${x.template}  ${tx ?? "(no settlement)"}`);
  } catch (e: any) {
    results.push({ route: x.template, status: "error: " + String(e?.message ?? e).slice(0, 120) });
    console.log(`  ERR  ${x.template}  ${String(e?.message ?? e).slice(0, 120)}`);
  }
  await new Promise((r) => setTimeout(r, 1500));
}
const ok = results.filter((r) => r.status === 200 && r.tx).length;
console.log(`\nsettled ${ok}/${plan.length}; burner now ~$${(await usdc(account.address)).toFixed(3)}`);
for (const r of results.filter((r) => !(r.status === 200 && r.tx))) console.log("  not settled:", r.route, r.status);
