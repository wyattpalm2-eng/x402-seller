/**
 * SEAM-TEST BUNDLE — ported from crew build S-006 (/weather/consensus), PROVEN.
 * Pure, keyless handler for the real x402-seller. The real x402 gate is GLOBAL on the
 * seller repo, so there is NO gate here — just the valuable computation.
 *
 * CONTRACT (per Mac side):
 *   module.exports = async (params) => result
 *     return object  -> buyer is CHARGED (200)   [we delivered real value]
 *     return null    -> uncharged 404            [no result for this input; don't bill]
 *     throw          -> uncharged 502            [our/upstream failure; don't bill]
 *
 * KEYLESS by design: MET Norway, NOAA/NWS, NOAA METAR and DWD are free, need no key, and allow resale. Reselling a KEYED
 * provider would breach its ToS — keyless-computed consensus is the moat.
 */
// Sources (all resale-safe, see lib/wx-sources.cjs): MET Norway forecast (global), US NWS forecast
// (US only), the nearest airport METAR observation (global, within 75 km) and DWD via Bright Sky
// (stations within 50 km, mostly Europe). Open-Meteo and 7Timer were dropped on 2026-12-02: their
// free terms forbid commercial use.
const wx = require("./lib/wx-sources.cjs");
function consensus(results) {
  const valid = results.filter((r) => r.tempC != null);
  if (!valid.length) return null;
  const temps = valid.map((r) => r.tempC);
  const mean = temps.reduce((a, b) => a + b, 0) / temps.length;
  const stdev = Math.sqrt(temps.reduce((s, t) => s + (t - mean) ** 2, 0) / temps.length);
  return {
    blendedTempC: Math.round(mean * 10) / 10,
    agreementScore: Math.max(0, Math.round(100 * (1 - Math.min(stdev / 5, 1)))),
    sourceCount: valid.length,
    stdevC: Math.round(stdev * 100) / 100,
    sourceTemps: valid.map((r) => ({ source: r.source, tempC: r.tempC })),
  };
}

module.exports = async function handler(params) {
  const lat = parseFloat(params.lat), lon = parseFloat(params.lon);
  if (isNaN(lat) || isNaN(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) return null; // bad input -> uncharged 404
  const all = await Promise.all([wx.metnoNow(lat, lon), wx.nwsNow(lat, lon), wx.metarNow(lat, lon), wx.brightskyNow(lat, lon)]);
  const c = consensus(all);
  if (!c) throw new Error("all upstream weather sources failed"); // our failure -> uncharged 502
  return {
    query: { lat, lon, endpoint: "/weather/consensus" },
    sources: all.map((s) => (s.error ? { source: s.source, error: s.error } : s)),
    consensus: c,
    attribution: "MET Norway (CC BY 4.0); US National Weather Service and NOAA aviationweather.gov (public domain); Deutscher Wetterdienst via Bright Sky (CC BY 4.0)",
  };
};
