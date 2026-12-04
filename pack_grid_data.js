// Packt die von fetch_*_timeline.js / fetch_gfs_0p25.js erzeugten <layer>_data.js (Base64-Int16-Gitter,
// alle Zeitschritte) in ein Format, bei dem der Browser einzelne Zeitschritte per HTTP-Range laden kann:
//   <layer>_data.bin   = aneinandergehängte gzip-Blöcke, ein Block je Zeitschritt
//                        (Block-Inhalt: Int16-Gitter, Byte-Ebenen getrennt: erst alle Low-Bytes, dann alle High-Bytes)
//   Zusaetzlich <layer>_c_data.bin / <layer>_c_index.json: gleiches Format auf dem groben 0.5deg-Gitter.
//   <layer>_index.json = Metadaten + je Schritt { hour, timestamp, timeMs, offset, length } (Byte-Bereich im .bin)
// Aufruf: node pack_grid_data.js temp solar cloud   (liest <layer>_data.js im aktuellen Ordner)
const fs = require('fs');
const zlib = require('zlib');

// Schreibt ein Aufloesungs-Level: buf = Int16-LE-Gitter aller Schritte hintereinander.
// suffix '' -> <layer>_data.bin / <layer>_index.json, '_c' -> <layer>_c_data.bin / <layer>_c_index.json
function writeLevel(layer, dir, meta, steps, buf, suffix, extra) {
    const pts = meta.nx * meta.ny;
    if (buf.length !== steps.length * pts * 2) {
        throw new Error(`${layer}${suffix}: Datenlaenge ${buf.length} passt nicht zu ${steps.length} Schritten a ${pts} Werten`);
    }
    const blocks = [];
    const outSteps = [];
    let offset = 0;
    for (let s = 0; s < steps.length; s++) {
        const shuffled = Buffer.alloc(pts * 2);
        const base = s * pts * 2;
        for (let i = 0; i < pts; i++) {
            shuffled[i] = buf[base + 2 * i];
            shuffled[pts + i] = buf[base + 2 * i + 1];
        }
        const gz = zlib.gzipSync(shuffled, { level: 9 });
        blocks.push(gz);
        outSteps.push(Object.assign({}, steps[s], { offset, length: gz.length }));
        offset += gz.length;
    }
    const bin = Buffer.concat(blocks);
    const version = require('crypto').createHash('sha1').update(bin).digest('hex').slice(0, 10);
    const index = Object.assign({}, meta, extra || {}, { layer, pts, version, format: 'gzip-blocks-int16-byteplanes-v1', steps: outSteps });
    fs.writeFileSync(`${dir}/${layer}${suffix}_data.bin`, bin);
    fs.writeFileSync(`${dir}/${layer}${suffix}_index.json`, JSON.stringify(index));
    return offset;
}

// Grobes Gitter (Faktor 2, Punktabtastung auf den Gitterknoten: 0.25deg -> 0.5deg).
function coarsen2(buf, nx, ny, nSteps) {
    const cnx = nx / 2, cny = (ny - 1) / 2 + 1;
    const out = Buffer.alloc(nSteps * cnx * cny * 2);
    for (let s = 0; s < nSteps; s++) {
        const src = s * nx * ny * 2, dst = s * cnx * cny * 2;
        for (let r = 0; r < cny; r++) {
            for (let x = 0; x < cnx; x++) {
                const si = src + ((r * 2) * nx + x * 2) * 2, di = dst + (r * cnx + x) * 2;
                out[di] = buf[si];
                out[di + 1] = buf[si + 1];
            }
        }
    }
    return { out, cnx, cny };
}

function packLayer(layer, dir) {
    const srcPath = `${dir}/${layer}_data.js`;
    const text = fs.readFileSync(srcPath, 'utf8');
    const metaMatch = text.match(new RegExp(`(?:const|var) ${layer}Metadata = (\\{[\\s\\S]*?\\});`));
    const b64Match = text.match(new RegExp(`(?:const|var) ${layer}B64 = "([^"]*)"`));
    if (!metaMatch || !b64Match) throw new Error(`${srcPath}: Metadata/B64 nicht gefunden (Format geaendert?)`);
    const meta = JSON.parse(metaMatch[1]);
    const buf = Buffer.from(b64Match[1], 'base64');
    const steps = meta.steps;
    const bytes = writeLevel(layer, dir, meta, steps, buf, '');
    let coarseBytes = 0;
    if (meta.nx % 2 === 0 && (meta.ny - 1) % 2 === 0) {
        const { out, cnx, cny } = coarsen2(buf, meta.nx, meta.ny, steps.length);
        const cmeta = Object.assign({}, meta, { nx: cnx, ny: cny, dx: meta.dx * 2, dy: meta.dy * 2 });
        coarseBytes = writeLevel(layer, dir, cmeta, steps, out, '_c', { factor: 2 });
    }
    return { layer, steps: steps.length, bytes, coarseBytes };
}

module.exports = { packLayer };

if (require.main === module) {
    const layers = process.argv.slice(2);
    if (!layers.length) { console.error('Usage: node pack_grid_data.js temp solar cloud'); process.exit(2); }
    for (const l of layers) {
        const r = packLayer(l, '.');
        console.log(`${r.layer}: ${r.steps} Schritte, fein ${(r.bytes / 1048576).toFixed(1)} MB, grob ${(r.coarseBytes / 1048576).toFixed(1)} MB`);
    }
}
