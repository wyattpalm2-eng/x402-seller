/**
 * UPSTREAM HEALTH -- know when we are about to sell degraded data.
 *
 * /health answered `{ ok: true }` and nothing else. It could not have told us anything useful,
 * because it never looked at the free APIs every paid endpoint is built on. During an audit the
 * weather endpoints were live-returning `{"reason":"Daily API request limit exceeded"}` from
 * Open-Meteo and reporting sourceCount 2 instead of 3 -- a paying customer would have received a
 * thinner consensus than advertised, at full price, while our own health check said everything was
 * fine.
 *
 * That is the No-Fakes doctrine applied to the product rather than to the crew: do not sell work
 * you know is degraded, and make sure you can know. A silent quality drop is the same failure as a
 * hardcoded number -- the buyer pays for something that is not what it claims to be.
 *
 * Constraints this is built under:
 *  - /health is hit constantly by uptime monitors, so probes are CACHED and never run per request.
 *  - A probe must never delay or break /health; everything is best-effort with short timeouts.
 *  - "Could not check" is reported as unknown, never as healthy. Unknown is not OK.
 */

type Probe = { name: string; url: string; feeds: string };

// One cheap, representative call per upstream. Chosen to be the same endpoint family the paid
// handlers use, so a quota block shows up here before a customer finds it.
const PROBES: Probe[] = [
  { name: "metar", url: "https://aviationweather.gov/api/data/metar?ids=KJFK&format=json", feeds: "/weather/consensus, /wx/storm, truth grading" },
  { name: "dexscreener", url: "https://api.dexscreener.com/latest/dex/tokens/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", feeds: "/vet, /screen, /token/risk, /onchain/token" },
  { name: "coingecko", url: "https://api.coingecko.com/api/v3/ping", feeds: "/price, /markets" },
  { name: "gdelt", url: "https://api.gdeltproject.org/api/v2/doc/doc?query=bitcoin&mode=artlist&maxrecords=1&format=json", feeds: "/crypto-news" },
  { name: "openalex", url: "https://api.openalex.org/works?search=bitcoin&per_page=1", feeds: "/arxiv-search fallback" },
  { name: "wikidata", url: "https://www.wikidata.org/w/api.php?action=wbsearchentities&search=Austin&language=en&type=item&limit=1&format=json", feeds: "/geocode, /reverse-geocode, city lookup" },
  { name: "photon", url: "https://photon.komoot.io/api/?q=Austin&limit=1", feeds: "/geocode, /reverse-geocode, city lookup" },
  { name: "met-norway", url: "https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=30.27&lon=-97.74", feeds: "/weather-now, /weather-forecast, /weather/consensus, /wx/ag" },
  { name: "mempool.space", url: "https://mempool.space/api/blocks/tip/height", feeds: "/bitcoin-* (falls back to blockstream.info)" },
];

export type UpstreamStatus = {
  name: string;
  status: "ok" | "degraded" | "unknown";
  detail?: string;
  feeds: string;
};

let cache: { at: number; results: UpstreamStatus[] } | null = null;
const TTL_MS = 5 * 60_000;
let inFlight: Promise<UpstreamStatus[]> | null = null;

async function probeOne(p: Probe): Promise<UpstreamStatus> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await fetch(p.url, { signal: ctl.signal, headers: { "user-agent": "x402-seller/1.0 (+https://x402-seller-m8nx.onrender.com)" } });
    const body = await r.text();
    if (!r.ok) {
      return { name: p.name, status: "degraded", detail: `HTTP ${r.status}`, feeds: p.feeds };
    }
    // A 200 is not enough. Open-Meteo returns its quota refusal INSIDE a 200 body, which is exactly
    // how this went unnoticed -- every status-code-only check called it healthy.
    if (/limit exceeded|rate ?limit|quota|too many requests/i.test(body)) {
      return { name: p.name, status: "degraded", detail: "rate limited (returned inside a 200 body)", feeds: p.feeds };
    }
    return { name: p.name, status: "ok", feeds: p.feeds };
  } catch (e: any) {
    // Distinguish "we could not check" from "it is broken". Reporting a local timeout as an
    // upstream outage would send the crew chasing someone else's system again.
    return { name: p.name, status: "unknown", detail: e?.name === "AbortError" ? "our probe timed out" : String(e?.message || e), feeds: p.feeds };
  } finally { clearTimeout(t); }
}

/** Cached snapshot. Never throws, never blocks longer than one probe round. */
export async function getUpstreamHealth(): Promise<UpstreamStatus[]> {
  const now = Date.now();
  if (cache && now - cache.at < TTL_MS) return cache.results;
  if (inFlight) return inFlight;                       // collapse a stampede into one round
  inFlight = (async () => {
    const results = await Promise.all(PROBES.map(probeOne));
    cache = { at: Date.now(), results };
    inFlight = null;
    return results;
  })();
  return inFlight;
}

/** True when at least one upstream a paid endpoint depends on is known to be degraded. */
export function summarize(results: UpstreamStatus[]) {
  const degraded = results.filter((r) => r.status === "degraded");
  const unknown = results.filter((r) => r.status === "unknown");
  return {
    ok: degraded.length === 0,
    degraded: degraded.map((d) => ({ source: d.name, detail: d.detail, affects: d.feeds })),
    unchecked: unknown.map((u) => u.name),
    note: degraded.length
      ? "At least one free data source we resell is degraded right now. Endpoints listed under `affects` may return thinner results than advertised -- that is a reason to hold a sale, not to hide it."
      : unknown.length
        ? "All reachable sources look healthy; some could not be checked this round. Unchecked is not the same as healthy."
        : "All upstream data sources responding normally.",
  };
}
