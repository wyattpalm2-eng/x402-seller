/**
 * newsfeed.ts: crypto headlines from the GDELT Project's raw 15-minute GKG files.
 *
 * Why a second path: GDELT's DOC search API (used first by /crypto-news) takes 15-30 s from Render's
 * shared IP and sometimes does not answer at all. GDELT also publishes every 15 minutes a GKG file on
 * a separate host (data.gdeltproject.org): every article it saw, with URL, outlet and page title.
 * Same licence: "unlimited and unrestricted use for any academic, commercial, or governmental use",
 * redistribution allowed with a citation (gdeltproject.org/about.html).
 *
 * A background job reads the newest file every 15 minutes (and backfills the last 2 hours at boot),
 * keeps articles whose page title is about crypto, and holds a rolling 48 hours in memory.
 * Each file is ~3.4 MB zipped (~830 articles); the zip is opened with node:zlib, no dependency.
 */
import zlib from "node:zlib";

export const CRYPTO_TITLE = /\b(crypto\w*|bitcoin|btc|ethereum|ether|eth|blockchain|stablecoins?|tokens?|tokeni[sz]\w*|defi|nfts?|web3|binance|coinbase|solana|xrp|ripple|tether|usdt|usdc|altcoins?|memecoins?|dogecoin|cardano|avalanche|chainlink|uniswap|satoshi|cbdc|digital assets?|digital currenc\w*)\b/i;

export type NewsItem = { title: string; outlet: string | null; country: string | null; link: string; published: string | null };
const items = new Map<string, NewsItem>(); // by URL
const seenFiles = new Set<string>();
const KEEP_MS = 48 * 3600_000;
let lastRun = 0;

/** The single file inside a GDELT zip (they hold exactly one deflated CSV). */
function unzipOne(buf: Buffer): Buffer {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error("not a zip");
  const cdOff = buf.readUInt32LE(eocd + 16);
  if (buf.readUInt32LE(cdOff) !== 0x02014b50) throw new Error("bad central directory");
  const method = buf.readUInt16LE(cdOff + 10), csize = buf.readUInt32LE(cdOff + 20), lho = buf.readUInt32LE(cdOff + 42);
  const nameLen = buf.readUInt16LE(lho + 26), extraLen = buf.readUInt16LE(lho + 28);
  const data = buf.subarray(lho + 30 + nameLen + extraLen, lho + 30 + nameLen + extraLen + csize);
  return method === 0 ? data : zlib.inflateRawSync(data);
}

const decode = (s: string) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();

async function ingest(url: string): Promise<number> {
  if (seenFiles.has(url)) return 0;
  const r = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`gkg ${r.status}`);
  const csv = unzipOne(Buffer.from(await r.arrayBuffer())).toString("utf8");
  let added = 0;
  for (const line of csv.split("\n")) {
    const m = line.match(/<PAGE_TITLE>([^<]{8,300})<\/PAGE_TITLE>/);
    if (!m) continue;
    const title = decode(m[1]);
    if (!CRYPTO_TITLE.test(title)) continue;
    const f = line.split("\t");
    const link = f[4], when = f[1];
    if (!/^https?:\/\//.test(link ?? "") || items.has(link)) continue;
    const t = /^\d{14}$/.test(when) ? `${when.slice(0, 4)}-${when.slice(4, 6)}-${when.slice(6, 8)}T${when.slice(8, 10)}:${when.slice(10, 12)}:${when.slice(12, 14)}.000Z` : null;
    items.set(link, { title, outlet: f[3] || null, country: null, link, published: t });
    added++;
  }
  seenFiles.add(url);
  if (seenFiles.size > 400) seenFiles.delete(seenFiles.values().next().value as string);
  return added;
}

function prune() {
  const cutoff = Date.now() - KEEP_MS;
  for (const [k, v] of items) if (v.published && Date.parse(v.published) < cutoff) items.delete(k);
}

const fileUrl = (d: Date) => `https://data.gdeltproject.org/gdeltv2/${d.toISOString().replace(/[-:T]/g, "").slice(0, 12)}00.gkg.csv.zip`;

/** Read the newest file (and, on the first run, the 2 hours before it). */
let running: Promise<void> | null = null;
export function refreshNews(force = false): Promise<void> {
  if (running) return running;
  if (!force && Date.now() - lastRun < 60_000) return Promise.resolve();
  lastRun = Date.now();
  running = refreshOnce().finally(() => { running = null; });
  return running;
}
async function refreshOnce(): Promise<void> {
  const txt = await (await fetch("https://data.gdeltproject.org/gdeltv2/lastupdate.txt", { signal: AbortSignal.timeout(20_000) })).text();
  const latest = txt.split("\n").map((l) => l.trim().split(" ")[2]).find((u) => u?.endsWith(".gkg.csv.zip"));
  if (!latest) throw new Error("no gkg file listed");
  const urls = [latest.replace(/^http:/, "https:")];
  if (!seenFiles.size) {
    const m = latest.match(/(\d{14})\.gkg/);
    if (m) {
      const t = Date.UTC(+m[1].slice(0, 4), +m[1].slice(4, 6) - 1, +m[1].slice(6, 8), +m[1].slice(8, 10), +m[1].slice(10, 12));
      for (let i = 1; i <= 8; i++) urls.push(fileUrl(new Date(t - i * 15 * 60_000)));
    }
  }
  // Newest file first (answers a cold call fastest), then the backfill three at a time.
  await ingest(urls[0]).catch(() => 0);
  for (let i = 1; i < urls.length; i += 3) await Promise.all(urls.slice(i, i + 3).map((u) => ingest(u).catch(() => 0)));
  prune();
}

/** Crypto headlines held from the GKG stream, newest first. */
export function newsItems(): NewsItem[] {
  const seenTitles = new Set<string>(); // syndicated stories run under many outlets: keep the first
  return [...items.values()].sort((a, b) => String(b.published).localeCompare(String(a.published)))
    .filter((x) => { const k = x.title.toLowerCase(); if (seenTitles.has(k)) return false; seenTitles.add(k); return true; });
}

if (process.env.NODE_ENV !== "test") {
  setTimeout(() => void refreshNews().catch(() => {}), 5_000).unref?.();
  setInterval(() => void refreshNews().catch(() => {}), 15 * 60_000).unref?.();
}
