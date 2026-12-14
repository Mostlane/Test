// Minimal, dependency-free ZIP reader for inbound email attachments.
// Concerto sends a store's photos as a .zip (e.g. "Verwood.zip"); some clients
// send loose images instead. This extracts the IMAGE entries from a zip, handling
// the two compression methods a real-world zip uses — stored (0) and deflate (8,
// via the runtime's DecompressionStream). It reads the CENTRAL DIRECTORY for
// authoritative sizes/offsets, so streamed entries with a data descriptor (which
// zero the local-header sizes) still extract correctly.
//
// Guards against a hostile/huge archive: caps the number of files and the total
// extracted bytes. Returns [{ name, bytes:Uint8Array, type }] — images only.

const IMG_RE = /\.(jpe?g|png|gif|webp|hei[cf]|bmp|tiff?)$/i;

function u16(b, o) { return b[o] | (b[o + 1] << 8); }
function u32(b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }

function typeFor(name) {
  const n = String(name).toLowerCase();
  if (/\.png$/.test(n)) return "image/png";
  if (/\.gif$/.test(n)) return "image/gif";
  if (/\.webp$/.test(n)) return "image/webp";
  if (/\.hei[cf]$/.test(n)) return "image/heic";
  if (/\.bmp$/.test(n)) return "image/bmp";
  if (/\.tiff?$/.test(n)) return "image/tiff";
  return "image/jpeg";
}

async function inflateRaw(bytes) {
  // Raw DEFLATE (what a zip stores) → bytes, via the platform DecompressionStream.
  const ds = new DecompressionStream("deflate-raw");
  const ab = await new Response(new Response(bytes).body.pipeThrough(ds)).arrayBuffer();
  return new Uint8Array(ab);
}

export async function unzipImages(input, opts = {}) {
  const maxFiles = opts.maxFiles || 60;
  const maxBytes = opts.maxBytes || 80 * 1024 * 1024;
  const b = input instanceof Uint8Array ? input : new Uint8Array(input || []);
  // A zip starts "PK"; the End Of Central Directory record is near the tail.
  if (b.length < 22 || b[0] !== 0x50 || b[1] !== 0x4b) return [];
  let eocd = -1;
  const floor = Math.max(0, b.length - 65557); // max comment length + record size
  for (let i = b.length - 22; i >= floor; i--) { if (u32(b, i) === 0x06054b50) { eocd = i; break; } }
  if (eocd < 0) return [];
  const count = u16(b, eocd + 10);
  let cd = u32(b, eocd + 16);
  const out = [];
  let total = 0;
  for (let i = 0; i < count && cd + 46 <= b.length; i++) {
    if (u32(b, cd) !== 0x02014b50) break;                    // central-dir header signature
    const method = u16(b, cd + 10);
    const compSize = u32(b, cd + 20);
    const nameLen = u16(b, cd + 28);
    const extraLen = u16(b, cd + 30);
    const commentLen = u16(b, cd + 32);
    const lho = u32(b, cd + 42);                             // local-header offset
    let name = "";
    try { name = new TextDecoder().decode(b.subarray(cd + 46, cd + 46 + nameLen)); } catch {}
    cd += 46 + nameLen + extraLen + commentLen;
    const base = name.split("/").pop();
    if (!base || /^__MACOSX/i.test(name) || !IMG_RE.test(base)) continue;
    if (out.length >= maxFiles) break;
    if (lho + 30 > b.length || u32(b, lho) !== 0x04034b50) continue; // local header signature
    const lNameLen = u16(b, lho + 26), lExtraLen = u16(b, lho + 28);
    const dataStart = lho + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > b.length) continue;
    const comp = b.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = comp.slice();
    else if (method === 8) { try { data = await inflateRaw(comp); } catch { continue; } }
    else continue;
    if (!data || !data.length) continue;
    total += data.length;
    if (total > maxBytes) break;
    out.push({ name: base, bytes: data, type: typeFor(base) });
  }
  return out;
}
