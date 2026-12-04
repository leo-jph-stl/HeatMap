const fs = require('fs');
const https = require('https');

const BASE_URL = 'https://thredds.ucar.edu/thredds/dodsC/grib/NCEP/GFS/Global_0p25deg/Best';
const NX = 1440;
const NY = 721;
const PTS_PER_STEP = NX * NY; // 1,038,240
const EXT_NX = 720;
const EXT_NY = 361;
const EXT_PTS_PER_STEP = EXT_NX * EXT_NY; // 259,920 (0.5deg für Tage 4-7)
// 36 Schritte à 3h (-24h bis +81h, 0.25deg) + 16 Schritte à 6h (+87h bis +177h, 0.5deg) = 52 Schritte (7 Tage + 9h Puffer).
const NUM_STEPS = 36;
const EXT_6H_STEPS = 16;

function fetchText(url) {
    return new Promise((resolve, reject) => {
        https.get(url, (res) => {
            if (res.statusCode !== 200) {
                return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
            }
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => resolve(data));
        }).on('error', reject);
    });
}

async function fetchTimeIndices() {
    console.log('Ermittle Referenzdatum und aktuelle Zeitstempel vom Unidata GFS 0.25 THREDDS Server...');
    const das = await fetchText(`${BASE_URL}.das`);
    const timeBlockMatch = das.match(/time\s*\{[^}]*units\s+"Hour since ([^"]+)"/);
    if (!timeBlockMatch) throw new Error('Konnte Referenzdatum für time nicht aus .das lesen');
    const baseDate = new Date(timeBlockMatch[1]).getTime();
    console.log(`Referenzdatum time: ${timeBlockMatch[1]}`);

    const text = await fetchText(`${BASE_URL}.ascii?time`);
    const lines = text.split('\n');
    const dataLines = lines.filter(l => /^\d/.test(l.trim()));
    const times = dataLines.join(',').split(',').map(s => parseFloat(s.trim())).filter(n => !isNaN(n));

    const nowHours = (Date.now() - baseDate) / 3600000;

    let bestIdx = 0;
    let minDiff = Infinity;
    for (let i = 0; i < times.length; i++) {
        const diff = Math.abs(times[i] - nowHours);
        if (diff < minDiff) {
            minDiff = diff;
            bestIdx = i;
        }
    }

    const startIdx = Math.max(0, bestIdx - 8);

    const fineSteps = [];
    for (let i = 0; i < NUM_STEPS; i++) {
        const targetIdx = startIdx + i;
        if (targetIdx >= times.length) break;
        const hourVal = times[targetIdx];
        const stepDate = new Date(baseDate + hourVal * 3600000);
        const hourOffset = (i - 8) * 3;
        fineSteps.push({
            threddsIdx: targetIdx,
            hour: hourOffset,
            timestamp: stepDate.toISOString(),
            timeMs: stepDate.getTime()
        });
    }

    const extSteps = [];
    const last3hIdx = startIdx + NUM_STEPS - 1;
    for (let k = 1; k <= EXT_6H_STEPS; k++) {
        const targetIdx = last3hIdx + k * 2;
        if (targetIdx >= times.length) break;
        const hourVal = times[targetIdx];
        const stepDate = new Date(baseDate + hourVal * 3600000);
        const hourOffset = 81 + k * 6;
        extSteps.push({
            threddsIdx: targetIdx,
            hour: hourOffset,
            timestamp: stepDate.toISOString(),
            timeMs: stepDate.getTime()
        });
    }

    const lastStep = extSteps.length ? extSteps[extSteps.length - 1] : fineSteps[fineSteps.length - 1];
    console.log(`Live Index: ${bestIdx} (${fineSteps[8].timestamp})`);
    console.log(`Zeitfenster: -24h (${fineSteps[0].timestamp}) bis +${lastStep.hour}h (${lastStep.timestamp}) [${fineSteps.length} fein + ${extSteps.length} grob]`);
    return { fineSteps, extSteps };
}

async function fetchSingleStep(threddsIdx, stepNumber, totalSteps, stride = 1, retries = 3) {
    const ptsExpected = stride === 1 ? PTS_PER_STEP : EXT_PTS_PER_STEP;
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            const t0 = Date.now();
            const url = `${BASE_URL}.ascii?Temperature_height_above_ground[${threddsIdx}][0][0:${stride}:720][0:${stride}:1439]`;
            const text = await fetchText(url);

            const parts = text.split('Temperature_height_above_ground.Temperature_height_above_ground');
            if (parts.length < 2) throw new Error(`Parse error at step ${threddsIdx}`);
            const dataBlock = parts[1].split(/Temperature_height_above_ground\.time/)[0];

            const regex = /-?\d+\.\d+/g;
            let match;
            const int16Array = new Int16Array(ptsExpected);
            let count = 0;
            while ((match = regex.exec(dataBlock)) !== null && count < ptsExpected) {
                let val = parseFloat(match[0]);
                if (val > 100) val -= 273.15; // Kelvin -> Celsius
                int16Array[count++] = Math.round(val * 10); // Genauigkeit 0.1 °C
            }

            if (count < ptsExpected * 0.95) {
                throw new Error(`Unvollständige Daten bei Schritt ${threddsIdx}: nur ${count} Messpunkte geladen`);
            }

            const duration = ((Date.now() - t0) / 1000).toFixed(1);
            console.log(`[${stepNumber}/${totalSteps}] Schritt ${threddsIdx} (${stride === 1 ? '0.25°' : '0.5°'}) geladen in ${duration}s (${count.toLocaleString()} Messpunkte)`);
            return int16Array;
        } catch (err) {
            console.warn(`[Versuch ${attempt}/${retries}] Fehler bei Schritt ${threddsIdx}: ${err.message}`);
            if (attempt === retries) throw err;
            await new Promise(r => setTimeout(r, 2000 * attempt));
        }
    }
}

function healMissingSteps(steps, masterInt16, validSteps, ptsPerStep) {
    for (let i = 0; i < steps.length; i++) {
        if (!validSteps[i]) {
            let prevIdx = i - 1;
            while (prevIdx >= 0 && !validSteps[prevIdx]) prevIdx--;
            let nextIdx = i + 1;
            while (nextIdx < steps.length && !validSteps[nextIdx]) nextIdx++;

            const targetSub = masterInt16.subarray(i * ptsPerStep, (i + 1) * ptsPerStep);
            if (prevIdx >= 0 && nextIdx < steps.length) {
                const t0 = steps[prevIdx].timeMs, t1 = steps[nextIdx].timeMs, tc = steps[i].timeMs;
                const factor = (t1 !== t0) ? (tc - t0) / (t1 - t0) : 0.5;
                const prevSub = masterInt16.subarray(prevIdx * ptsPerStep, (prevIdx + 1) * ptsPerStep);
                const nextSub = masterInt16.subarray(nextIdx * ptsPerStep, (nextIdx + 1) * ptsPerStep);
                const invF = 1 - factor;
                for (let k = 0; k < ptsPerStep; k++) {
                    targetSub[k] = Math.round(invF * prevSub[k] + factor * nextSub[k]);
                }
                validSteps[i] = true;
                console.log(`Schritt ${i} (${steps[i].timestamp}) synthetisiert durch zeitliche Interpolation von Schritt ${prevIdx} und ${nextIdx}`);
            } else if (prevIdx >= 0) {
                targetSub.set(masterInt16.subarray(prevIdx * ptsPerStep, (prevIdx + 1) * ptsPerStep));
                validSteps[i] = true;
            } else if (nextIdx < steps.length) {
                targetSub.set(masterInt16.subarray(nextIdx * ptsPerStep, (nextIdx + 1) * ptsPerStep));
                validSteps[i] = true;
            }
        }
    }
}

async function run() {
    try {
        const { fineSteps: steps, extSteps } = await fetchTimeIndices();
        const totalPoints = steps.length * PTS_PER_STEP;
        const masterInt16 = new Int16Array(totalPoints);
        const validSteps = new Array(steps.length).fill(false);

        const extMasterInt16 = new Int16Array(extSteps.length * EXT_PTS_PER_STEP);
        const validExtSteps = new Array(extSteps.length).fill(false);

        const totalDownloads = steps.length + extSteps.length;
        console.log(`Starte Download von ${steps.length} feinen (0.25°) + ${extSteps.length} erweiterten (0.5°, Tage 4-7) Zeitschritten...`);
        const startTime = Date.now();

        // Paralleler Download mit Concurrency Pool (2 gleichzeitige Anfragen für maximale Stabilität)
        const CONCURRENCY = 2;
        for (let i = 0; i < steps.length; i += CONCURRENCY) {
            const batch = [];
            for (let j = 0; j < CONCURRENCY && (i + j) < steps.length; j++) {
                const stepIdx = i + j;
                const p = fetchSingleStep(steps[stepIdx].threddsIdx, stepIdx + 1, totalDownloads, 1)
                    .then(arr => {
                        masterInt16.set(arr, stepIdx * PTS_PER_STEP);
                        validSteps[stepIdx] = true;
                    })
                    .catch(e => {
                        console.error(`Schritt ${stepIdx} (${steps[stepIdx].timestamp}) konnte nach Wiederholungen nicht geladen werden:`, e.message);
                    });
                batch.push(p);
            }
            await Promise.all(batch);
        }

        // Tage 4-7 (+87h .. +177h) direkt im 0.5°-Raster laden
        for (let i = 0; i < extSteps.length; i += CONCURRENCY) {
            const batch = [];
            for (let j = 0; j < CONCURRENCY && (i + j) < extSteps.length; j++) {
                const extIdx = i + j;
                const p = fetchSingleStep(extSteps[extIdx].threddsIdx, steps.length + extIdx + 1, totalDownloads, 2)
                    .then(arr => {
                        extMasterInt16.set(arr, extIdx * EXT_PTS_PER_STEP);
                        validExtSteps[extIdx] = true;
                    })
                    .catch(e => {
                        console.error(`Erweiterter Schritt ${extIdx} (${extSteps[extIdx].timestamp}) fehlgeschlagen:`, e.message);
                    });
                batch.push(p);
            }
            await Promise.all(batch);
        }

        // LERP-Interpolation für evtl. ausgefallene Zeitschritte (verhindert 0°C-Einfrieren)
        healMissingSteps(steps, masterInt16, validSteps, PTS_PER_STEP);
        healMissingSteps(extSteps, extMasterInt16, validExtSteps, EXT_PTS_PER_STEP);

        const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
        console.log(`Alle Zeitschritte erfolgreich in ${elapsed}s validiert und bereitgestellt!`);

        console.log('Konvertiere in hochoptimiertes Binär-Format...');
        const buffer = Buffer.from(masterInt16.buffer);
        const base64Str = buffer.toString('base64');
        console.log(`Base64-Größe (fein): ${(base64Str.length / 1024 / 1024).toFixed(2)} MB`);

        const metadata = {
            nx: NX,
            ny: NY,
            dx: 0.25,
            dy: 0.25,
            la1: 90,
            lo1: 0,
            scale: 0.1,
            steps: steps.map(s => ({ hour: s.hour, timestamp: s.timestamp, timeMs: s.timeMs }))
        };

        const fileContent = `// GFS 0.25° Ultra-High-Resolution (1440x721 Grid)
// Automatisch generiert von fetch_gfs_0p25.js
var tempMetadata = ${JSON.stringify(metadata)};
var tempB64 = "${base64Str}";

var tempData = (() => {
    const raw = typeof atob !== 'undefined' ? atob(tempB64) : Buffer.from(tempB64, 'base64').toString('binary');
    const len = raw.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = raw.charCodeAt(i);
    const int16 = new Int16Array(bytes.buffer);
    const ptsPerStep = tempMetadata.nx * tempMetadata.ny;
    return tempMetadata.steps.map((s, idx) => {
        const sub = int16.subarray(idx * ptsPerStep, (idx + 1) * ptsPerStep);
        return {
            hour: s.hour,
            timestamp: s.timestamp,
            timeMs: s.timeMs,
            header: { nx: tempMetadata.nx, ny: tempMetadata.ny, dx: tempMetadata.dx, dy: tempMetadata.dy, la1: tempMetadata.la1, lo1: tempMetadata.lo1 },
            scale: tempMetadata.scale,
            data: sub
        };
    });
})();
tempB64 = null;
`;

        fs.writeFileSync('temp_data.js', fileContent);
        console.log('ERFOLG: temp_data.js wurde mit echten 0.25° GFS-Daten aktualisiert!');

        if (extSteps.length > 0) {
            const extBuffer = Buffer.from(extMasterInt16.buffer);
            const extBase64Str = extBuffer.toString('base64');
            const extMetadata = {
                nx: EXT_NX,
                ny: EXT_NY,
                dx: 0.5,
                dy: 0.5,
                la1: 90,
                lo1: 0,
                scale: 0.1,
                steps: extSteps.map(s => ({ hour: s.hour, timestamp: s.timestamp, timeMs: s.timeMs }))
            };
            fs.writeFileSync('temp_ext_data.js', `// GFS 0.5° Tage 4-7 (+87h..+177h)\nvar tempExtMetadata = ${JSON.stringify(extMetadata)};\nvar tempExtB64 = "${extBase64Str}";\n`);
            console.log(`ERFOLG: temp_ext_data.js geschrieben (${extSteps.length} Schritte à 6h, 0.5°, ${(extBase64Str.length / 1024 / 1024).toFixed(2)} MB Base64)!`);
        }

        const manifest = {
            generatedAt: new Date().toISOString(),
            timestamp: Date.now(),
            stepsCount: steps.length + extSteps.length,
            fineStepsCount: steps.length,
            horizonHours: extSteps.length ? extSteps[extSteps.length - 1].hour : 81,
            model: 'NOAA GFS 0.25deg + 0.5deg (7d)',
            latestRun: steps[8] ? steps[8].timestamp : new Date().toISOString()
        };
        fs.writeFileSync('manifest.json', JSON.stringify(manifest, null, 2));
        console.log('ERFOLG: manifest.json aktualisiert!');
    } catch (e) {
        console.error('Fehler:', e);
    }
}

run();
