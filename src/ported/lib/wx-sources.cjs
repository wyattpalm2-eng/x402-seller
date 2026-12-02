/**
 * Weather sources we are allowed to resell (checked 2026-12-02).
 *
 *   MET Norway locationforecast  global forecast, CC BY 4.0 (attribution; identify the client)
 *   US National Weather Service  US forecasts and alerts, public domain
 *   NOAA aviationweather.gov     METAR airport observations worldwide, public domain
 *   Bright Sky (DWD open data)   observations near DWD stations (mostly Europe), CC BY 4.0
 *
 * Open-Meteo's free API ("only ... for non-commercial purposes") and 7Timer ("as long as you are
 * not using them for commercial purpose") were dropped for this reason.
 */
const UA = "x402-seller/1.0 (+https://x402-seller-m8nx.onrender.com)";

async function getJson(url, timeoutMs = 10000, accept = "application/json") {
  try {
    const r = await fetch(url, { headers: { "user-agent": UA, accept }, signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return { ok: false, status: r.status };
    return { ok: true, data: await r.json() };
  } catch (e) {
    return { ok: false, status: 0, error: String(e && e.message || e) };
  }
}

const round = (x, d = 1) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);
const cache = new Map();
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.v;
  const v = await fn();
  if (v != null) { cache.set(key, { at: Date.now(), v }); if (cache.size > 2000) cache.delete(cache.keys().next().value); }
  return v;
}

/** MET Norway hourly series (up to ~9 days; hourly for the first ~2-3 days). */
async function metnoSeries(lat, lon) {
  const la = Number(lat).toFixed(3), lo = Number(lon).toFixed(3);
  return cached(`metno:${la}:${lo}`, 15 * 60e3, async () => {
    const r = await getJson(`https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=${la}&lon=${lo}`, 12000);
    const ts = r.ok && r.data && r.data.properties && r.data.properties.timeseries;
    if (!ts || !ts.length) return null;
    return ts.map((t) => {
      const d = t.data.instant.details || {};
      const n1 = (t.data.next_1_hours && t.data.next_1_hours.details) || null;
      const n6 = (t.data.next_6_hours && t.data.next_6_hours.details) || null;
      return {
        time: t.time,
        tempC: d.air_temperature ?? null,
        rh: d.relative_humidity ?? null,
        windKmh: d.wind_speed != null ? d.wind_speed * 3.6 : null,
        gustKmh: d.wind_speed_of_gust != null ? d.wind_speed_of_gust * 3.6 : null,
        dewC: d.dew_point_temperature ?? null,
        cloudPct: d.cloud_area_fraction ?? null,
        precip1h: n1 ? n1.precipitation_amount ?? null : null,
        precip6h: n6 ? n6.precipitation_amount ?? null : null,
        symbol: (t.data.next_1_hours && t.data.next_1_hours.summary && t.data.next_1_hours.summary.symbol_code) || (t.data.next_6_hours && t.data.next_6_hours.summary && t.data.next_6_hours.summary.symbol_code) || null,
      };
    });
  });
}

/** Daily max/min/precip from the MET Norway series, by UTC date. */
function metnoDaily(series, days = 3) {
  const byDay = new Map();
  for (const h of series) { const k = h.time.slice(0, 10); if (!byDay.has(k)) byDay.set(k, []); byDay.get(k).push(h); }
  return [...byDay.entries()].slice(0, days).map(([date, rows]) => {
    const temps = rows.map((r) => r.tempC).filter((x) => x != null);
    // Hourly steps carry next_1_hours; later 6-hourly steps carry next_6_hours.
    let precip = 0;
    for (const r of rows) precip += r.precip1h != null ? r.precip1h : (r.precip6h != null && Number(r.time.slice(11, 13)) % 6 === 0 ? r.precip6h : 0);
    return { date, maxC: temps.length ? Math.max(...temps) : null, minC: temps.length ? Math.min(...temps) : null, precipMm: round(precip, 1) };
  });
}

async function metnoNow(lat, lon) {
  const s = await metnoSeries(lat, lon);
  if (!s) return { source: "met-norway", error: "no forecast" };
  const now = s[0], daily = metnoDaily(s, 3);
  return { source: "met-norway", kind: "forecast", tempC: now.tempC, precipMm: now.precip1h, windKmh: round(now.windKmh), condition: now.symbol,
    daily: { maxTemps: daily.map((d) => d.maxC), minTemps: daily.map((d) => d.minC), precipSum: daily.map((d) => d.precipMm) } };
}

async function nwsNow(lat, lon) {
  const pr = await getJson(`https://api.weather.gov/points/${Number(lat).toFixed(4)},${Number(lon).toFixed(4)}`, 10000, "application/geo+json");
  const fUrl = pr.ok && pr.data.properties && pr.data.properties.forecast;
  if (!fUrl) return { source: "us-nws", error: pr.status === 404 ? "outside the US" : `HTTP ${pr.status}` };
  const fr = await getJson(fUrl, 10000, "application/geo+json");
  const periods = (fr.ok && fr.data.properties && fr.data.properties.periods) || [];
  const p = periods.find((x) => x.isDaytime) || periods[0];
  if (!p) return { source: "us-nws", error: "no forecast periods" };
  const tempC = p.temperature == null ? null : p.temperatureUnit === "C" ? p.temperature : round(((p.temperature - 32) * 5) / 9);
  return { source: "us-nws", kind: "forecast", tempC, condition: p.shortForecast || null };
}

function km(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180, a = Math.sin(((lat2 - lat1) * r) / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
}

/** METAR reports from airports within ~110 km, nearest first. `hours` of history (max 360). */
async function metars(lat, lon, hours = 2) {
  const la = Number(lat), lo = Number(lon), d = 1;
  // Rounded: 2.3488 - 1 is 1.3488000000000002 in floating point, and the API rejects that bbox.
  const f = (x) => x.toFixed(3);
  const r = await getJson(`https://aviationweather.gov/api/data/metar?bbox=${f(la - d)},${f(lo - d)},${f(la + d)},${f(lo + d)}&format=json&hours=${hours}`, 12000);
  if (!r.ok || !Array.isArray(r.data)) return [];
  return r.data.filter((m) => m && m.temp != null).map((m) => ({ ...m, distKm: km(la, lo, m.lat, m.lon) })).sort((a, b) => a.distKm - b.distKm);
}

async function metarNow(lat, lon) {
  const ms = await metars(lat, lon, 2);
  const m = ms[0];
  if (!m || m.distKm > 75) return { source: "metar-observation", error: "no airport report within 75 km" };
  return { source: "metar-observation", kind: "observation", tempC: m.temp, station: m.icaoId, stationName: m.name || null, distanceKm: round(m.distKm, 1),
    windKmh: m.wspd != null ? round(m.wspd * 1.852) : null, gustKmh: m.wgst != null ? round(m.wgst * 1.852) : null, observedAt: m.reportTime || null };
}

async function brightskyNow(lat, lon) {
  const r = await getJson(`https://api.brightsky.dev/current_weather?lat=${lat}&lon=${lon}&max_dist=50000`, 10000);
  const w = r.ok && r.data && r.data.weather;
  if (!w || w.temperature == null) return { source: "dwd-brightsky", error: "no DWD station within 50 km" };
  return { source: "dwd-brightsky", kind: "observation", tempC: w.temperature, precipMm: w.precipitation_60 ?? null, windKmh: w.wind_speed_60 ?? w.wind_speed_10 ?? null, condition: w.condition || null, observedAt: w.timestamp || null };
}

/** Observed daily max (UTC date) from airport METARs near a point; null if no station has that day. */
async function observedMaxC(lat, lon, date) {
  const ms = await metars(lat, lon, 72);
  const near = ms.filter((m) => m.distKm <= 60);
  if (!near.length) return null;
  const station = near[0].icaoId;
  const temps = near.filter((m) => m.icaoId === station && String(m.reportTime || "").slice(0, 10) === date).map((m) => m.temp);
  return temps.length >= 12 ? Math.max(...temps) : null; // need most of the day's hourly reports
}

/** FAO-56 Hargreaves reference evapotranspiration (mm/day) from Tmax/Tmin and latitude. */
function hargreavesEt0(tmax, tmin, lat, date = new Date()) {
  if (tmax == null || tmin == null) return null;
  const J = Math.floor((Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) - Date.UTC(date.getUTCFullYear(), 0, 0)) / 864e5);
  const phi = (lat * Math.PI) / 180, dr = 1 + 0.033 * Math.cos((2 * Math.PI * J) / 365), dec = 0.409 * Math.sin((2 * Math.PI * J) / 365 - 1.39);
  const ws = Math.acos(Math.max(-1, Math.min(1, -Math.tan(phi) * Math.tan(dec))));
  const Ra = ((24 * 60) / Math.PI) * 0.082 * dr * (ws * Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.sin(ws)); // MJ/m2/day
  const tmean = (tmax + tmin) / 2;
  return Math.max(0, 0.0023 * 0.408 * Ra * (tmean + 17.8) * Math.sqrt(Math.max(0, tmax - tmin)));
}

module.exports = { UA, metnoSeries, metnoDaily, metnoNow, nwsNow, metars, metarNow, brightskyNow, observedMaxC, hargreavesEt0, round };
