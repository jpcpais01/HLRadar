// LZ4 frame decoder (the .lz4 files in Hyperliquid's S3 archive). Pure JS, no dependencies.
// Spec: https://github.com/lz4/lz4/blob/dev/doc/lz4_Frame_format.md and lz4_Block_format.md.
// decodeFrames(buf, onChunk) calls onChunk(Buffer) for each decompressed block, in order.
const MAGIC = 0x184d2204;
const BLOCK_MAX = [0, 0, 0, 0, 64 << 10, 256 << 10, 1 << 20, 4 << 20];
const WINDOW = 64 << 10;

// Decompress one LZ4 block from src[start, end) into dst at dpos (dst[0..dpos) may hold history). Returns new dpos.
export function decodeBlock(src, start, end, dst, dpos) {
  let i = start;
  while (i < end) {
    const token = src[i++];
    let lit = token >>> 4;
    if (lit === 15) { let b; do { b = src[i++]; lit += b; } while (b === 255); }
    src.copy(dst, dpos, i, i + lit);
    i += lit; dpos += lit;
    if (i >= end) break; // the last sequence has literals only
    const offset = src[i] | (src[i + 1] << 8);
    i += 2;
    if (offset === 0) throw new Error('lz4: zero offset');
    let len = token & 15;
    if (len === 15) { let b; do { b = src[i++]; len += b; } while (b === 255); }
    len += 4;
    let from = dpos - offset;
    if (from < 0) throw new Error('lz4: offset before start of data');
    if (offset >= len) { dst.copy(dst, dpos, from, from + len); dpos += len; }
    else for (let k = 0; k < len; k++) dst[dpos++] = dst[from++]; // overlapping copy repeats the pattern
  }
  return dpos;
}

export function decodeFrames(buf, onChunk) {
  let p = 0;
  while (p + 4 <= buf.length) {
    const magic = buf.readUInt32LE(p);
    if ((magic & 0xfffffff0) === 0x184d2a50) { p += 8 + buf.readUInt32LE(p + 4); continue; } // skippable frame
    if (magic !== MAGIC) throw new Error(`lz4: bad magic at byte ${p}`);
    const flg = buf[p + 4], bd = buf[p + 5];
    const independent = !!(flg & 0x20), blockChecksum = !!(flg & 0x10), contentSize = !!(flg & 0x08), contentChecksum = !!(flg & 0x04), dictId = !!(flg & 0x01);
    const maxBlock = BLOCK_MAX[(bd >> 4) & 7] || (4 << 20);
    p += 6 + (contentSize ? 8 : 0) + (dictId ? 4 : 0) + 1; // + header checksum byte
    let hist = Buffer.alloc(0);
    for (;;) {
      const raw = buf.readUInt32LE(p);
      p += 4;
      if (raw === 0) break; // end mark
      const size = raw & 0x7fffffff;
      const stored = !!(raw & 0x80000000);
      let out;
      if (stored) out = buf.subarray(p, p + size);
      else {
        const dst = Buffer.allocUnsafe(hist.length + maxBlock);
        hist.copy(dst, 0);
        const end = decodeBlock(buf, p, p + size, dst, hist.length);
        out = dst.subarray(hist.length, end);
        if (!independent) { const all = dst.subarray(0, end); hist = Buffer.from(all.subarray(Math.max(0, all.length - WINDOW))); }
      }
      if (stored && !independent) { const all = Buffer.concat([hist, out]); hist = all.subarray(Math.max(0, all.length - WINDOW)); }
      onChunk(out);
      p += size + (blockChecksum ? 4 : 0);
    }
    if (contentChecksum) p += 4;
  }
}
