// PNG squeeze: re-encode each screenshot as the smallest exact PNG we can find.
//
// Pipeline per instance (all lossless, every RGBA pixel preserved exactly):
//   1. Decode the stored PNG to RGBA.
//   2. Build every colour form that holds the image exactly: palette forms
//      (frequency, luminance and adjacency orderings) when at most 256 RGBA
//      colours occur, grey / grey+alpha when every pixel is grey, RGB when
//      opaque (or RGB + tRNS key for a single transparent colour), else RGBA.
//   3. Screen each form against per-row filter strategies (fixed filters
//      0/1/2/4 and a per-row entropy heuristic) with a fast zlib pass.
//   4. Re-rank the leaders at zlib level 9, then compress the winner with an
//      optimal-parse deflater (hash-chain matches, iterated shortest-path
//      parsing, exact block splitting) and keep whichever stream is smaller.
//   5. Any failure falls back to copying the input PNG, which is itself a
//      valid exact answer.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- PNG codec
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode a PNG (colour types 0/2/3/4/6, bit depth 8) to RGBA. Throws on anything unexpected. */
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
      colourType = data[9];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), {
    maxOutputLength: height * (stride + 1),
  });
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { rgba, width, height };
}

/** Assemble a PNG from [type, data] chunks with correct CRCs. */
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ------------------------------------------------------------------- filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

const LOG2C = new Float64Array(8192);
for (let i = 1; i < LOG2C.length; i++) LOG2C[i] = i * Math.log2(i);

/** Filter every row by `choice`: a fixed type 0-4, or 'entropy' (per-row minimum-entropy type). */
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const freq = new Int32Array(256);
  const touched = [];
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      const row = trials[t];
      filterRow(t, cur, prev, bpp, row);
      // Entropy: maximise sum c*log2(c) over the row's byte frequencies.
      touched.length = 0;
      for (let i = 0; i < stride; i++) {
        const v = row[i];
        if (freq[v] === 0) touched.push(v);
        freq[v]++;
      }
      let s = 0;
      for (const v of touched) {
        s += LOG2C[freq[v]];
        freq[v] = 0;
      }
      const cost = -s;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trials[type], at + 1);
  }
  return raw;
}

// ------------------------------------------------------- optimal-parse deflate
// A zopfli-style deflater written for this entry: hash-chain match finding,
// then iterated shortest-path parsing under entropy costs re-derived from
// each parse, with block boundaries chosen by exact segment costs and
// per-block dynamic (or fixed, when smaller) Huffman tables. Deterministic:
// iteration counts and block choices depend only on the data, never the clock.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_SYM = new Uint8Array(259);
const LEN_XBITS = new Uint8Array(259);
for (let s = 0; s < 29; s++) {
  const hi = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
  for (let l = LEN_BASE[s]; l <= hi; l++) {
    LEN_SYM[l] = s;
    LEN_XBITS[l] = LEN_EXTRA[s];
  }
}
const DIST_SYM = new Uint8Array(32769);
const DIST_XBITS = new Uint8Array(32769);
for (let s = 0; s < 30; s++) {
  const hi = s === 29 ? 32768 : DIST_BASE[s + 1] - 1;
  for (let d = DIST_BASE[s]; d <= hi; d++) {
    DIST_SYM[d] = s;
    DIST_XBITS[d] = DIST_EXTRA[s];
  }
}
// Candidate match lengths above the fully enumerated prefix: length-code range ends.
const LEN_TAIL = [18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 257, 258];

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** Huffman code lengths for `freq` (length n), limited to maxLen bits. Deterministic. */
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const lengths = new Int32Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  // Two-queue Huffman: leaves sorted by frequency, internal nodes in creation
  // order; repeatedly merge the two lightest. Depths come from parent links.
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  const m = syms.length;
  const weight = new Float64Array(2 * m);
  const parent = new Int32Array(2 * m).fill(-1);
  const leafSym = new Int32Array(2 * m).fill(-1);
  for (let k = 0; k < m; k++) {
    weight[k] = freq[syms[k]];
    leafSym[k] = syms[k];
  }
  let leafAt = 0;
  let intAt = m;
  let nodeCount = m;
  const takeLightest = () => {
    if (intAt >= nodeCount || (leafAt < m && weight[leafAt] <= weight[intAt])) return leafAt++;
    return intAt++;
  };
  while (nodeCount < 2 * m - 1) {
    const a = takeLightest();
    const b = takeLightest();
    weight[nodeCount] = weight[a] + weight[b];
    parent[a] = nodeCount;
    parent[b] = nodeCount;
    nodeCount++;
  }
  let maxDepth = 0;
  for (let k = 0; k < m; k++) {
    let d = 0;
    for (let node = k; parent[node] >= 0; node = parent[node]) d++;
    lengths[leafSym[k]] = d;
    if (d > maxDepth) maxDepth = d;
  }
  if (maxDepth <= maxLen) return lengths;
  // zlib-style overflow adjustment, then hand the shortest lengths to the most frequent symbols.
  const blCount = new Int32Array(maxLen + 1);
  let overflow = 0;
  for (const s of syms) {
    if (lengths[s] > maxLen) {
      lengths[s] = maxLen;
      overflow++;
    }
    blCount[lengths[s]]++;
  }
  do {
    let bits = maxLen - 1;
    while (blCount[bits] === 0) bits--;
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxLen]++;
    overflow -= 2;
  } while (overflow > 0);
  const byFreq = [...syms].sort((a, b) => freq[b] - freq[a] || a - b);
  let at = 0;
  for (let len = 1; len <= maxLen; len++) {
    for (let k = 0; k < blCount[len]; k++) lengths[byFreq[at++]] = len;
  }
  return lengths;
}

/** Canonical codes (bit-reversed for LSB-first writing) from code lengths. */
function canonicalCodes(lengths) {
  const maxLen = Math.max(...lengths);
  const blCount = new Int32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const next = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    next[bits] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const len = lengths[i];
    if (len === 0) continue;
    let c = next[len]++;
    let rev = 0;
    for (let k = 0; k < len; k++) {
      rev = (rev << 1) | (c & 1);
      c >>>= 1;
    }
    codes[i] = rev;
  }
  return codes;
}

class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  bits(value, count) {
    this.acc |= value << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  finish() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Uint8Array.from(this.bytes);
  }
}

/**
 * Match options per position from a hash-chain search, stored sparsely:
 * oOff[i]..oOff[i+1] indexes packed options (dist << 9 | len), Pareto-filtered
 * (no option has both a shorter length and a larger distance than another).
 * A match at i-1 seeds position i with its length minus one at the same
 * distance, which keeps the chain search short in repetitive data.
 */
function findMatches(raw, rowLen = 0) {
  const n = raw.length;
  const smallRaw = n <= 1048576;
  const oOff = new Int32Array(n + 1);
  const packed = [];
  // Three hash tables: 8-byte chains carry the search for long matches (far
  // shorter than 3-byte chains in repetitive data), 5-byte chains fill in
  // short matches (the main search on small raw data, where short matches
  // dominate), and the 3-byte table supplies the nearest options.
  const head8 = new Int32Array(131072).fill(-1);
  const prev8 = new Int32Array(n).fill(-1);
  const head5 = new Int32Array(131072).fill(-1);
  const prev5 = new Int32Array(n).fill(-1);
  const head3 = new Int32Array(131072).fill(-1);
  const prev3 = new Int32Array(n).fill(-1);
  const mix = (x) => {
    x ^= x >>> 16;
    x = Math.imul(x, 0x7feb352d);
    x ^= x >>> 15;
    return (x >>> 15) & 0x1ffff;
  };
  const hash8 = (i) =>
    mix(
      ((raw[i] << 24) | (raw[i + 1] << 16) | (raw[i + 2] << 8) | raw[i + 3]) ^
        Math.imul(raw[i + 4], 0x85ebca6b) ^
        Math.imul(raw[i + 5], 0xc2b2ae35) ^
        Math.imul(raw[i + 6], 0x27d4eb2f) ^
        Math.imul(raw[i + 7], 0x165667b1),
    );
  const hash5 = (i) => mix(((raw[i] << 24) | (raw[i + 1] << 16) | (raw[i + 2] << 8) | raw[i + 3]) ^ Math.imul(raw[i + 4], 0x85ebca6b));
  const hash3 = (i) => mix((raw[i] << 16) | (raw[i + 1] << 8) | raw[i + 2]);
  const words = new Uint32Array(raw.byteOffset % 4 === 0 ? raw.buffer : raw.slice().buffer, raw.byteOffset % 4 === 0 ? raw.byteOffset : 0, raw.length >> 2);
  const candOpts = [];
  const keptOpts = [];
  let seedLen = 0;
  let seedDist = 0;
  let strideLen = 0;
  // Walk one hash chain for matches longer than bestLen; returns the new best.
  // A candidate beats bestLen only if every byte up to bestLen matches, so
  // those bytes are checked word by word from the top down: a candidate that
  // diverges near bestLen fails after a word or two instead of a full scan.
  const searchChain = (i, maxLenHere, bestLen, headArr, prevArr, h, chainLimit, seedCand) => {
    let cand = headArr[h];
    let chain = 0;
    let extensions = 0;
    let probeA = bestLen > 0 ? raw[i + bestLen] : 0;
    let probeB = bestLen > 0 ? raw[i + bestLen - 1] : 0;
    let probeC = bestLen > 0 ? raw[i + (bestLen >> 1)] : 0;
    while (cand >= 0 && i - cand <= 32768 && chain < chainLimit && extensions < 100000) {
      chain++;
      if (
        cand !== seedCand &&
        (bestLen === 0 ||
          (raw[cand + bestLen] === probeA && raw[cand + bestLen - 1] === probeB && raw[cand + (bestLen >> 1)] === probeC))
      ) {
        extensions++;
        let len = 0;
        if (bestLen > 0) {
          let ok = true;
          if (bestLen < 4) {
            for (let q = 0; q <= bestLen; q++) {
              if (raw[cand + q] !== raw[i + q]) {
                ok = false;
                break;
              }
            }
          } else {
            let ia = (cand + bestLen - 3) >> 2;
            let ib = (i + bestLen - 3) >> 2;
            const sa = ((cand + bestLen - 3) & 3) << 3;
            const sb = ((i + bestLen - 3) & 3) << 3;
            for (let q = bestLen - 3; q >= 1; q -= 4, ia--, ib--) {
              const a = sa === 0 ? words[ia] : ((words[ia] >>> sa) | (words[ia + 1] << (32 - sa))) >>> 0;
              const b = sb === 0 ? words[ib] : ((words[ib] >>> sb) | (words[ib + 1] << (32 - sb))) >>> 0;
              if (a !== b) {
                ok = false;
                break;
              }
            }
            if (ok) {
              const sa = (cand & 3) << 3;
              const sb = (i & 3) << 3;
              const a = sa === 0 ? words[cand >> 2] : ((words[cand >> 2] >>> sa) | (words[(cand >> 2) + 1] << (32 - sa))) >>> 0;
              const b = sb === 0 ? words[i >> 2] : ((words[i >> 2] >>> sb) | (words[(i >> 2) + 1] << (32 - sb))) >>> 0;
              if (a !== b) ok = false;
            }
          }
          if (!ok) {
            cand = prevArr[cand];
            continue;
          }
          len = bestLen + 1;
        }
        {
          let ia = (cand + len) >> 2;
          let ib = (i + len) >> 2;
          const sa = ((cand + len) & 3) << 3;
          const sb = ((i + len) & 3) << 3;
          while (len + 4 <= maxLenHere) {
            const a = sa === 0 ? words[ia] : ((words[ia] >>> sa) | (words[ia + 1] << (32 - sa))) >>> 0;
            const b = sb === 0 ? words[ib] : ((words[ib] >>> sb) | (words[ib + 1] << (32 - sb))) >>> 0;
            if (a !== b) break;
            len += 4;
            ia++;
            ib++;
          }
        }
        while (len < maxLenHere && raw[cand + len] === raw[i + len]) len++;
        if (len >= 3 && len > bestLen) {
          bestLen = len;
          probeA = raw[i + bestLen];
          probeB = raw[i + bestLen - 1];
          probeC = raw[i + (bestLen >> 1)];
          candOpts.push((i - cand) << 9 | len);
          extensions = 0;
          if (len >= 258) break;
          if (bestLen >= 128) chainLimit = 16;
          else if (bestLen >= 64) chainLimit = 32;
          else if (bestLen >= 32) chainLimit = 64;
          else if (bestLen >= 16 && chainLimit > 128) chainLimit = 128;
        }
      }
      cand = prevArr[cand];
    }
    return bestLen;
  };
  for (let i = 0; i < n; i++) {
    oOff[i] = packed.length;
    if (i + 2 >= n) {
      seedLen = 0;
      continue;
    }
    const maxLenHere = Math.min(258, n - i);
    candOpts.length = 0;
    let bestLen = 0;
    if (seedLen >= 3) bestLen = Math.min(seedLen, maxLenHere);
    const h3 = hash3(i);
    // The nearest candidates (smallest distances) are useful options even when
    // their matches are shorter than the seed's, so measure them directly.
    for (let nearCand = head3[h3], nearCount = 0; nearCand >= 0 && nearCount < 2 && i - nearCand <= 32768; nearCand = prev3[nearCand], nearCount++) {
      const cap = maxLenHere;
      let len = 0;
      {
        let ia = nearCand >> 2;
        let ib = i >> 2;
        const sa = (nearCand & 3) << 3;
        const sb = (i & 3) << 3;
        while (len + 4 <= cap) {
          const a = sa === 0 ? words[ia] : ((words[ia] >>> sa) | (words[ia + 1] << (32 - sa))) >>> 0;
          const b = sb === 0 ? words[ib] : ((words[ib] >>> sb) | (words[ib + 1] << (32 - sb))) >>> 0;
          if (a !== b) break;
          len += 4;
          ia++;
          ib++;
        }
      }
      while (len < cap && raw[nearCand + len] === raw[i + len]) len++;
      if (len >= 3) candOpts.push((i - nearCand) << 9 | len);
      if (len >= 128) break;
    }
    const seedCand = seedLen >= 3 ? i - seedDist : -1;
    // Screenshots repeat vertically: the same column one row up is the single
    // most valuable match source, so measure it directly instead of hoping a
    // hash chain reaches it. Its length carries over from the previous
    // position (minus one), so the measurement is amortised.
    if (rowLen > 0 && i >= rowLen) {
      const cand = i - rowLen;
      let len = strideLen > 0 ? strideLen - 1 : 0;
      if (len > maxLenHere) len = maxLenHere;
      {
        let ia = (cand + len) >> 2;
        let ib = (i + len) >> 2;
        const sa = ((cand + len) & 3) << 3;
        const sb = ((i + len) & 3) << 3;
        while (len + 4 <= maxLenHere) {
          const a = sa === 0 ? words[ia] : ((words[ia] >>> sa) | (words[ia + 1] << (32 - sa))) >>> 0;
          const b = sb === 0 ? words[ib] : ((words[ib] >>> sb) | (words[ib + 1] << (32 - sb))) >>> 0;
          if (a !== b) break;
          len += 4;
          ia++;
          ib++;
        }
      }
      while (len < maxLenHere && raw[cand + len] === raw[i + len]) len++;
      strideLen = len;
      if (len >= 3 && cand !== seedCand) {
        candOpts.push(rowLen << 9 | len);
      }
    } else strideLen = 0;
    if (i + 7 < n) {
      const h8 = hash8(i);
      if (bestLen < 250 && seedLen < 48) {
        const limit8 = bestLen >= 64 ? 64 : bestLen >= 32 ? 128 : bestLen >= 16 ? 128 : bestLen >= 8 ? 192 : 256;
        bestLen = searchChain(i, maxLenHere, bestLen, head8, prev8, h8, limit8, seedCand);
      }
      prev8[i] = head8[h8];
      head8[h8] = i;
    }
    if (i + 4 < n) {
      const h5 = hash5(i);
      if (smallRaw) {
        if (seedLen < 64) bestLen = searchChain(i, maxLenHere, bestLen, head5, prev5, h5, 256, seedCand);
      } else if (bestLen < 12) bestLen = searchChain(i, maxLenHere, bestLen, head5, prev5, h5, 512, seedCand);
      prev5[i] = head5[h5];
      head5[h5] = i;
    }
    // Pareto-merge the seed with the chain options (at most a handful) by
    // insertion: keep an option unless another has both a longer-or-equal
    // length and a smaller-or-equal distance. Kept options stay sorted by
    // length.
    if (seedLen >= 3) candOpts.push(seedDist << 9 | Math.min(seedLen, maxLenHere));
    if (candOpts.length > 1) {
      const kept = keptOpts;
      kept.length = 0;
      for (const p of candOpts) {
        const len = p & 511;
        const dist = p >>> 9;
        let dominated = false;
        for (let k = kept.length - 1; k >= 0; k--) {
          const q = kept[k];
          const qLen = q & 511;
          const qDist = q >>> 9;
          if (qLen >= len && qDist <= dist) {
            dominated = true;
            break;
          }
          if (len >= qLen && dist <= qDist) kept.splice(k, 1);
        }
        if (!dominated) {
          let at = kept.length;
          while (at > 0 && (kept[at - 1] & 511) > len) at--;
          kept.splice(at, 0, p);
        }
      }
      candOpts.length = 0;
      candOpts.push(...kept);
    }
    if (candOpts.length > 6) {
      const trimmed = [candOpts[0]];
      for (let k = 1; k < candOpts.length - 1 && trimmed.length < 5; k++) trimmed.push(candOpts[k]);
      trimmed.push(candOpts[candOpts.length - 1]);
      candOpts.length = 0;
      candOpts.push(...trimmed);
    }
    if (candOpts.length > 0) {
      for (const p of candOpts) packed.push(p);
      const top = candOpts[candOpts.length - 1];
      seedLen = (top & 511) - 1;
      seedDist = top >>> 9;
    } else seedLen = 0;
    prev3[i] = head3[h3];
    head3[h3] = i;
  }
  oOff[n] = packed.length;
  return { oOff, packed: Uint32Array.from(packed) };
}

/** Shortest-path parse of raw[start, end) under the given symbol costs. */
function parseBlock(raw, start, end, matches, litCost, lenCost, distCost) {
  const size = end - start;
  const cost = new Float64Array(size + 1);
  const choiceLen = new Uint16Array(size);
  const choiceDist = new Uint16Array(size);
  const { oOff, packed } = matches;
  for (let ii = size - 1; ii >= 0; ii--) {
    const i = start + ii;
    let best = litCost[raw[i]] + cost[ii + 1];
    let bl = 0;
    let bd = 0;
    for (let k = oOff[i]; k < oOff[i + 1]; k++) {
      const p = packed[k];
      const dist = p >>> 9;
      const dc = distCost[dist];
      let maxL = p & 511;
      if (maxL > size - ii) maxL = size - ii;
      const upto = maxL < 16 ? maxL : 16;
      for (let l = 3; l <= upto; l++) {
        const c = lenCost[l] + dc + cost[ii + l];
        if (c < best) {
          best = c;
          bl = l;
          bd = dist;
        }
      }
      if (maxL > 16) {
        for (const l of LEN_TAIL) {
          if (l > maxL) break;
          const c = lenCost[l] + dc + cost[ii + l];
          if (c < best) {
            best = c;
            bl = l;
            bd = dist;
          }
        }
      }
    }
    cost[ii] = best;
    choiceLen[ii] = bl;
    choiceDist[ii] = bd;
  }
  return { choiceLen, choiceDist };
}

/** Symbol frequencies of a parse, plus the parse as a symbol list for emission. */
function parseSymbols(raw, start, end, parse) {
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(30);
  const syms = []; // [kind, value, dist] kind 0 literal, 1 match (value = length)
  let ii = 0;
  const size = end - start;
  while (ii < size) {
    const l = parse.choiceLen[ii];
    if (l === 0) {
      const b = raw[start + ii];
      litFreq[b]++;
      syms.push(0, b, 0);
      ii++;
    } else {
      const d = parse.choiceDist[ii];
      litFreq[257 + LEN_SYM[l]]++;
      distFreq[DIST_SYM[d]]++;
      syms.push(1, l, d);
      ii += l;
    }
  }
  litFreq[256]++;
  return { litFreq, distFreq, syms };
}

const FIXED_LIT = (() => {
  const l = new Int32Array(288);
  for (let i = 0; i < 288; i++) l[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  return l;
})();
const FIXED_DIST = new Int32Array(30).fill(5);

function costsOf(litLen, distLen) {
  const litCost = new Float64Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = litLen[i] === 0 ? 32 : litLen[i];
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const s = 257 + LEN_SYM[l];
    lenCost[l] = (litLen[s] === 0 ? 32 : litLen[s]) + LEN_XBITS[l];
  }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = (distLen[DIST_SYM[d]] === 0 ? 32 : distLen[DIST_SYM[d]]) + DIST_XBITS[d];
  return { litCost, lenCost, distCost };
}

/**
 * Entropy costs from symbol frequencies: a symbol's cost is -log2 of its
 * share, the cost model zopfli's parse iterations use. Unseen symbols get a
 * large but finite cost so the parse can still introduce them.
 */
function entropyCosts(litFreq, distFreq) {
  let totalLit = 0;
  for (let i = 0; i < 288; i++) totalLit += litFreq[i];
  let totalDist = 0;
  for (let i = 0; i < 30; i++) totalDist += distFreq[i];
  if (totalDist === 0) totalDist = 1;
  const litSymCost = new Float64Array(288);
  for (let i = 0; i < 288; i++) litSymCost[i] = litFreq[i] > 0 ? Math.log2(totalLit / litFreq[i]) : Math.log2(totalLit) + 4;
  const litCost = new Float64Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = litSymCost[i];
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litSymCost[257 + LEN_SYM[l]] + LEN_XBITS[l];
  const distCost = new Float64Array(32769);
  const distSymCost = new Float64Array(30);
  for (let i = 0; i < 30; i++) distSymCost[i] = distFreq[i] > 0 ? Math.log2(totalDist / distFreq[i]) : Math.log2(totalDist) + 4;
  for (let d = 1; d <= 32768; d++) distCost[d] = distSymCost[DIST_SYM[d]] + DIST_XBITS[d];
  return { litCost, lenCost, distCost };
}

function symbolBits(syms, litLen, distLen) {
  let bits = litLen[256];
  for (let k = 0; k < syms.length; k += 3) {
    if (syms[k] === 0) bits += litLen[syms[k + 1]];
    else bits += litLen[257 + LEN_SYM[syms[k + 1]]] + LEN_XBITS[syms[k + 1]] + distLen[DIST_SYM[syms[k + 2]]] + DIST_XBITS[syms[k + 2]];
  }
  return bits;
}

const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** RLE-encode a code-length sequence into clen symbols: [symbol, extraValue, extraBits] triples. */
function rleLengths(seq) {
  const out = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        out.push(18, take - 11, 7);
        left -= take;
      }
      if (left >= 3) {
        out.push(17, left - 3, 3);
        left = 0;
      }
      while (left-- > 0) out.push(0, 0, 0);
    } else {
      out.push(v, 0, 0);
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        out.push(16, take - 3, 2);
        left -= take;
      }
      while (left-- > 0) out.push(v, 0, 0);
    }
    i += run;
  }
  return out;
}

/** Bit cost of a dynamic header for the given lit/dist lengths, and its encoding plan. */
function dynamicHeader(litLen, distLen) {
  let hlit = 288;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  const rle = rleLengths(seq);
  const clenFreq = new Float64Array(19);
  for (let k = 0; k < rle.length; k += 3) clenFreq[rle[k]]++;
  const clenLen = huffmanLengths(clenFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clenLen[CLEN_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 5 + 5 + 4 + 3 * hclen;
  for (let k = 0; k < rle.length; k += 3) bits += clenLen[rle[k]] + rle[k + 2];
  return { hlit, hdist, hclen, clenLen, rle, bits };
}

/** Emit one deflate block; returns its bit count. */
function emitBlock(writer, syms, litLen, distLen, finalBlock) {
  const header = dynamicHeader(litLen, distLen);
  const dynBits = 3 + header.bits + symbolBits(syms, litLen, distLen);
  const fixedBits = 3 + symbolBits(syms, FIXED_LIT, FIXED_DIST);
  writer.bits(finalBlock ? 1 : 0, 1);
  if (fixedBits <= dynBits) {
    writer.bits(1, 2);
    const litCodes = canonicalCodes(FIXED_LIT);
    const distCodes = canonicalCodes(FIXED_DIST);
    emitSymbols(writer, syms, litCodes, FIXED_LIT, distCodes, FIXED_DIST);
    return fixedBits;
  }
  writer.bits(2, 2);
  writer.bits(header.hlit - 257, 5);
  writer.bits(header.hdist - 1, 5);
  writer.bits(header.hclen - 4, 4);
  for (let i = 0; i < header.hclen; i++) writer.bits(header.clenLen[CLEN_ORDER[i]], 3);
  const clenCodes = canonicalCodes(header.clenLen);
  for (let k = 0; k < header.rle.length; k += 3) {
    writer.bits(clenCodes[header.rle[k]], header.clenLen[header.rle[k]]);
    if (header.rle[k + 2] > 0) writer.bits(header.rle[k + 1], header.rle[k + 2]);
  }
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  emitSymbols(writer, syms, litCodes, litLen, distCodes, distLen);
  return dynBits;
}

function emitSymbols(writer, syms, litCodes, litLen, distCodes, distLen) {
  for (let k = 0; k < syms.length; k += 3) {
    if (syms[k] === 0) {
      writer.bits(litCodes[syms[k + 1]], litLen[syms[k + 1]]);
    } else {
      const l = syms[k + 1];
      const d = syms[k + 2];
      const ls = 257 + LEN_SYM[l];
      writer.bits(litCodes[ls], litLen[ls]);
      if (LEN_XBITS[l] > 0) writer.bits(l - LEN_BASE[LEN_SYM[l]], LEN_XBITS[l]);
      const ds = DIST_SYM[d];
      writer.bits(distCodes[ds], distLen[ds]);
      if (DIST_XBITS[d] > 0) writer.bits(d - DIST_BASE[ds], DIST_XBITS[d]);
    }
  }
  writer.bits(litCodes[256], litLen[256]);
}

const GLOBAL_ITERATIONS = 3;
const BLOCK_ITERATIONS = 2;
const CUT_STEP = 32768;

/** Exact bit cost of one block holding symbol range [from, to) of a parse, best of dynamic/fixed. */
function segmentCost(litFreq, distFreq, extraBits) {
  litFreq[256]++;
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  if (distLen.every((l) => l === 0)) distLen[0] = 1;
  let dyn = 3 + dynamicHeader(litLen, distLen).bits + extraBits;
  let fixed = 3 + extraBits;
  for (let s = 0; s < 288; s++) {
    if (litFreq[s] === 0) continue;
    dyn += litFreq[s] * litLen[s];
    fixed += litFreq[s] * FIXED_LIT[s];
  }
  for (let s = 0; s < 30; s++) {
    if (distFreq[s] === 0) continue;
    dyn += distFreq[s] * distLen[s];
    fixed += distFreq[s] * FIXED_DIST[s];
  }
  litFreq[256]--;
  return dyn < fixed ? dyn : fixed;
}

/**
 * Block boundaries for a parse: candidate cuts at symbol boundaries every
 * CUT_STEP raw bytes, chosen by shortest path over exact segment costs.
 * Returns raw offsets [0, ..., n].
 */
function chooseCuts(raw, syms) {
  const n = raw.length;
  const symCount = syms.length / 3;
  // Raw position at each symbol boundary, and candidate cut symbol indices.
  const cuts = [0];
  let pos = 0;
  let nextCut = CUT_STEP;
  for (let k = 0; k < symCount; k++) {
    pos += syms[k * 3] === 0 ? 1 : syms[k * 3 + 1];
    if (pos >= nextCut && k + 1 < symCount) {
      cuts.push(k + 1);
      nextCut += CUT_STEP;
    }
  }
  cuts.push(symCount);
  const C = cuts.length;
  if (C <= 2) return [0, n];
  // Prefix frequencies at each cut.
  const litPre = [];
  const distPre = [];
  const extraPre = new Float64Array(C);
  const litRun = new Float64Array(288);
  const distRun = new Float64Array(30);
  let extraRun = 0;
  let symAt = 0;
  for (let c = 0; c < C; c++) {
    while (symAt < cuts[c]) {
      const k = symAt * 3;
      if (syms[k] === 0) litRun[syms[k + 1]]++;
      else {
        litRun[257 + LEN_SYM[syms[k + 1]]]++;
        distRun[DIST_SYM[syms[k + 2]]]++;
        extraRun += LEN_XBITS[syms[k + 1]] + DIST_XBITS[syms[k + 2]];
      }
      symAt++;
    }
    litPre.push(Float64Array.from(litRun));
    distPre.push(Float64Array.from(distRun));
    extraPre[c] = extraRun;
  }
  const segCost = (i, j) => {
    const litFreq = new Float64Array(288);
    const distFreq = new Float64Array(30);
    for (let s = 0; s < 288; s++) litFreq[s] = litPre[j][s] - litPre[i][s];
    for (let s = 0; s < 30; s++) distFreq[s] = distPre[j][s] - distPre[i][s];
    return segmentCost(litFreq, distFreq, extraPre[j] - extraPre[i]);
  };
  const dp = new Float64Array(C).fill(Infinity);
  const from = new Int32Array(C).fill(-1);
  dp[0] = 0;
  for (let j = 1; j < C; j++) {
    for (let i = 0; i < j; i++) {
      const c = dp[i] + segCost(i, j);
      if (c < dp[j]) {
        dp[j] = c;
        from[j] = i;
      }
    }
  }
  const chosen = [];
  for (let j = C - 1; j > 0; j = from[j]) chosen.push(cuts[j]);
  chosen.push(0);
  chosen.reverse();
  // Symbol index -> raw offset (chosen ends at symCount, whose offset is n).
  const offsets = [0];
  pos = 0;
  let ci = 1;
  for (let k = 0; k < symCount && ci < chosen.length; k++) {
    pos += syms[k * 3] === 0 ? 1 : syms[k * 3 + 1];
    if (k + 1 === chosen[ci]) {
      offsets.push(pos);
      ci++;
    }
  }
  return offsets;
}

/** A complete zlib stream for `raw` from the optimal-parse deflater. */
function optimalDeflate(raw, rowLen = 0) {
  const matches = findMatches(raw, rowLen);
  const n = raw.length;
  // Global parse iterations under entropy costs, then block splitting.
  let costs = costsOf(FIXED_LIT, FIXED_DIST);
  let syms = null;
  let litFreq = null;
  let distFreq = null;
  for (let iter = 0; iter < GLOBAL_ITERATIONS; iter++) {
    const parse = parseBlock(raw, 0, n, matches, costs.litCost, costs.lenCost, costs.distCost);
    const got = parseSymbols(raw, 0, n, parse);
    syms = got.syms;
    litFreq = got.litFreq;
    distFreq = got.distFreq;
    costs = entropyCosts(litFreq, distFreq);
  }
  const offsets = chooseCuts(raw, syms);
  const writer = new BitWriter();
  for (let b = 0; b + 1 < offsets.length; b++) {
    const start = offsets[b];
    const end = offsets[b + 1];
    let blockCosts = costs;
    let blockSyms = null;
    let litLen = FIXED_LIT;
    let distLen = FIXED_DIST;
    for (let iter = 0; iter < BLOCK_ITERATIONS; iter++) {
      const parse = parseBlock(raw, start, end, matches, blockCosts.litCost, blockCosts.lenCost, blockCosts.distCost);
      const got = parseSymbols(raw, start, end, parse);
      blockSyms = got.syms;
      litLen = huffmanLengths(got.litFreq, 15);
      distLen = huffmanLengths(got.distFreq, 15);
      if (distLen.every((l) => l === 0)) distLen[0] = 1;
      blockCosts = entropyCosts(got.litFreq, got.distFreq);
    }
    emitBlock(writer, blockSyms, litLen, distLen, end === n);
  }
  const body = writer.finish();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(raw));
  return out;
}


// --------------------------------------------------------------------- forms
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba, width, height) {
  const n = width * height;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  // tRNS key candidates: one RGB (or grey) value seen only at alpha 0.
  let keyRgb = -1;
  let keyOk = true;
  let keyGrey = -1;
  let keyGreyOk = true;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
    if (keyOk) {
      if (a !== 0 && a !== 255) keyOk = false;
      else if (a === 0) {
        const v = (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
        if (keyRgb === -1) keyRgb = v;
        else if (keyRgb !== v) keyOk = false;
      }
    }
    if (keyGreyOk) {
      if (a !== 0 && a !== 255) keyGreyOk = false;
      else if (a === 0) {
        if (keyGrey === -1) keyGrey = rgba[d];
        else if (keyGrey !== rgba[d]) keyGreyOk = false;
      }
    }
  }
  if (keyOk && keyRgb !== -1) {
    for (let d = 0; d < rgba.length; d += 4) {
      if (rgba[d + 3] === 255 && ((rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2]) === keyRgb) {
        keyOk = false;
        break;
      }
    }
  }
  if (keyGreyOk && keyGrey !== -1) {
    for (let d = 0; d < rgba.length; d += 4) {
      if (rgba[d + 3] === 255 && rgba[d] === keyGrey) {
        keyGreyOk = false;
        break;
      }
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { r: b[0], g: b[1], b: b[2], a: b[3], word: c, count: counts.get(c) };
    });
  }
  return {
    opaque,
    grey,
    colours,
    keyRgb: keyOk && keyRgb !== -1 ? keyRgb : null,
    keyGrey: keyGreyOk && keyGrey !== -1 ? keyGrey : null,
  };
}

/** Greedy adjacency ordering: neighbours in the image get close palette indices. */
function adjacencyOrder(rgba, width, height, colours) {
  const C = colours.length;
  const temp = new Map(colours.map((c, i) => [c.word, i]));
  const u32 = wordsOf(rgba);
  const idx = new Uint16Array(width * height);
  for (let i = 0; i < idx.length; i++) idx[i] = temp.get(u32[i]);
  const adj = new Int32Array(C * C);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const a = idx[row + x];
      if (x + 1 < width) {
        const b = idx[row + x + 1];
        if (a !== b) {
          adj[a * C + b]++;
          adj[b * C + a]++;
        }
      }
      if (y + 1 < height) {
        const b = idx[row + width + x];
        if (a !== b) {
          adj[a * C + b]++;
          adj[b * C + a]++;
        }
      }
    }
  }
  const placed = new Uint8Array(C);
  const order = [];
  // Incremental cost parts: for unplaced c, sumAdj[c] and sumAdjPos[c] over placed colours.
  const sumAdj = new Float64Array(C);
  const sumAdjPos = new Float64Array(C);
  let start = 0;
  for (let i = 1; i < C; i++) {
    if (colours[i].count > colours[start].count || (colours[i].count === colours[start].count && colours[i].word < colours[start].word)) start = i;
  }
  for (let step = 0; step < C; step++) {
    let pick = -1;
    if (step === 0) pick = start;
    else {
      let bestCost = Infinity;
      for (let c = 0; c < C; c++) {
        if (placed[c]) continue;
        const cost = step * sumAdj[c] - sumAdjPos[c];
        if (
          cost < bestCost ||
          (cost === bestCost && pick !== -1 && (colours[c].count > colours[pick].count || (colours[c].count === colours[pick].count && colours[c].word < colours[pick].word)))
        ) {
          bestCost = cost;
          pick = c;
        }
      }
    }
    placed[pick] = 1;
    order.push(pick);
    for (let c = 0; c < C; c++) {
      if (placed[c]) continue;
      const w = adj[c * C + pick];
      if (w !== 0) {
        sumAdj[c] += w;
        sumAdjPos[c] += w * step;
      }
    }
  }
  return order.map((i) => colours[i]);
}

function paletteForm(rgba, width, height, colours, orderName) {
  let entries;
  if (orderName === 'adjacency') entries = adjacencyOrder(rgba, width, height, colours);
  else {
    const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
    entries = [...colours].sort((x, y) =>
      orderName === 'luminance' ? lum(x) - lum(y) || x.word - y.word : y.count - x.count || x.word - y.word,
    );
  }
  // Transparent entries first so tRNS stays short; relative order is kept.
  entries = [...entries.filter((c) => c.a !== 255).sort((x, y) => x.a - y.a || x.word - y.word), ...entries.filter((c) => c.a === 255)];
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(width * height);
  for (let i = 0; i < indices.length; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function channelForm(rgba, ct, trns) {
  const n = rgba.length >>> 2;
  if (ct === 6) return { colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null };
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return { colourType: ct, bpp: ch, samples: out, plte: null, trns };
}

function formsOf(rgba, width, height) {
  const { opaque, grey, colours, keyRgb, keyGrey } = analyse(rgba, width, height);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, width, height, colours, 'count'));
    forms.push(paletteForm(rgba, width, height, colours, 'luminance'));
    forms.push(paletteForm(rgba, width, height, colours, 'adjacency'));
    if (!grey) return forms;
  }
  if (grey) {
    if (opaque) forms.push(channelForm(rgba, 0, null));
    else if (keyGrey !== null) forms.push(channelForm(rgba, 0, Uint8Array.of(0, keyGrey)));
    else forms.push(channelForm(rgba, 4, null));
  } else if (opaque) forms.push(channelForm(rgba, 2, null));
  else if (keyRgb !== null) {
    forms.push(channelForm(rgba, 2, Uint8Array.of(0, keyRgb >>> 16, 0, (keyRgb >>> 8) & 0xff, 0, keyRgb & 0xff)));
  } else forms.push(channelForm(rgba, 6, null));
  return forms;
}

// ------------------------------------------------------------------ deflating
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL_ZLIB = [
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 9, strategy: constants.Z_RLE },
];

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** Smallest zlib stream for `raw`: tuned zlib settings against the optimal-parse deflater. */
function bestZlib(raw, palette, rowLen, z9stream) {
  let best = z9stream;
  const own = optimalDeflate(raw, rowLen);
  if (own.length < best.length) return own;
  // The optimal parse lost, so it is worth trying zlib's other strategies.
  const settings = palette ? FINAL_ZLIB.slice(1) : FINAL_ZLIB.slice(1, 2);
  for (const opts of settings) {
    const z2 = deflateSync(raw, opts);
    if (z2.length < best.length) best = z2;
  }
  return new Uint8Array(best.buffer, best.byteOffset, best.length);
}

const FILTER_CHOICES = [0, 1, 2, 4, 'entropy'];

/** The smallest exact PNG of the image we can build. */
function squeeze(rgba, width, height) {
  const forms = formsOf(rgba, width, height);
  // Screen every form x filter strategy with a fast zlib pass.
  const screened = [];
  for (const form of forms) {
    for (const choice of FILTER_CHOICES) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const weight = deflateSync(data, SCREEN).length + chunkBytes(form);
      screened.push({ form, choice, data, weight });
    }
  }
  screened.sort((a, b) => a.weight - b.weight);
  // Re-rank the screened leaders with a level-9 pass, then spend the heavy
  // deflater on the winner. The winner's level-9 stream is kept: it is the
  // fallback the optimal parse has to beat.
  const z9 = { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY };
  const leaders = screened.slice(0, 3).map((s) => {
    const stream = deflateSync(s.data, z9);
    return { ...s, stream, z9: stream.length + chunkBytes(s.form) };
  });
  leaders.sort((a, b) => a.z9 - b.z9);
  const win = leaders[0];
  const rowLen = width * win.form.bpp + 1;
  const png = pngOfForm(width, height, win.form, bestZlib(win.data, win.form.colourType === 3, rowLen, win.stream));
  return png;
}

// ----------------------------------------------------------------------- main
for (const id of readdirSync(I).sort()) {
  const input = new Uint8Array(readFileSync(join(I, id, 'image.png')));
  mkdirSync(join(O, id), { recursive: true });
  let answer = input;
  try {
    const image = decodePng(input);
    answer = squeeze(image.rgba, image.width, image.height);
  } catch {
    answer = input;
  }
  writeFileSync(join(O, id, 'image.png'), answer);
}
