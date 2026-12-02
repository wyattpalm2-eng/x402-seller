/* VENDORED VERBATIM from crew-builds/S-012/server.js (only require paths rewritten).
 * Its listen() is behind `require.main === module`, so importing this never opens a port.
 * Its internal x402 gate is DEAD CODE here — the real gate is global in index.ts. */
// S-012: x402 weather intelligence for logistics+farm bots
// Provides /wx/consensus ($0.01) and /wx/ag ($0.03)
// Real data from MET Norway (CC BY 4.0), computed metrics on top

const express = require('express');
const { web } = require('./lib/web.cjs');

const app = express();
const PORT = 4024;

// Data: MET Norway hourly forecast (CC BY 4.0). Open-Meteo was dropped on 2026-12-02 because its
// free API is for non-commercial use only. MET Norway has no soil readings, so soil moisture and
// soil temperature are reported as null; ET0 is computed (FAO-56 Hargreaves) from the forecast
// day's high and low instead of being read from a model.
const wx = require('./lib/wx-sources.cjs');

const avg = (xs) => (xs.length ? xs.reduce(function (a, b) { return a + b; }, 0) / xs.length : null);

async function getConsensusWeather(lat, lon) {
    var series = await wx.metnoSeries(lat, lon);
    if (!series) return null;
    var h = series.slice(0, 24), d = wx.metnoDaily(series, 1)[0] || {};
    var precipSum = d.precipMm || 0;
    return {
        proxy: 'MET Norway forecast',
        location: { lat: lat, lon: lon },
        daily: { summary: 'Next 24 hours', condition: h[0] && h[0].symbol, precip_mm: precipSum, temp_max_c: d.maxC, temp_min_c: d.minC, anomaly_flag: precipSum > 50 ? 'precip > 50mm flagged' : null },
        hourly: {
            precip_mm: h.map(function (x) { return x.precip1h; }),
            temp_c: h.map(function (x) { return x.tempC == null ? null : Math.round(x.tempC); }),
            wind_kmh: h.map(function (x) { return x.windKmh == null ? null : Math.round(x.windKmh); }),
            humidity_pct: h.map(function (x) { return x.rh == null ? null : Math.round(x.rh); })
        },
        attribution: 'MET Norway (CC BY 4.0)'
    };
}

async function getAgMetrics(lat, lon) {
    var series = await wx.metnoSeries(lat, lon);
    if (!series) return null;
    var h = series.slice(0, 24);
    var temps = h.map(function (x) { return x.tempC; }).filter(function (x) { return x != null; });
    var humidity = h.map(function (x) { return x.rh; }).filter(function (x) { return x != null; });
    var wind = h.map(function (x) { return x.windKmh; }).filter(function (x) { return x != null; });
    if (!temps.length || !humidity.length) return null;
    var precipSum = h.reduce(function (s, x) { return s + (x.precip1h || 0); }, 0);
    var tempAvg = avg(temps), humAvg = avg(humidity), windAvg = wind.length ? avg(wind) : 0;
    var tmax = Math.max.apply(null, temps), tmin = Math.min.apply(null, temps);
    var et0 = wx.hargreavesEt0(tmax, tmin, lat, new Date(h[0].time));

    var satVP = 0.6108 * Math.exp(17.27 * tempAvg / (tempAvg + 237.3));
    var vpd = Math.round((satVP - satVP * (humAvg / 100)) * 100) / 100;
    var gdd = Math.max(0, (tmax + tmin) / 2 - 10);

    var riskScore = 0;
    if (precipSum > 50) riskScore += 25;
    if (precipSum < 1) riskScore += 20;
    if (windAvg > 30) riskScore += 20;
    if (vpd > 1.5) riskScore += 15;
    if (et0 != null && et0 > 6 && precipSum < 1) riskScore += 20; // high water demand with no rain
    riskScore = Math.min(100, riskScore);

    return {
        proxy: 'Ag metrics package',
        location: { lat: lat, lon: lon },
        metrics: {
            soil_moisture_0_1cm: null,
            soil_temp_0_7cm: null,
            evapotranspiration_24h: et0 == null ? null : Math.round(et0 * 100) / 100,
            vapor_pressure_deficit: vpd,
            growing_degree_days: Math.round(gdd * 10) / 10,
            temp_avg_c: Math.round(tempAvg * 10) / 10,
            temp_max_c: Math.round(tmax * 10) / 10,
            temp_min_c: Math.round(tmin * 10) / 10,
            humidity_avg_pct: Math.round(humAvg),
            wind_avg_kmh: Math.round(windAvg),
            precip_24h_mm: Math.round(precipSum * 100) / 100
        },
        risk: {
            ag_risk_score: riskScore,
            flags: [
                precipSum > 50 ? 'excess_precip' : null,
                precipSum < 1 ? 'drought' : null,
                windAvg > 30 ? 'high_wind' : null,
                vpd > 1.5 ? 'high_vpd' : null,
                et0 != null && et0 > 6 && precipSum < 1 ? 'high_water_demand' : null
            ].filter(Boolean)
        },
        notes: [
            'Next 24 hours from the MET Norway forecast.',
            'Evapotranspiration is FAO-56 Hargreaves reference ET0 computed from the forecast high and low.',
            'Soil moisture and soil temperature are not available from our licensed sources and are null.'
        ],
        attribution: 'MET Norway (CC BY 4.0)'
    };
}

function requirePayment(price) {
    return function(req, res, next) {
        var paymentHeader = req.headers['x-payment'];
        var paymentAmount = parseFloat(req.headers['x-payment-amount'] || '0');
        if (!paymentHeader || paymentAmount < price) {
            return res.status(402).json({ error: 'Payment required', price: price, endpoint: req.path });
        }
        next();
    };
}

// --- Routes ---
app.get('/wx/consensus/:lat/:lon', requirePayment(0.01), async function(req, res) {
    try {
        var lat = parseFloat(req.params.lat);
        var lon = parseFloat(req.params.lon);
        if (isNaN(lat) || isNaN(lon)) return res.status(400).json({ error: 'Invalid coordinates' });
        var data = await getConsensusWeather(lat, lon);
        res.json(data);
    } catch (e) {
        res.status(502).json({ error: 'Upstream failure', detail: e.message });
    }
});

app.get('/wx/ag/:lat/:lon', requirePayment(0.03), async function(req, res) {
    try {
        var lat = parseFloat(req.params.lat);
        var lon = parseFloat(req.params.lon);
        if (isNaN(lat) || isNaN(lon)) return res.status(400).json({ error: 'Invalid coordinates' });
        var data = await getAgMetrics(lat, lon);
        res.json(data);
    } catch (e) {
        res.status(502).json({ error: 'Upstream failure', detail: e.message });
    }
});

app.get('/health', function(req, res) {
    res.json({ status: 'ok', service: 'S-012' });
});

// Export for testing
module.exports = { app, getConsensusWeather, getAgMetrics, requirePayment };

if (require.main === module) {
    app.listen(PORT, function() { console.log('S-012 weather service on port ' + PORT); });
}
