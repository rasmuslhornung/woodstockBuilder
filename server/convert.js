// Converts a Rhino .3dm file into a compact, phone-friendly model file (.wsm.gz).
//
// A .3dm stores the exact NURBS geometry (Breps) plus a cached render mesh per
// face. The viewer only ever shows the render meshes, but loading the .3dm in
// the browser means unpacking all of it — for big projects that is several GB,
// which kills the tab on an iPhone. This script keeps only what the viewer
// needs: each object's name and its triangles.
//
// Usage (run as its own process by server.js):  node convert.js <in.3dm> <out.wsm.gz>
//
// File layout (before gzip), all little-endian:
//   "WSM1" | uint32 headerBytes | header JSON (UTF-8, padded to 4 bytes)
//   Float32 positions (all objects) | Float32 normals (all objects) | Uint32 indices (all objects)
// header = { version: 1, objects: [{ name, v: vertexCount, i: indexCount }], skipped: {type: count} }
// Each object's vertices/indices follow the previous object's; indices are local to the object.

const fs   = require("fs");

class UnsupportedError extends Error {}
const EXIT_UNSUPPORTED = 3;   // server.js: do not retry, use the .3dm
const zlib = require("zlib");

async function convert(inPath, outPath) {
  const rhino = await require("rhino3dm")();
  let doc = rhino.File3dm.fromByteArray(new Uint8Array(fs.readFileSync(inPath)));
  if (!doc) throw new Error("Could not read .3dm file");

  const objects = [];
  const posChunks = [], nrmChunks = [], idxChunks = [];
  const skipped = {};
  let totalV = 0, totalI = 0;

  // Append one rhino Mesh to the current object's buffers
  function addMesh(mesh, acc) {
    if (!mesh) return;
    const json = mesh.toThreejsJSON();
    const a    = json?.data?.attributes;
    if (!a?.position) return;
    const pos  = a.position.array;
    const nrm  = a.normal?.array;
    const base = acc.v;
    acc.pos.push(Float32Array.from(pos));
    acc.nrm.push(nrm && nrm.length === pos.length ? Float32Array.from(nrm) : new Float32Array(pos.length));
    const idx = json.data.index?.array;
    if (idx) {
      const out = new Uint32Array(idx.length);
      for (let k = 0; k < idx.length; k++) out[k] = idx[k] + base;
      acc.idx.push(out);
      acc.i += idx.length;
    } else {
      const n = pos.length / 3, out = new Uint32Array(n);
      for (let k = 0; k < n; k++) out[k] = k + base;
      acc.idx.push(out);
      acc.i += n;
    }
    acc.v += pos.length / 3;
  }

  const table = doc.objects();
  const count = table.count;
  for (let n = 0; n < count; n++) {
    const ro   = table.get(n);
    const geo  = ro.geometry();
    const attr = ro.attributes();
    const type = geo.constructor.name;
    const acc  = { v: 0, i: 0, pos: [], nrm: [], idx: [] };

    // Rhino blocks (also blocks nested inside other blocks) are drawn by the
    // viewer's .3dm loader in ways this converter does not reproduce. Rather
    // than risk showing a model with missing or extra beams, give up: the
    // viewer keeps using the .3dm for these projects.
    if (geo instanceof rhino.InstanceReference || attr.isInstanceDefinitionObject) {
      geo.delete(); attr.delete(); ro.delete(); doc.delete();
      throw new UnsupportedError("Model uses Rhino blocks; keeping the .3dm");
    }

    if (geo instanceof rhino.Mesh) {
      addMesh(geo, acc);
    } else if (geo instanceof rhino.Brep) {
      const faces = geo.faces();
      for (let f = 0; f < faces.count; f++) {
        const face = faces.get(f);
        const m = face.getMesh(rhino.MeshType.Any);
        addMesh(m, acc);
        if (m) m.delete();
        face.delete();
      }
      faces.delete();
    } else if (geo instanceof rhino.Extrusion) {
      const m = geo.getMesh(rhino.MeshType.Any);
      addMesh(m, acc);
      if (m) m.delete();
    }

    if (acc.v > 0) {
      objects.push({ name: attr.name || "", v: acc.v, i: acc.i });
      posChunks.push(...acc.pos); nrmChunks.push(...acc.nrm); idxChunks.push(...acc.idx);
      totalV += acc.v; totalI += acc.i;
    } else {
      skipped[type] = (skipped[type] || 0) + 1;
    }
    geo.delete(); attr.delete(); ro.delete();
  }
  doc.delete(); doc = null;

  const header = Buffer.from(JSON.stringify({ version: 1, objects, skipped }), "utf8");
  const hdrLen = Math.ceil(header.length / 4) * 4;
  const head   = Buffer.alloc(8 + hdrLen, 0x20);       // pad header with spaces (valid JSON whitespace)
  head.write("WSM1", 0, "ascii");
  head.writeUInt32LE(hdrLen, 4);
  header.copy(head, 8);

  const parts = [head];
  for (const c of [...posChunks, ...nrmChunks, ...idxChunks])
    parts.push(Buffer.from(c.buffer, c.byteOffset, c.byteLength));

  const gz  = zlib.gzipSync(Buffer.concat(parts), { level: 6 });
  const tmp = outPath + ".part";
  fs.writeFileSync(tmp, gz);
  fs.renameSync(tmp, outPath);                           // atomic: never serve a half-written file
  return { objects: objects.length, vertices: totalV, triangles: totalI / 3, skipped, bytes: gz.length };
}

if (require.main === module) {
  const [inPath, outPath] = process.argv.slice(2);
  const t0 = Date.now();
  convert(inPath, outPath)
    .then(stats => { console.log(JSON.stringify({ ok: true, ms: Date.now() - t0, ...stats })); process.exit(0); })
    .catch(err  => {
      console.error(JSON.stringify({ ok: false, error: String(err && err.message || err) }));
      process.exit(err instanceof UnsupportedError ? EXIT_UNSUPPORTED : 1);
    });
}

module.exports = { convert, EXIT_UNSUPPORTED };
