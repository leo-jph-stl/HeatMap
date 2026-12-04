// Packt die von fetch_*_timeline.js / fetch_gfs_0p25.js erzeugten <layer>_data.js (Base64-Int16-Gitter,
// alle Zeitschritte) in ein Format, bei dem der Browser einzelne Zeitschritte per HTTP-Range laden kann:
//   <layer>_data.bin   = aneinandergehängte gzip-Blöcke, ein Block je Zeitschritt
//                        (Block-Inhalt: Int16-Gitter, Byte-Ebenen getrennt: erst alle Low-Bytes, dann alle High-Bytes)
//   <layer>_index.json = Metadaten + je Schritt { hour, timestamp, timeMs, offset, length } (Byte-Bereich im .bin)
// Aufruf: node pack_grid_data.js temp solar cloud   (liest <layer>_data.js im aktuellen Ordner)
const fs = require('fs');
const zlib = require('zlib');

function packLayer(layer, dir) {
    const srcPath = `${dir}/${layer}_data.js`;
    const text = fs.readFileSync(srcPath, 'utf8');
    const metaMatch = text.match(new RegExp(`(?:const|var) ${layer}Metadata = (\\{[\\s\\S]*?\\});`));
    const b64Match = text.match(new RegExp(`(?:const|var) ${layer}B64 = "([^"]*)"`));
    if (!metaMatch || !b64Match) throw new Error(`${srcPath}: Metadata/B64 nicht gefunden (Format geändert?)`);
    const meta = JSON.parse(metaMatch[1]);
    const buf = Buffer.from(b64Match[1], 'base64');
    const pts = meta.nx * meta.ny;
    const steps = meta.steps;
    if (buf.length !== steps.length * pts * 2) {
        throw new Error(`${layer}: Datenlänge ${buf.length} passt nicht zu ${steps.length} Schritten à ${pts} Werten`);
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
    const index = Object.assign({}, meta, { layer, pts, version, format: 'gzip-blocks-int16-byteplanes-v1', steps: outSteps });
    fs.writeFileSync(`${dir}/${layer}_data.bin`, bin);
    fs.writeFileSync(`${dir}/${layer}_index.json`, JSON.stringify(index));
    return { layer, steps: steps.length, bytes: offset };
}

module.exports = { packLayer };

if (require.main === module) {
    const layers = process.argv.slice(2);
    if (!layers.length) { console.error('Usage: node pack_grid_data.js temp solar cloud'); process.exit(2); }
    for (const l of layers) {
        const r = packLayer(l, '.');
        console.log(`${r.layer}: ${r.steps} Schritte, ${(r.bytes / 1048576).toFixed(1)} MB -> ${l}_data.bin + ${l}_index.json`);
    }
}
