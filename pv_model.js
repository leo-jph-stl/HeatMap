// Physikalisches PV-Modell für eine beliebige theoretische Anlage (Ort, Neigung, Ausrichtung, kWp).
// Läuft in Node und im Browser (window.PvModel). Anlagenparameter werden immer als Argument übergeben,
// nichts Anlagenspezifisches ist hier hartcodiert.
//
// Kette: Zeit+Ort -> Sonnenstand -> GHI in Direkt-/Diffusanteil (Erbs) -> Einstrahlung auf der
// geneigten Fläche (Hay-Davies) -> Zelltemperatur (Faiman) -> DC-Leistung mit Temperaturkoeffizient
// -> Systemverluste -> Wechselrichter-Begrenzung.
(function (root) {
    'use strict';

    const RAD = Math.PI / 180;
    const SOLAR_CONSTANT = 1361; // W/m²

    // Sonnenstand (NOAA-Näherung, Genauigkeit ~0.1°, für stündliche Energiemodelle ausreichend).
    // Azimut: Grad von Nord im Uhrzeigersinn (Süd = 180). Zeit in ms UTC.
    function solarPosition(tMs, latDeg, lonDeg) {
        const d = new Date(tMs);
        const startOfYear = Date.UTC(d.getUTCFullYear(), 0, 1);
        const dayOfYear = (tMs - startOfYear) / 86400000 + 1;
        const hoursUtc = d.getUTCHours() + d.getUTCMinutes() / 60 + d.getUTCSeconds() / 3600;
        const g = (2 * Math.PI / 365) * (dayOfYear - 1 + (hoursUtc - 12) / 24); // Jahreswinkel
        const eqTimeMin = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g)
            - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
        const decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g)
            - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g)
            - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
        const trueSolarMin = hoursUtc * 60 + eqTimeMin + 4 * lonDeg;
        const hourAngle = (trueSolarMin / 4 - 180) * RAD;
        const lat = latDeg * RAD;
        const cosZ = Math.sin(lat) * Math.sin(decl) + Math.cos(lat) * Math.cos(decl) * Math.cos(hourAngle);
        const zenith = Math.acos(Math.max(-1, Math.min(1, cosZ)));
        const sinZ = Math.sin(zenith);
        let azimuth = 0;
        if (sinZ > 1e-6) {
            const cosAz = (Math.sin(decl) - Math.sin(lat) * cosZ) / (Math.cos(lat) * sinZ);
            azimuth = Math.acos(Math.max(-1, Math.min(1, cosAz))) / RAD;
            if (hourAngle > 0) azimuth = 360 - azimuth;
        }
        const earthSunFactor = 1 + 0.033 * Math.cos(2 * Math.PI * dayOfYear / 365);
        return {
            zenithRad: zenith,
            cosZenith: cosZ,
            elevationDeg: 90 - zenith / RAD,
            azimuthDeg: azimuth,
            extraterrestrialNormal: SOLAR_CONSTANT * earthSunFactor
        };
    }

    // Diffusanteil aus dem Klarheitsindex (Erbs et al. 1982).
    function erbsDiffuseFraction(kt) {
        if (kt <= 0) return 1;
        if (kt <= 0.22) return 1 - 0.09 * kt;
        if (kt <= 0.8) return 0.9511 - 0.1604 * kt + 4.388 * kt * kt - 16.638 * kt ** 3 + 12.336 * kt ** 4;
        return 0.165;
    }

    // Einstrahlung auf die geneigte Fläche (W/m²). dni/dhi optional (z.B. von Open-Meteo); fehlen sie,
    // werden sie aus GHI per Erbs geschätzt (GFS liefert nur GHI).
    // tiltDeg: 0 = waagerecht, 90 = senkrecht. azimuthDeg: Ausrichtung der Modulfläche, Süd = 180.
    function planeOfArray(sun, ghi, tiltDeg, azimuthDeg, opts) {
        const o = opts || {};
        const albedo = o.albedo === undefined ? 0.2 : o.albedo;
        const beta = tiltDeg * RAD;
        const cosBeta = Math.cos(beta);
        const groundDiffuse = ghi * albedo * (1 - cosBeta) / 2;
        // Sonne praktisch am Horizont: Direktstrahl-Zerlegung ist numerisch instabil -> alles diffus.
        if (sun.elevationDeg < 2 || ghi <= 0) {
            const dhiLow = Math.max(0, ghi);
            return { poa: dhiLow * (1 + cosBeta) / 2 + groundDiffuse, dni: 0, dhi: dhiLow, beam: 0 };
        }
        let dhi = o.dhi, dni = o.dni;
        const i0h = sun.extraterrestrialNormal * sun.cosZenith;
        if (typeof dhi !== 'number' || typeof dni !== 'number') {
            const kt = Math.min(1, Math.max(0, ghi / i0h));
            dhi = ghi * erbsDiffuseFraction(kt);
            dni = Math.max(0, (ghi - dhi) / sun.cosZenith);
            dni = Math.min(dni, sun.extraterrestrialNormal * 0.9); // physikalische Obergrenze
        }
        const az = sun.azimuthDeg * RAD, panelAz = azimuthDeg * RAD;
        const cosAoi = Math.max(0, Math.cos(sun.zenithRad) * cosBeta
            + Math.sin(sun.zenithRad) * Math.sin(beta) * Math.cos(az - panelAz));
        const beam = dni * cosAoi;
        // Hay-Davies: anisotroper Anteil (zirkumsolar) folgt der Sonne, Rest isotrop.
        const ai = Math.min(1, dni / sun.extraterrestrialNormal);
        const rb = cosAoi / Math.max(sun.cosZenith, 0.05);
        const skyDiffuse = dhi * (ai * rb + (1 - ai) * (1 + cosBeta) / 2);
        return { poa: beam + skyDiffuse + groundDiffuse, dni, dhi, beam };
    }

    // Zelltemperatur (Faiman 2008; IEC 61853). Wind in m/s auf Modulhöhe.
    function cellTemperature(tAirC, poaWm2, windMs, u0, u1) {
        const U0 = u0 === undefined ? 25.0 : u0;
        const U1 = u1 === undefined ? 6.84 : u1;
        return tAirC + poaWm2 / (U0 + U1 * Math.max(0, windMs));
    }

    // Standardparameter; Anlagenwerte (kwp, tilt, azimuth, tempCoeff, ...) überschreibt der Aufrufer.
    const DEFAULTS = {
        kwp: 1,
        tiltDeg: 35,
        azimuthDeg: 180,        // Süd
        tempCoeffPerK: -0.0035, // Leistung je K über 25 °C Zelltemperatur (Datenblatt der Module nehmen)
        systemLoss: 0.14,       // Kabel, Verschmutzung, Mismatch, Wechselrichter, ...
        inverterAcKw: null,     // null = keine Begrenzung
        windHeightFactor: 0.7,  // Wind auf Modulhöhe = 10-m-Wind * Faktor (Annahme, per Validierung prüfen)
        albedo: 0.2,
        faimanU0: 25.0,
        faimanU1: 6.84
    };

    // Leistung (kW) für einen Zeitpunkt. input: { tMs (Mitte des Intervalls, UTC), lat, lon, ghi (W/m²),
    // tAirC, wind10Ms, dni?, dhi? }
    function pvPower(params, input) {
        const p = Object.assign({}, DEFAULTS, params);
        const sun = solarPosition(input.tMs, input.lat, input.lon);
        const poa = planeOfArray(sun, input.ghi, p.tiltDeg, p.azimuthDeg,
            { albedo: p.albedo, dni: input.dni, dhi: input.dhi });
        const tCell = cellTemperature(
            typeof input.tAirC === 'number' ? input.tAirC : 15,
            poa.poa,
            (typeof input.wind10Ms === 'number' ? input.wind10Ms : 2) * p.windHeightFactor,
            p.faimanU0, p.faimanU1);
        const tempFactor = 1 + p.tempCoeffPerK * (tCell - 25);
        let kw = p.kwp * (poa.poa / 1000) * tempFactor * (1 - p.systemLoss);
        kw = Math.max(0, kw);
        if (typeof p.inverterAcKw === 'number') kw = Math.min(kw, p.inverterAcKw);
        return { kw, poa: poa.poa, tCellC: tCell, tempFactor, sunElevationDeg: sun.elevationDeg };
    }

    const api = { solarPosition, erbsDiffuseFraction, planeOfArray, cellTemperature, pvPower, DEFAULTS };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.PvModel = api;
})(typeof window !== 'undefined' ? window : globalThis);
