/**
 * listing-seo.ts: the name and search tags each paid route shows in x402 directories.
 *
 * Why: CDP Bazaar's search (GET /discovery/search, hybrid keyword + semantic, top 20 only) is how
 * agent wallets find a paid tool. A test on 2026-12-02 ran 35 queries our tools answer ("uuid",
 * "calculator", "sec filings", "weather", …) and we were in the top 20 for 2. The listings that win
 * carry `serviceName` ("UUID generator") and `tags` (["uuid","guid","unique id",…]) on the 402's
 * resource object; ours sent serviceName "x402-seller" and no tags. Bazaar re-reads these fields
 * whenever a payment settles on the route.
 *
 * Limits (enforced by @x402/core's schema): name 1-32 printable ASCII; at most 5 tags, each 1-32
 * printable ASCII. `seoFor()` trims to those limits so a long entry can never break a 402.
 * Keys use the `routes` form (":param").
 */
type Seo = [name: string, tags: string[]];

const SEO: Record<string, Seo> = {
  // Crypto prices and markets
  "/price": ["Crypto price API", ["crypto price", "bitcoin price", "token price", "eth price", "spot price"]],
  "/prices": ["Batch crypto prices", ["crypto prices", "batch prices", "token prices", "portfolio prices", "spot price"]],
  "/crypto-price": ["Crypto price", ["crypto price", "token price", "coin price", "price usd", "spot price"]],
  "/btc-price": ["Bitcoin price", ["bitcoin price", "btc price", "btc usd", "crypto price", "spot price"]],
  "/stock": ["Stock price quote", ["stock price", "stock quote", "etf price", "ticker quote", "equities"]],
  "/markets": ["Crypto market cap ranking", ["crypto markets", "market cap", "top coins", "24h change", "coin ranking"]],
  "/movers": ["Crypto top gainers and losers", ["top gainers", "top losers", "crypto movers", "price change", "market movers"]],
  "/pulse": ["Crypto market overview", ["market overview", "crypto market", "fear and greed", "market breadth", "top movers"]],
  "/brief": ["Crypto market regime", ["market regime", "risk on risk off", "crypto sentiment", "market signal", "trend"]],
  "/briefs": ["Crypto regime for many coins", ["market regime", "crypto sentiment", "basket", "risk on risk off", "trend"]],
  "/signal": ["Crypto trading signal", ["trading signal", "bullish bearish", "crypto signal", "trend signal", "momentum"]],
  "/watchlist": ["Crypto watchlist signals", ["watchlist", "trading signals", "crypto signal", "portfolio", "momentum"]],
  "/candles": ["Crypto OHLCV candles", ["ohlcv", "candles", "candlestick", "price history", "klines"]],
  "/orderbook-top": ["Order book top of book", ["order book", "best bid ask", "spread", "orderbook", "exchange depth"]],
  "/hyperliquid-prices": ["Hyperliquid perp prices", ["hyperliquid", "perp prices", "perpetuals", "mark price", "funding"]],
  "/perp-gainers": ["Perp top gainers (Hyperliquid)", ["perp gainers", "perpetuals", "hyperliquid", "top movers", "funding rate"]],
  "/derivs": ["Funding rates and open interest", ["funding rate", "open interest", "perpetuals", "derivatives", "basis"]],
  "/kimchi-premium": ["Kimchi premium", ["kimchi premium", "korea premium", "upbit", "arbitrage", "bitcoin premium"]],
  "/fear-greed": ["Crypto fear and greed index", ["fear and greed", "crypto sentiment", "sentiment index", "market mood", "fgi"]],
  "/etf/flows": ["Bitcoin ETF flows", ["etf flows", "bitcoin etf", "spot etf", "ibit", "fund flows"]],
  "/oracle-price": ["Chainlink oracle price", ["chainlink", "oracle price", "price feed", "onchain price", "data feed"]],
  "/swap-quote": ["DEX swap quote", ["swap quote", "dex quote", "token swap", "best route", "price impact"]],
  "/pool-info": ["Liquidity pool info", ["liquidity pool", "uniswap pool", "pool reserves", "tvl", "amm"]],
  "/launch-survival": ["Launches ranked by survival odds", ["new token launches", "rug probability", "survival odds", "memecoin screener", "launch ranking"]],
  "/best-venue": ["Best chain to buy a token", ["best chain", "cheapest chain to buy", "cross-chain price", "where to trade", "gas included"]],
  "/trade-sim": ["Trade size simulator", ["price impact", "slippage", "trade simulation", "max trade size", "liquidity depth"]],
  "/dex-search": ["DEX pair search", ["dex search", "token pairs", "dexscreener", "liquidity", "new pairs"]],
  "/onchain/token": ["Onchain token market data", ["token data", "dex price", "liquidity", "volume", "market cap"]],
  "/onchain/trending": ["Trending tokens onchain", ["trending tokens", "trending", "dex trending", "memecoins", "hot tokens"]],
  "/onchain/new": ["New token pairs", ["new tokens", "new pairs", "token launches", "fresh pools", "memecoins"]],
  "/alpha/launches": ["New token launch scanner", ["token launches", "new tokens", "rug check", "launch scanner", "memecoins"]],
  "/stablecoin-pegs": ["Stablecoin peg monitor", ["stablecoin peg", "depeg", "usdc price", "usdt price", "stablecoins"]],
  "/stablecoin-supply": ["Stablecoin supply", ["stablecoin supply", "usdc supply", "usdt supply", "market cap", "stablecoins"]],
  "/convert": ["Crypto and fiat converter", ["currency converter", "crypto converter", "convert", "exchange rate", "fx"]],

  // Token safety
  "/vet": ["Rug pull and honeypot check", ["rug pull", "honeypot", "token safety", "scam check", "rug check"]],
  "/verdict": ["Token verdict A to F", ["token verdict", "rug pull", "honeypot", "token grade", "token safety"]],
  "/token-verdict": ["Token verdict A to F", ["token verdict", "rug pull", "honeypot", "token grade", "token safety"]],
  "/rug-check": ["Rug pull checker", ["rug pull", "rug check", "token safety", "scam token", "liquidity lock"]],
  "/honeypot-check": ["Honeypot checker", ["honeypot", "honeypot check", "sell tax", "token safety", "scam token"]],
  "/token-safety": ["Token safety check", ["token safety", "rug pull", "honeypot", "scam check", "contract risk"]],
  "/scam-check": ["Token scam check", ["scam check", "scam token", "rug pull", "honeypot", "token safety"]],
  "/onchain/safety": ["Honeypot and rug risk score", ["honeypot", "rug pull", "risk score", "token safety", "sell tax"]],
  "/onchain/liquidity": ["Liquidity pull detector", ["liquidity pull", "rug pull", "liquidity", "pool drain", "token safety"]],
  "/screen": ["Batch token rug check", ["batch rug check", "honeypot", "rug pull", "token safety", "screener"]],
  "/token/risk/:address": ["Token risk score", ["token risk", "risk score", "rug pull", "token safety", "scam check"]],
  "/token/wash/:address": ["Wash trading detector", ["wash trading", "fake volume", "volume check", "token safety", "manipulation"]],
  "/token/concentration/:address": ["Token holder concentration", ["holder concentration", "whales", "top holders", "token holders", "distribution"]],
  "/wallet/fingerprint/:address": ["Wallet risk profile", ["wallet risk", "wallet profile", "address risk", "wallet analysis", "kyt"]],
  "/vet/deployer/:address": ["Token deployer reputation", ["deployer", "dev wallet", "serial rugger", "creator history", "rug pull"]],
  "/token-list-check": ["Token list check", ["token list", "verified token", "token registry", "coingecko list", "uniswap list"]],
  "/address-check": ["Address sanctions screening", ["sanctions check", "ofac", "address screening", "scam address", "aml"]],

  // EVM chain reads
  "/gas-price": ["Gas price", ["gas price", "gas fee", "gwei", "base fee", "eth gas"]],
  "/gas-compare": ["Gas price by chain", ["gas compare", "gas price", "cheapest chain", "l2 fees", "gas fee"]],
  "/gas-history": ["Gas price history", ["gas history", "gas price", "base fee history", "fee history", "gwei"]],
  "/estimate-gas": ["Gas estimate", ["estimate gas", "gas limit", "gas cost", "transaction cost", "eth_estimateGas"]],
  "/tx-status": ["Transaction status", ["tx status", "transaction status", "confirmed", "pending", "tx check"]],
  "/tx-details": ["Transaction details", ["transaction", "tx details", "tx lookup", "tx hash", "block explorer"]],
  "/tx-receipt": ["Transaction receipt", ["tx receipt", "transaction receipt", "logs", "gas used", "status"]],
  "/tx-transfers": ["Token transfers in a tx", ["tx transfers", "token transfers", "erc20 transfers", "decode transfers", "transaction"]],
  "/decode-tx": ["Transaction decoder", ["decode transaction", "tx decoder", "calldata", "decode input", "abi decode"]],
  "/simulate-tx": ["Transaction simulator", ["simulate transaction", "tx simulation", "eth_call", "dry run", "revert reason"]],
  "/block": ["Latest block", ["latest block", "block info", "block number", "block explorer", "timestamp"]],
  "/block-number": ["Block number", ["block number", "latest block", "chain head", "block height", "eth_blockNumber"]],
  "/block-at-time": ["Block at timestamp", ["block at time", "block by timestamp", "date to block", "historical block", "timestamp"]],
  "/nonce": ["Wallet nonce", ["nonce", "next nonce", "transaction count", "wallet nonce", "pending nonce"]],
  "/wallet-balance": ["Wallet balance", ["wallet balance", "eth balance", "native balance", "address balance", "portfolio"]],
  "/erc20-balance": ["ERC-20 token balance", ["erc20 balance", "token balance", "usdc balance", "wallet balance", "balanceOf"]],
  "/erc20-transfers": ["ERC-20 transfer history", ["erc20 transfers", "token transfers", "transfer history", "wallet history", "usdc transfers"]],
  "/whale-transfers": ["Whale transfers (USDC, USDT)", ["whale transfers", "whale alert", "large transfers", "stablecoin flows", "usdc"]],
  "/erc721-tokens": ["NFTs owned by a wallet", ["nft holdings", "erc721", "nfts owned", "wallet nfts", "nft balance"]],
  "/erc1155-balance": ["ERC-1155 balance", ["erc1155", "erc1155 balance", "nft balance", "multi token", "balanceOf"]],
  "/nft-info": ["NFT metadata", ["nft metadata", "token uri", "nft info", "erc721", "nft image"]],
  "/nft-owner": ["NFT owner lookup", ["nft owner", "ownerOf", "erc721", "who owns nft", "nft holder"]],
  "/allowance": ["Token allowance check", ["allowance", "token approval", "erc20 allowance", "approvals", "revoke"]],
  "/token-info": ["Token info", ["token info", "erc20 info", "token name", "decimals", "token metadata"]],
  "/total-supply": ["Token total supply", ["total supply", "token supply", "circulating", "erc20 supply", "supply"]],
  "/contract-info": ["Smart contract info", ["contract info", "smart contract", "contract metadata", "bytecode", "deployer"]],
  "/contract-code": ["Contract bytecode", ["bytecode", "contract code", "getCode", "is contract", "smart contract"]],
  "/contract-abi": ["Contract ABI", ["contract abi", "abi", "verified contract", "etherscan abi", "interface"]],
  "/contract-verified": ["Contract verification check", ["verified contract", "source code", "sourcify", "contract verification", "audit"]],
  "/proxy-detect": ["Proxy contract detector", ["proxy contract", "implementation", "eip1967", "upgradeable", "proxy detect"]],
  "/storage-slot": ["Contract storage slot", ["storage slot", "getStorageAt", "contract storage", "evm storage", "slot"]],
  "/read-contract": ["Read smart contract", ["read contract", "eth_call", "contract call", "view function", "smart contract"]],
  "/read-events": ["Contract event logs", ["event logs", "getLogs", "contract events", "evm logs", "events"]],
  "/chain-id": ["Chain ID lookup", ["chain id", "chainlist", "network id", "evm chains", "rpc"]],
  "/network-info": ["EVM network info", ["network info", "chain info", "rpc", "evm chain", "block time"]],
  "/resolve-name": ["ENS and Basename resolver", ["ens", "resolve ens", "basename", "name to address", "ens lookup"]],
  "/ens-profile": ["ENS profile", ["ens profile", "ens records", "avatar", "ens twitter", "ens text"]],
  "/payment-check": ["USDC payment check", ["payment check", "verify payment", "usdc payment", "was i paid", "payment confirmation"]],

  // Bitcoin
  "/bitcoin-fees": ["Bitcoin fee estimate", ["bitcoin fees", "btc fees", "sat per vbyte", "mempool fees", "fee estimate"]],
  "/bitcoin-mempool": ["Bitcoin mempool", ["bitcoin mempool", "mempool", "pending transactions", "btc congestion", "mempool size"]],
  "/bitcoin-address": ["Bitcoin address balance", ["bitcoin address", "btc balance", "address balance", "utxo", "bitcoin wallet"]],
  "/bitcoin-tx": ["Bitcoin transaction", ["bitcoin transaction", "btc tx", "tx lookup", "confirmations", "bitcoin explorer"]],
  "/bitcoin-halving": ["Bitcoin halving countdown", ["bitcoin halving", "halving", "block reward", "btc halving date", "countdown"]],

  // Prediction markets, finance, macro
  "/polymarket-markets": ["Polymarket markets", ["polymarket", "prediction markets", "odds", "betting markets", "event odds"]],
  "/polymarket-events": ["Polymarket events", ["polymarket", "prediction markets", "event odds", "elections odds", "betting"]],
  "/kalshi-markets": ["Kalshi markets", ["kalshi", "prediction markets", "event contracts", "odds", "betting markets"]],
  "/sec-filings": ["SEC EDGAR filings", ["sec filings", "edgar", "10-k", "8-k", "company filings"]],
  "/company-financials": ["Company financials (SEC)", ["company financials", "revenue", "earnings", "eps", "fundamentals"]],
  "/treasury-yields": ["US Treasury yields", ["treasury yields", "yield curve", "bond yields", "10 year yield", "rates"]],
  "/central-bank-rates": ["Central bank interest rates", ["interest rates", "central bank", "fed funds", "policy rate", "ecb rate"]],
  "/fx-rate": ["Currency exchange rate", ["exchange rate", "fx rate", "currency", "forex", "usd eur"]],
  "/fx-all": ["All exchange rates", ["exchange rates", "currency rates", "forex", "fx", "all currencies"]],
  "/brl-rates": ["Brazil real rates", ["brl", "brazil real", "exchange rate", "usd brl", "forex"]],
  "/federal-register": ["Federal Register search", ["federal register", "regulations", "rules", "government notices", "policy"]],
  "/vat-check": ["EU VAT number check", ["vat check", "vat number", "vies", "eu vat", "tax id"]],
  "/iban-validate": ["IBAN validator", ["iban", "iban validation", "bank account", "bic", "validate iban"]],
  "/holidays": ["Public holidays", ["public holidays", "holidays", "bank holidays", "calendar", "business days"]],

  // News, research, social
  "/crypto-news": ["Crypto news", ["crypto news", "bitcoin news", "news feed", "headlines", "crypto headlines"]],
  "/hn-top": ["Hacker News top stories", ["hacker news", "hn", "tech news", "top stories", "ycombinator"]],
  "/arxiv-search": ["arXiv paper search", ["arxiv", "research papers", "paper search", "academic search", "preprints"]],
  "/doi": ["DOI lookup", ["doi", "citation", "paper metadata", "crossref", "reference"]],
  "/wiki-summary": ["Wikipedia summary", ["wikipedia", "wiki summary", "encyclopedia", "topic summary", "knowledge"]],
  "/bluesky-search": ["Bluesky post search", ["bluesky", "bluesky search", "social search", "posts", "atproto"]],
  "/bluesky-profile": ["Bluesky profile", ["bluesky profile", "bluesky", "followers", "social profile", "atproto"]],
  "/bluesky-posts": ["Bluesky user posts", ["bluesky posts", "bluesky", "user feed", "social posts", "atproto"]],
  "/rss-to-json": ["RSS to JSON", ["rss to json", "rss", "feed reader", "atom", "rss parser"]],

  // Web and documents
  "/web-search": ["Web search", ["web search", "search api", "serp", "google search", "search engine"]],
  "/news-search": ["News search", ["news search", "news api", "headlines", "current events", "search news"]],
  "/url-to-markdown": ["URL to markdown", ["url to markdown", "web scraper", "html to markdown", "page text", "scrape"]],
  "/url-metadata": ["URL metadata and link preview", ["url metadata", "link preview", "open graph", "page title", "meta tags"]],
  "/extract-links": ["Extract links from a page", ["extract links", "link extractor", "page links", "crawler", "scrape links"]],
  "/extract-tables": ["Extract tables from a page", ["extract tables", "html tables", "table scraper", "csv", "scrape tables"]],
  "/pdf-to-text": ["PDF to text", ["pdf to text", "pdf extract", "pdf reader", "pdf parser", "document text"]],
  "/sitemap": ["Sitemap reader", ["sitemap", "sitemap.xml", "site urls", "crawler", "seo"]],
  "/robots-check": ["robots.txt check", ["robots.txt", "crawl allowed", "robots check", "crawler", "seo"]],
  "/unshorten-url": ["URL unshortener", ["unshorten url", "expand url", "redirect check", "short link", "url resolver"]],
  "/http-check": ["HTTP status check", ["http check", "website status", "uptime check", "status code", "is site up"]],
  "/ssl-check": ["SSL certificate check", ["ssl check", "tls certificate", "cert expiry", "https", "certificate"]],
  "/security-headers": ["Security headers check", ["security headers", "csp", "hsts", "website security", "headers audit"]],
  "/dns-lookup": ["DNS lookup", ["dns lookup", "dns records", "mx records", "a record", "txt records"]],
  "/whois": ["WHOIS domain lookup", ["whois", "domain owner", "rdap", "domain registration", "domain age"]],
  "/domain-check": ["Domain availability check", ["domain check", "domain available", "domain lookup", "registered", "dns"]],
  "/agent-readiness": ["Website agent readiness", ["agent readiness", "llms.txt", "ai crawler", "website audit", "agents"]],
  "/qr-code": ["QR code generator", ["qr code", "qr generator", "qr", "barcode", "qr image"]],

  // Text and utilities
  "/calculate": ["Calculator", ["calculator", "math", "evaluate expression", "unit conversion", "arithmetic"]],
  "/uuid": ["UUID generator", ["uuid", "uuid v4", "uuid v7", "guid", "unique id"]],
  "/random": ["Random number generator", ["random number", "rng", "random", "dice", "random choice"]],
  "/hash": ["Hash generator", ["hash", "sha256", "keccak256", "md5", "checksum"]],
  "/text-stats": ["Text statistics", ["word count", "text stats", "readability", "character count", "reading time"]],
  "/language-detect": ["Language detection", ["language detect", "detect language", "language id", "langid", "text language"]],
  "/prompt-injection-check": ["Prompt injection detector", ["prompt injection", "jailbreak", "llm security", "ai safety", "input filter"]],
  "/email-validate": ["Email validator", ["email validation", "validate email", "email check", "mx check", "disposable email"]],
  "/phone-validate": ["Phone number validator", ["phone validation", "phone number", "validate phone", "e164", "phone format"]],
  "/utc-time": ["Current UTC time", ["utc time", "current time", "time", "timestamp", "clock"]],
  "/timezone-convert": ["Time zone converter", ["timezone", "time zone converter", "convert time", "world clock", "tz"]],
  "/ping": ["Ping (x402 test)", ["ping", "x402 test", "health check", "test payment", "hello world"]],

  // Places and weather
  "/weather-now": ["Current weather", ["weather", "current weather", "temperature", "weather api", "conditions"]],
  "/weather-forecast": ["Weather forecast", ["weather forecast", "weather", "forecast", "rain forecast", "weather api"]],
  "/weather/consensus": ["Weather forecast consensus", ["weather", "forecast", "weather models", "consensus forecast", "weather api"]],
  "/wx/storm": ["Storm risk", ["storm", "severe weather", "storm risk", "weather alert", "hurricane"]],
  "/wx/ag/:lat/:lon": ["Agriculture weather", ["agriculture weather", "frost", "growing degree days", "farm weather", "soil"]],
  "/geocode": ["Geocode address", ["geocode", "geocoding", "address to coordinates", "lat lon", "location"]],
  "/reverse-geocode": ["Reverse geocode", ["reverse geocode", "coordinates to address", "lat lon", "location", "geocoding"]],
  "/zip-lookup": ["ZIP code lookup", ["zip code", "postal code", "zip lookup", "city from zip", "postcode"]],
  "/sun-times": ["Sunrise and sunset times", ["sunrise", "sunset", "daylight", "golden hour", "sun times"]],
  "/earthquakes": ["Recent earthquakes", ["earthquakes", "usgs", "seismic", "quake", "disasters"]],
  "/airport-delays": ["Airport delays", ["airport delays", "flight delays", "faa", "airport status", "flights"]],

  // Developer
  "/npm-package": ["npm package info", ["npm", "npm package", "package version", "downloads", "javascript"]],
  "/pypi-package": ["PyPI package info", ["pypi", "python package", "package version", "pip", "python"]],
  "/package-vulns": ["Package vulnerability check", ["vulnerabilities", "osv", "cve", "dependency audit", "security"]],
  "/cve": ["CVE lookup", ["cve", "vulnerability", "cvss", "security advisory", "nvd"]],

  // x402
  "/x402/check": ["x402 seller trust check", ["x402", "seller check", "trust check", "paid api check", "x402 audit"]],
  "/x402/recommend": ["x402 service recommender", ["x402", "recommend api", "paid api", "service finder", "x402 directory"]],
};

const ASCII = /[^\x20-\x7E]/g;
const clip = (s: string) => s.replace(ASCII, "").trim().slice(0, 32).trim();

/** Name and tags for a route path (":param" form), clipped to the schema's limits. */
export function seoFor(path: string): { serviceName?: string; tags?: string[] } {
  const e = SEO[path];
  if (!e) return {};
  const tags = [...new Set(e[1].map(clip).filter(Boolean))].slice(0, 5);
  const name = clip(e[0]);
  return { ...(name ? { serviceName: name } : {}), ...(tags.length ? { tags } : {}) };
}

export const SEO_PATHS = Object.keys(SEO);

/**
 * Put the route's plain name in front of its description when the description does not already
 * open with it ("UUIDs: cryptographically random…" becomes "UUID generator. UUIDs: …"). The listings
 * that win Bazaar search open with the words a buyer types.
 */
export function withName(path: string, description: string): string {
  const name = SEO[path]?.[0];
  if (!name) return description;
  const lead = name.toLowerCase().replace(/\s*\(.*\)$/, "");
  if (description.toLowerCase().startsWith(lead)) return description;
  return `${name}. ${description}`;
}
