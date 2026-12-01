/**
 * tools.ts: everyday agent tools, the second utility batch (2026-12-01).
 *
 *   GET /wallet-balance?address=0x…&chain=base|eth|arbitrum|optimism|polygon|all   $0.002
 *       native coin + USDC, USDT, WETH, DAI balances (or up to 10 ?tokens=) with USD values
 *   GET /resolve-name?name=vitalik.eth   |   ?address=0x…                          $0.001
 *       ENS and Basenames (*.base.eth) to an address, and an address to its primary name
 *   GET /domain-check?domain=uniswap.org                                            $0.003
 *       is this site safe to connect a wallet to? domain age (RDAP), TLS certificate, DNS,
 *       look-alikes of crypto brands and punycode homographs, as low / medium / high risk
 *   GET /url-metadata?url=https://…                                                 $0.001
 *       title, description, Open Graph / Twitter card, canonical URL, favicon, language
 *
 * Sources are public and free to use: JSON-RPC for balances and ENS, IANA's RDAP bootstrap and
 * the registries' RDAP servers for domain registration, DNS and TLS directly, and the page itself.
 * No upstream key, cost or licence. Network access to user-supplied hosts goes through the SSRF
 * guard in ported/lib/web.cjs (public addresses only, every redirect re-checked).
 */
import { Router, type Request, type Response } from "express";
import dns from "node:dns/promises";
import tls from "node:tls";
import { createPublicClient, fallback, http, parseAbi, type Address } from "viem";
import { mainnet, base as baseChain, arbitrum, optimism, polygon } from "viem/chains";
import { normalize } from "viem/ens";
import { parseHTML } from "linkedom";
import { getReceiveAddress } from "./wallet.js";
import { serve } from "./crypto.js";
import { priceToUsd } from "./stats.js";
import { price } from "./prices.js";
import { cryptoPrice } from "./data.js";
import web from "./ported/lib/web.cjs";

const NETWORK = (process.env.NETWORK?.trim() || "eip155:84532") as `${string}:${string}`;
export const PRICE_WALLET_BALANCE = price("PRICE_WALLET_BALANCE");
export const PRICE_RESOLVE_NAME = price("PRICE_RESOLVE_NAME");
export const PRICE_DOMAIN_CHECK = price("PRICE_DOMAIN_CHECK");
export const PRICE_URL_META = price("PRICE_URL_META");

const ADDR = /^0x[a-fA-F0-9]{40}$/;
const t = (ms: number) => ({ timeout: ms });

// ─── Chains and well-known tokens ────────────────────────────────────────────
type Tok = { symbol: string; address: Address; decimals: number; usd: "stable" | "eth" };
const CHAINS: Record<string, { client: any; native: string; tokens: Tok[] }> = {
  base: {
    client: createPublicClient({ chain: baseChain, transport: fallback([http("https://base-rpc.publicnode.com", t(10_000)), http("https://mainnet.base.org", t(10_000))]), batch: { multicall: true } }),
    native: "ETH",
    tokens: [
      { symbol: "USDC", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6, usd: "stable" },
      { symbol: "USDT", address: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2", decimals: 6, usd: "stable" },
      { symbol: "DAI", address: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb", decimals: 18, usd: "stable" },
      { symbol: "WETH", address: "0x4200000000000000000000000000000000000006", decimals: 18, usd: "eth" },
    ],
  },
  eth: {
    client: createPublicClient({ chain: mainnet, transport: fallback([http("https://ethereum-rpc.publicnode.com", t(10_000)), http("https://eth.drpc.org", t(10_000))]), batch: { multicall: true } }),
    native: "ETH",
    tokens: [
      { symbol: "USDC", address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6, usd: "stable" },
      { symbol: "USDT", address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", decimals: 6, usd: "stable" },
      { symbol: "DAI", address: "0x6B175474E89094C44Da98b954EedeAC495271d0F", decimals: 18, usd: "stable" },
      { symbol: "WETH", address: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", decimals: 18, usd: "eth" },
    ],
  },
  arbitrum: {
    client: createPublicClient({ chain: arbitrum, transport: fallback([http("https://arbitrum-one-rpc.publicnode.com", t(10_000)), http("https://arb1.arbitrum.io/rpc", t(10_000))]), batch: { multicall: true } }),
    native: "ETH",
    tokens: [
      { symbol: "USDC", address: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", decimals: 6, usd: "stable" },
      { symbol: "USDT", address: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", decimals: 6, usd: "stable" },
      { symbol: "DAI", address: "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1", decimals: 18, usd: "stable" },
      { symbol: "WETH", address: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1", decimals: 18, usd: "eth" },
    ],
  },
  optimism: {
    client: createPublicClient({ chain: optimism, transport: fallback([http("https://optimism-rpc.publicnode.com", t(10_000)), http("https://mainnet.optimism.io", t(10_000))]), batch: { multicall: true } }),
    native: "ETH",
    tokens: [
      { symbol: "USDC", address: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", decimals: 6, usd: "stable" },
      { symbol: "USDT", address: "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58", decimals: 6, usd: "stable" },
      { symbol: "DAI", address: "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1", decimals: 18, usd: "stable" },
      { symbol: "WETH", address: "0x4200000000000000000000000000000000000006", decimals: 18, usd: "eth" },
    ],
  },
  polygon: {
    client: createPublicClient({ chain: polygon, transport: fallback([http("https://polygon-bor-rpc.publicnode.com", t(10_000)), http("https://polygon-rpc.com", t(10_000))]), batch: { multicall: true } }),
    native: "POL",
    tokens: [
      { symbol: "USDC", address: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", decimals: 6, usd: "stable" },
      { symbol: "USDT", address: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", decimals: 6, usd: "stable" },
      { symbol: "DAI", address: "0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063", decimals: 18, usd: "stable" },
      { symbol: "WETH", address: "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619", decimals: 18, usd: "eth" },
    ],
  },
};
export const TOOL_CHAINS = Object.keys(CHAINS);
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)", "function symbol() view returns (string)"]);
const usdOf = (sym: string) => cryptoPrice(sym).then((p: any) => Number(p?.price_usd)).catch(() => null);
const r2 = (x: number) => Math.round(x * 100) / 100;
const r6 = (x: number) => Number(x.toPrecision(6));

// ─── /wallet-balance ─────────────────────────────────────────────────────────
async function balancesOn(chain: string, owner: Address, extra: Address[], prices: { ETH: number | null; POL: number | null }) {
  const c = CHAINS[chain];
  const nativeWei = await c.client.getBalance({ address: owner });
  const nativeAmt = Number(nativeWei) / 1e18;
  const nativePx = c.native === "POL" ? prices.POL : prices.ETH;
  const known = await Promise.all(c.tokens.map(async (tk) => {
    const raw = await c.client.readContract({ address: tk.address, abi: erc20, functionName: "balanceOf", args: [owner] }).catch(() => null);
    const amt = raw == null ? null : Number(raw) / 10 ** tk.decimals;
    const px = tk.usd === "stable" ? 1 : prices.ETH;
    return { symbol: tk.symbol, address: tk.address, balance: amt == null ? null : r6(amt), usd: amt == null || px == null ? null : r2(amt * px) };
  }));
  const custom = await Promise.all(extra.map(async (a) => {
    const [raw, dec, sym] = await Promise.all([
      c.client.readContract({ address: a, abi: erc20, functionName: "balanceOf", args: [owner] }).catch(() => null),
      c.client.readContract({ address: a, abi: erc20, functionName: "decimals" }).catch(() => null),
      c.client.readContract({ address: a, abi: erc20, functionName: "symbol" }).catch(() => null),
    ]);
    const amt = raw == null || dec == null ? null : Number(raw) / 10 ** Number(dec);
    return { symbol: sym ?? null, address: a, balance: amt == null ? null : r6(amt), usd: null };
  }));
  const tokens = [...known.filter((x) => (x.balance ?? 0) > 0), ...custom];
  const usd = (nativePx == null ? 0 : nativeAmt * nativePx) + tokens.reduce((s, x) => s + (x.usd ?? 0), 0);
  return { chain, native: { symbol: c.native, balance: r6(nativeAmt), usd: nativePx == null ? null : r2(nativeAmt * nativePx) }, tokens, total_usd_known: r2(usd) };
}
export async function walletBalance(address: string, chain: string, extra: string[]) {
  const owner = address as Address;
  const [ETH, POL] = await Promise.all([usdOf("ETH"), usdOf("POL")]);
  const chains = chain === "all" ? TOOL_CHAINS : [chain];
  const per = await Promise.all(chains.map((c) => balancesOn(c, owner, chain === "all" ? [] : (extra as Address[]), { ETH, POL }).catch((e) => ({ chain: c, error: String(e?.shortMessage ?? e?.message ?? e).slice(0, 120) }))));
  return {
    address: owner,
    chains: per,
    total_usd_known: r2(per.reduce((s: number, p: any) => s + (p.total_usd_known ?? 0), 0)),
    priced: "Native coins at the Coinbase spot price, stablecoins at $1, WETH at ETH. Custom ?tokens= are returned unpriced. Tokens with a zero balance are omitted.",
    as_of: new Date().toISOString(),
  };
}

// ─── /resolve-name ───────────────────────────────────────────────────────────
export async function resolveName(name: string | null, address: string | null) {
  const c = CHAINS.eth.client;
  if (name) {
    let norm: string;
    try { norm = normalize(name.trim()); } catch { return { query: name, error: "invalid_name", detail: "Not a valid ENS name." }; }
    const addr = await c.getEnsAddress({ name: norm });
    const kind = norm.endsWith(".base.eth") ? "basename" : "ens";
    return { query: name, name: norm, type: kind, address: addr ?? null, resolved: !!addr,
      note: addr ? "Resolved through ENS (Basenames resolve via ENS's cross-chain gateway). Always confirm the address before sending funds." : "This name has no address record.",
      as_of: new Date().toISOString() };
  }
  const n = await c.getEnsName({ address: address as Address }).catch(() => null);
  return { query: address, address, primary_name: n ?? null, resolved: !!n,
    note: n ? "The wallet's primary ENS name (reverse record, verified forward)." : "This address has not set a primary ENS name.",
    as_of: new Date().toISOString() };
}

// ─── /domain-check ───────────────────────────────────────────────────────────
// Official domains of brands that phishing kits impersonate. A domain that contains or nearly
// spells one of these names but is not on its list is a look-alike.
const BRANDS: Record<string, string[]> = {
  coinbase: ["coinbase.com", "coinbase.org", "base.org"], metamask: ["metamask.io"], uniswap: ["uniswap.org", "app.uniswap.org"],
  opensea: ["opensea.io"], binance: ["binance.com", "binance.us"], phantom: ["phantom.app", "phantom.com"], aave: ["aave.com"],
  lido: ["lido.fi"], curve: ["curve.fi", "curve.finance"], pancakeswap: ["pancakeswap.finance"], sushi: ["sushi.com"],
  ledger: ["ledger.com"], trezor: ["trezor.io"], etherscan: ["etherscan.io"], basescan: ["basescan.org"], rabby: ["rabby.io"],
  zora: ["zora.co"], aerodrome: ["aerodrome.finance"], jupiter: ["jup.ag"], raydium: ["raydium.io"], blur: ["blur.io"],
  kraken: ["kraken.com"], arbitrum: ["arbitrum.io", "arbitrum.foundation"], optimism: ["optimism.io"], polygon: ["polygon.technology"],
  solana: ["solana.com"], ethereum: ["ethereum.org"], walletconnect: ["walletconnect.com", "walletconnect.network"], safe: ["safe.global"],
  pumpfun: ["pump.fun"], hyperliquid: ["hyperliquid.xyz"], eigenlayer: ["eigenlayer.xyz"], layerzero: ["layerzero.network"],
};
function lev(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
let RDAP: { at: number; map: Record<string, string> } | null = null;
async function rdapBase(tld: string): Promise<string | null> {
  if (!RDAP || Date.now() - RDAP.at > 24 * 3600_000) {
    const b: any = await (await fetch("https://data.iana.org/rdap/dns.json", { signal: AbortSignal.timeout(10_000) })).json();
    const map: Record<string, string> = {};
    for (const [tlds, urls] of b.services) for (const x of tlds) map[x] = urls[0];
    RDAP = { at: Date.now(), map };
  }
  return RDAP.map[tld] ?? null;
}
function tlsInfo(host: string): Promise<any> {
  return new Promise((resolve) => {
    const s = tls.connect({ host, port: 443, servername: host, timeout: 8000, rejectUnauthorized: false }, () => {
      const c: any = s.getPeerCertificate();
      resolve({ valid: s.authorized, error: s.authorized ? null : String(s.authorizationError ?? ""), issuer: c?.issuer?.O ?? c?.issuer?.CN ?? null,
        valid_from: c?.valid_from ? new Date(c.valid_from).toISOString() : null, valid_to: c?.valid_to ? new Date(c.valid_to).toISOString() : null });
      s.end();
    });
    s.on("error", (e) => resolve({ valid: false, error: String(e.message).slice(0, 120) }));
    s.on("timeout", () => { s.destroy(); resolve({ valid: false, error: "timeout" }); });
  });
}
export async function domainCheck(input: string) {
  const domain = input.trim().toLowerCase().replace(/^https?:\/\//, "").split(/[/?#:]/)[0].replace(/\.$/, "");
  // Public DNS only: never probe internal hosts. A domain that does not resolve is still checked
  // (registration age and look-alike name), because fresh phishing domains often have no site yet.
  let resolves = true;
  try { await (web as any).assertSafeUrl("https://" + domain); }
  catch (err: any) {
    if (/cannot resolve|resolved to nothing/.test(String(err?.message))) resolves = false;
    else throw err;
  }
  const labels = domain.split(".");
  const tld = labels[labels.length - 1];
  const registrable = labels.slice(-2).join(".");
  const sld = labels.length >= 2 ? labels[labels.length - 2] : domain;
  const [rdap, cert, a, mx] = await Promise.all([
    rdapBase(tld).then(async (b) => {
      if (!b) return null;
      const r = await fetch(b.replace(/\/?$/, "/") + "domain/" + registrable, { headers: { accept: "application/rdap+json" }, signal: AbortSignal.timeout(10_000) });
      if (r.status === 404) return { notRegistered: true };
      return r.ok ? r.json() : null;
    }).catch(() => null),
    resolves ? tlsInfo(domain) : Promise.resolve({ valid: false, error: "domain does not resolve" }),
    resolves ? dns.resolve4(domain).catch(() => []) : Promise.resolve([]),
    dns.resolveMx(registrable).catch(() => []),
  ]);
  const ev = (k: string) => (rdap as any)?.events?.find((e: any) => e.eventAction === k)?.eventDate ?? null;
  const registered = ev("registration");
  const ageDays = registered ? Math.floor((Date.now() - Date.parse(registered)) / 86_400_000) : null;
  const registrar = (rdap as any)?.entities?.find((e: any) => (e.roles ?? []).includes("registrar"))?.vcardArray?.[1]?.find((v: any) => v[0] === "fn")?.[3] ?? null;

  const flags: string[] = [];
  let score = 0;
  const isOfficial = Object.values(BRANDS).some((ds) => ds.some((d) => domain === d || domain.endsWith("." + d)));
  if (!isOfficial) {
    const sldBare = sld.replace(/-/g, "");
    for (const [brand, ds] of Object.entries(BRANDS)) {
      if (brand.length >= 4 && (sldBare.includes(brand) || (sldBare.length >= 5 && lev(sldBare, brand) <= (brand.length >= 7 ? 2 : 1)))) {
        flags.push(`looks like ${brand} but is not its official domain (${ds[0]})`); score += 60; break;
      }
    }
  }
  if ((rdap as any)?.notRegistered) { flags.push("this domain is not registered at all: anything claiming to live there is fake"); score += 10; }
  if (labels.some((l) => l.startsWith("xn--"))) { flags.push("punycode (internationalized) domain: can imitate another domain with look-alike letters"); score += 40; }
  if (ageDays != null && ageDays < 30) { flags.push(`registered ${ageDays} days ago`); score += 40; }
  else if (ageDays != null && ageDays < 180) { flags.push(`registered ${ageDays} days ago (under 6 months)`); score += 15; }
  if (resolves && !cert.valid) { flags.push(`no valid HTTPS certificate (${cert.error || "unknown"})`); score += 25; }
  if (!resolves) { flags.push("domain does not resolve: no live site right now"); score += 5; }
  else if (!(a as string[]).length) { flags.push("no IPv4 address: the site may not be live"); score += 5; }
  const risk = isOfficial ? "low" : score >= 60 ? "high" : score >= 25 ? "medium" : "low";
  return {
    domain,
    resolves,
    registered: (rdap as any)?.notRegistered ? false : rdap ? true : null,
    registrable_domain: registrable,
    risk,
    risk_score: Math.min(100, isOfficial ? 0 : score),
    official_brand_domain: isOfficial,
    flags,
    registration: { registered, expires: ev("expiration"), age_days: ageDays, registrar, source: rdap ? "rdap" : "unavailable for this TLD" },
    tls: cert,
    dns: { a: (a as string[]).slice(0, 4), mx: (mx as any[]).map((m) => m.exchange).slice(0, 3) },
    note: "Signals, not a guarantee: a clean result means none of these red flags fired. Check the exact URL before connecting a wallet or signing anything.",
    as_of: new Date().toISOString(),
  };
}

// ─── /url-metadata ───────────────────────────────────────────────────────────
export async function urlMetadata(url: string) {
  const r: any = await (web as any).web(url, "GET");
  const ct = String(r.contentType || "").toLowerCase();
  const body = String(r.body ?? "");
  // Bot walls (Cloudflare "Just a moment...", 403/429/503) are not the page: say so instead of
  // returning the challenge page's title as if it were the site's.
  if (r.status >= 400 || /just a moment|cf-chl|challenge-platform|attention required/i.test(body.slice(0, 5000)))
    return null; // uncharged: serve() answers 404 with the route's explanation
  if (!ct.includes("html")) return { url, status: r.status, content_type: ct || null, title: null, detail: "Not an HTML page." };
  const { document } = parseHTML(body);
  const meta = (sel: string) => (document as any).querySelector(sel)?.getAttribute("content") ?? null;
  const link = (sel: string) => (document as any).querySelector(sel)?.getAttribute("href") ?? null;
  const abs = (h: string | null) => { try { return h ? new URL(h, url).toString() : null; } catch { return null; } };
  return {
    url,
    status: r.status,
    title: meta('meta[property="og:title"]') ?? (document as any).title ?? null,
    description: meta('meta[property="og:description"]') ?? meta('meta[name="description"]'),
    image: abs(meta('meta[property="og:image"]') ?? meta('meta[name="twitter:image"]')),
    site_name: meta('meta[property="og:site_name"]'),
    type: meta('meta[property="og:type"]'),
    twitter_card: meta('meta[name="twitter:card"]'),
    canonical: abs(link('link[rel="canonical"]')),
    favicon: abs(link('link[rel="icon"]') ?? link('link[rel="shortcut icon"]') ?? "/favicon.ico"),
    language: (document as any).documentElement?.getAttribute("lang") ?? null,
    as_of: new Date().toISOString(),
  };
}

// ─── Validation, router, x402, catalog, discovery ────────────────────────────
export const TOOL_PATHS = new Set(["/wallet-balance", "/resolve-name", "/domain-check", "/url-metadata"]);
const parseTokens = (raw: unknown) => String(raw ?? "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 10);
export function validateTools(path: string, q: Record<string, any>): string | null {
  if (path === "/wallet-balance") {
    const chain = String(q.chain ?? "base").toLowerCase();
    if (chain !== "all" && !CHAINS[chain]) return `unsupported chain. supported: ${TOOL_CHAINS.join(", ")}, all`;
    if (q.address !== undefined && !ADDR.test(String(q.address))) return "address must be a 0x… wallet address";
    if (parseTokens(q.tokens).some((a) => !ADDR.test(a))) return "each ?tokens= entry must be a 0x… token address";
  }
  if (path === "/resolve-name" && q.address !== undefined && !ADDR.test(String(q.address))) return "address must be a 0x… address";
  if (path === "/domain-check" && q.domain !== undefined && !/^(https?:\/\/)?[a-z0-9.-]+\.[a-z]{2,}([/?#:].*)?$/i.test(String(q.domain))) return "domain must look like example.com";
  if (path === "/url-metadata" && q.url !== undefined) {
    try { const u = new URL(String(q.url)); if (u.protocol !== "http:" && u.protocol !== "https:") return "url must be http(s)"; }
    catch { return "url must be an absolute http(s) URL"; }
  }
  return null;
}

export const toolsRouter: Router = Router();
toolsRouter.get("/wallet-balance", (req: Request, res: Response) => {
  const a = String(req.query.address ?? ""), chain = String(req.query.chain ?? "base").toLowerCase();
  return serve(res, "GET /wallet-balance", priceToUsd(PRICE_WALLET_BALANCE), a.slice(0, 12), () => (ADDR.test(a) ? walletBalance(a, chain, parseTokens(req.query.tokens)) : Promise.resolve(null)),
    "usage: /wallet-balance?address=0x…&chain=base (or chain=all)");
});
toolsRouter.get("/resolve-name", (req: Request, res: Response) => {
  const name = req.query.name ? String(req.query.name) : null, a = req.query.address ? String(req.query.address) : null;
  return serve(res, "GET /resolve-name", priceToUsd(PRICE_RESOLVE_NAME), (name ?? a ?? "").slice(0, 24), () => (name || (a && ADDR.test(a)) ? resolveName(name, a) : Promise.resolve(null)),
    "usage: /resolve-name?name=vitalik.eth  or  /resolve-name?address=0x…");
});
toolsRouter.get("/domain-check", (req: Request, res: Response) => {
  const d = String(req.query.domain ?? "");
  return serve(res, "GET /domain-check", priceToUsd(PRICE_DOMAIN_CHECK), d.slice(0, 40), () => (d ? domainCheck(d) : Promise.resolve(null)),
    "usage: /domain-check?domain=app.uniswap.org");
});
toolsRouter.get("/url-metadata", (req: Request, res: Response) => {
  const u = String(req.query.url ?? "");
  return serve(res, "GET /url-metadata", priceToUsd(PRICE_URL_META), u.slice(0, 40), () => (u ? urlMetadata(u) : Promise.resolve(null)),
    "No metadata: the url is missing, the page answered an error, or the site blocks automated access (e.g. a Cloudflare bot check). You were not charged. usage: /url-metadata?url=https://example.com");
});

function accept(p: string, description: string) {
  return { accepts: [{ scheme: "exact", price: p, network: NETWORK, payTo: getReceiveAddress() }], description, mimeType: "application/json" };
}
const D = {
  bal: "Wallet balance API: native ETH/POL plus USDC, USDT, DAI and WETH balances with USD values for any address on Base, Ethereum, Arbitrum, Optimism or Polygon, or all five at once (chain=all). Add up to 10 custom ?tokens=. $0.002, no API key.",
  ens: "Resolve ENS and Basenames: vitalik.eth or name.base.eth to a wallet address, or an address to its primary ENS name. Check before sending funds. $0.001, no API key.",
  dom: "Domain check / phishing check: is this website safe to connect a wallet to? Domain age from the registry (RDAP), TLS certificate, DNS, and look-alikes of crypto brands (Uniswap, MetaMask, Coinbase…) or punycode homographs, as low / medium / high risk with reasons. $0.003, no API key.",
  meta: "URL metadata / link preview: a page's title, description, Open Graph and Twitter card image, canonical URL, favicon and language in one call. $0.001, no API key.",
};
export const toolsRoutes = {
  "GET /wallet-balance": accept(PRICE_WALLET_BALANCE, D.bal),
  "GET /resolve-name": accept(PRICE_RESOLVE_NAME, D.ens),
  "GET /domain-check": accept(PRICE_DOMAIN_CHECK, D.dom),
  "GET /url-metadata": accept(PRICE_URL_META, D.meta),
};
export const toolsCatalog = [
  { route: "GET /wallet-balance", price: PRICE_WALLET_BALANCE, params: "?address=0x…&chain=base|all", desc: "Native + stablecoin + WETH balances in USD (5 chains)" },
  { route: "GET /resolve-name", price: PRICE_RESOLVE_NAME, params: "?name=vitalik.eth | ?address=0x…", desc: "ENS / Basename to address and back" },
  { route: "GET /domain-check", price: PRICE_DOMAIN_CHECK, params: "?domain=app.uniswap.org", desc: "Phishing check: domain age, TLS, look-alikes → risk" },
  { route: "GET /url-metadata", price: PRICE_URL_META, params: "?url=https://…", desc: "Title, description, preview image, canonical, favicon" },
];
export const toolsDiscovery = [
  { method: "GET", path: "/wallet-balance", price: PRICE_WALLET_BALANCE, description: D.bal,
    input: { address: { type: "string", required: true, example: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045" }, chain: { type: "string", required: false, default: "base", enum: [...TOOL_CHAINS, "all"] }, tokens: { type: "string", required: false, description: "comma-separated extra token addresses, max 10" } },
    output_example: { address: "0xd8dA…6045", chains: [{ chain: "base", native: { symbol: "ETH", balance: 0.42, usd: 1260.5 }, tokens: [{ symbol: "USDC", balance: 150, usd: 150 }], total_usd_known: 1410.5 }], total_usd_known: 1410.5 } },
  { method: "GET", path: "/resolve-name", price: PRICE_RESOLVE_NAME, description: D.ens,
    input: { name: { type: "string", required: false, example: "vitalik.eth" }, address: { type: "string", required: false } },
    output_example: { query: "vitalik.eth", type: "ens", address: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", resolved: true } },
  { method: "GET", path: "/domain-check", price: PRICE_DOMAIN_CHECK, description: D.dom,
    input: { domain: { type: "string", required: true, example: "app.uniswap.org" } },
    output_example: { domain: "uniswap-claim.xyz", risk: "high", risk_score: 100, flags: ["looks like uniswap but is not its official domain (uniswap.org)", "registered 3 days ago"], registration: { age_days: 3 } } },
  { method: "GET", path: "/url-metadata", price: PRICE_URL_META, description: D.meta,
    input: { url: { type: "string", required: true, example: "https://github.com/coinbase/x402" } },
    output_example: { title: "GitHub - coinbase/x402: A payments protocol for the internet. Built on HTTP.", description: "A payments protocol for the internet…", image: "https://opengraph.githubassets.com/…", canonical: "https://github.com/coinbase/x402" } },
];
