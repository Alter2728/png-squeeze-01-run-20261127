// PNG squeeze: re-encode each screenshot as the smallest exact PNG we can find.
//
// Pipeline per instance (all lossless, every RGBA pixel preserved exactly):
//   1. Decode the stored PNG to RGBA.
//   2. Build colour forms that hold the image exactly: palette forms
//      (frequency, luminance and adjacency orderings) when at most 256 RGBA
//      colours occur, grey / grey+alpha when every pixel is grey, RGB when
//      opaque (or RGB + tRNS key for a single transparent colour), else RGBA.
//      Very large images keep fewer forms (see squeeze).
//   3. Screen each form against per-row filter strategies (fixed filters
//      0/1/2/4 and, on small data, a per-row entropy heuristic) with a fast
//      zlib pass. Large data screens fewer strategies at a lower zlib level.
//   4. Re-rank the leaders at zlib level 9, then compress the winner with an
//      optimal-parse deflater (hash-chain matches, iterated shortest-path
//      parsing, dynamic Huffman) and keep whichever stream is smaller.
//      The optimal parse only runs on small filtered data with time to spare.
//   5. Any failure falls back to copying the input PNG, which is itself a
//      valid exact answer; the smaller of input and squeezed output wins.
//
// Time budget: the grader allows 60 s wall on one CPU, so this program keeps
// a strict internal budget measured from process start. Expensive stages
// stop starting after the soft deadline, each image gets a fair share of the
// remaining soft time as its own deadline, and after the hard deadline the
// remaining inputs are copied verbatim. Every instance therefore always
// produces a valid exact output well inside the limit.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const START_MS = Date.now();
// Stop starting expensive stages (extra screening combos, extra leaders,
// optimal parse, extra zlib strategies) after ~38 s elapsed.
const SOFT_DEADLINE_MS = START_MS + 38000;
// After ~50 s, copy remaining inputs verbatim so the run always finishes
// with a valid exact answer for every instance, well under the 60 s limit.
const HARD_DEADLINE_MS = START_MS + 50000;
const nowMs = () => Date.now();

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

// ------------------------------------------------------- optimal-parse deflate
// A small zopfli-style deflater: hash-chain match finding, then iterated
// shortest-path parsing under entropy costs re-derived from each parse, with
// a dynamic (or fixed, when smaller) Huffman table. It only runs on small
// filtered data (see OPTIMAL_MAX_RAW) and aborts to the zlib stream when its
// deadline passes, so it can never put the run over time.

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

/** Huffman code lengths for `freq`, limited to maxLen bits. Deterministic. */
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
 * Match options per position from a 3-byte hash chain: oOff[i]..oOff[i+1]
 * indexes packed options (dist << 9 | len), Pareto-filtered so no kept
 * option is both shorter and farther than another.
 */
function findMatches(raw, deadlineMs) {
  const n = raw.length;
  const oOff = new Int32Array(n + 1);
  const packed = [];
  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const hash3 = (i) => ((raw[i] << 10) ^ (raw[i + 1] << 5) ^ raw[i + 2]) & 0xffff;
  const measure = (i, cand, cap) => {
    let len = 0;
    while (len < cap && raw[cand + len] === raw[i + len]) len++;
    return len;
  };
  for (let i = 0; i < n; i++) {
    if ((i & 8191) === 0 && i > 0 && Date.now() > deadlineMs) throw new Error('time-budget');
    oOff[i] = packed.length;
    if (i + 2 >= n) continue;
    const cap = Math.min(258, n - i);
    const opts = [];
    let bestLen = 0;
    const h = hash3(i);
    for (let cand = head[h], chain = 0; cand >= 0 && i - cand <= 32768 && chain < 192; cand = prev[cand], chain++) {
      if (bestLen > 0 && raw[cand + bestLen] !== raw[i + bestLen]) continue;
      const len = measure(i, cand, cap);
      if (len >= 3 && len > bestLen) {
        bestLen = len;
        opts.push(((i - cand) << 9) | len);
        if (len >= 258) break;
        if (bestLen >= 64) chain = Math.max(chain, 160);
      }
    }
    // Pareto-keep: drop any option another option dominates (longer-or-equal
    // length at a smaller-or-equal distance).
    for (const p of opts) {
      const len = p & 511;
      const dist = p >>> 9;
      let dominated = false;
      for (let k = packed.length - 1; k >= oOff[i]; k--) {
        const qLen = packed[k] & 511;
        const qDist = packed[k] >>> 9;
        if (qLen >= len && qDist <= dist) {
          dominated = true;
          break;
        }
      }
      if (!dominated) packed.push(p);
    }
    prev[i] = head[h];
    head[h] = i;
  }
  oOff[n] = packed.length;
  return { oOff, packed: Uint32Array.from(packed) };
}

/** Shortest-path parse of raw under the given symbol costs. */
function parseAll(raw, matches, litCost, lenCost, distCost, deadlineMs) {
  const n = raw.length;
  const cost = new Float64Array(n + 1);
  const choiceLen = new Uint16Array(n);
  const choiceDist = new Uint16Array(n);
  const { oOff, packed } = matches;
  for (let i = n - 1; i >= 0; i--) {
    if ((i & 8191) === 0 && Date.now() > deadlineMs) throw new Error('time-budget');
    let best = litCost[raw[i]] + cost[i + 1];
    let bl = 0;
    let bd = 0;
    for (let k = oOff[i]; k < oOff[i + 1]; k++) {
      const p = packed[k];
      const dist = p >>> 9;
      const dc = distCost[dist];
      let maxL = p & 511;
      if (maxL > n - i) maxL = n - i;
      const upto = maxL < 16 ? maxL : 16;
      for (let l = 3; l <= upto; l++) {
        const c = lenCost[l] + dc + cost[i + l];
        if (c < best) {
          best = c;
          bl = l;
          bd = dist;
        }
      }
      if (maxL > 16) {
        for (const l of LEN_TAIL) {
          if (l > maxL) break;
          const c = lenCost[l] + dc + cost[i + l];
          if (c < best) {
            best = c;
            bl = l;
            bd = dist;
          }
        }
      }
    }
    cost[i] = best;
    choiceLen[i] = bl;
    choiceDist[i] = bd;
  }
  return { choiceLen, choiceDist };
}

/** Symbol frequencies of a parse, plus the parse as a symbol list for emission. */
function parseSymbols(raw, parse) {
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(30);
  const syms = [];
  let i = 0;
  while (i < raw.length) {
    const l = parse.choiceLen[i];
    if (l === 0) {
      litFreq[raw[i]]++;
      syms.push(0, raw[i], 0);
      i++;
    } else {
      const d = parse.choiceDist[i];
      litFreq[257 + LEN_SYM[l]]++;
      distFreq[DIST_SYM[d]]++;
      syms.push(1, l, d);
      i += l;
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

/** Entropy costs from symbol frequencies: a symbol's cost is -log2 of its share. */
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
  const distSymCost = new Float64Array(30);
  for (let i = 0; i < 30; i++) distSymCost[i] = distFreq[i] > 0 ? Math.log2(totalDist / distFreq[i]) : Math.log2(totalDist) + 4;
  const distCost = new Float64Array(32769);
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

/** RLE-encode a code-length sequence into [symbol, extraValue, extraBits] triples. */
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

/** A complete zlib stream for `raw` from the optimal-parse deflater, or null if the time budget runs out. */
function optimalDeflate(raw, deadlineMs) {
  let matches;
  try {
    matches = findMatches(raw, deadlineMs);
  } catch {
    return null;
  }
  let costs = costsOf(FIXED_LIT, FIXED_DIST);
  let got = null;
  try {
    for (let iter = 0; iter < 3; iter++) {
      if (Date.now() > deadlineMs) return null;
      const parse = parseAll(raw, matches, costs.litCost, costs.lenCost, costs.distCost, deadlineMs);
      got = parseSymbols(raw, parse);
      costs = entropyCosts(got.litFreq, got.distFreq);
    }
  } catch {
    return null;
  }
  const litLen = huffmanLengths(got.litFreq, 15);
  const distLen = huffmanLengths(got.distFreq, 15);
  if (distLen.every((l) => l === 0)) distLen[0] = 1;
  const header = dynamicHeader(litLen, distLen);
  const dynBits = 3 + header.bits + symbolBits(got.syms, litLen, distLen);
  const fixedBits = 3 + symbolBits(got.syms, FIXED_LIT, FIXED_DIST);
  const writer = new BitWriter();
  writer.bits(1, 1);
  if (fixedBits <= dynBits) {
    writer.bits(1, 2);
    emitSymbols(writer, got.syms, canonicalCodes(FIXED_LIT), FIXED_LIT, canonicalCodes(FIXED_DIST), FIXED_DIST);
  } else {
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
    emitSymbols(writer, got.syms, canonicalCodes(litLen), litLen, canonicalCodes(distLen), distLen);
  }
  const body = writer.finish();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(raw));
  return out;
}

// ------------------------------------------------------------------ deflating
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const SCREEN_FAST = { level: 1, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL_ZLIB = [
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 9, strategy: constants.Z_RLE },
];

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// The optimal-parse deflater only runs on small filtered data with real
// time to spare; larger raws stay with native zlib. Its internal deadline
// aborts the match search and parses, keeping the zlib stream instead.
const OPTIMAL_MAX_RAW = 120000;
const OPTIMAL_MIN_SLACK_MS = 6000;

/** Smallest zlib stream for `raw`: tuned zlib settings against the optimal-parse deflater. */
function bestZlib(raw, palette, z9stream, deadlineMs) {
  let best = z9stream;
  const slack = deadlineMs - nowMs();
  if (raw.length <= OPTIMAL_MAX_RAW && slack > OPTIMAL_MIN_SLACK_MS && nowMs() < SOFT_DEADLINE_MS) {
    const ownDeadline = Math.min(deadlineMs, nowMs() + Math.max(2000, slack - 2000));
    const own = optimalDeflate(raw, ownDeadline);
    if (own !== null && own.length < best.length) return own;
  }
  // Try zlib's other strategies (and the memLevel-8 hash table, which
  // occasionally beats memLevel 9) while this image still has time left.
  if (nowMs() < deadlineMs) {
    const mem8 = { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
    const settings = palette ? [...FINAL_ZLIB.slice(1), mem8] : [FINAL_ZLIB[1], mem8];
    for (const opts of settings) {
      if (nowMs() > deadlineMs) break;
      const z2 = deflateSync(raw, opts);
      if (z2.length < best.length) best = z2;
    }
  }
  return new Uint8Array(best.buffer, best.byteOffset, best.length);
}

const FILTER_CHOICES = [0, 1, 2, 4, 'entropy'];

/** Filter strategies worth screening for this raw size; entropy (5 trials per row) only on smaller data. */
function filterChoicesFor(rawLen) {
  if (rawLen > 4000000) return [1, 2, 4];
  if (rawLen > 1000000) return [0, 1, 2, 4];
  return FILTER_CHOICES;
}

/** The smallest exact PNG of the image we can build within this image's deadline. */
function squeeze(rgba, width, height, deadlineMs) {
  const pixels = width * height;
  let forms = formsOf(rgba, width, height);
  // Cap the form count on large images: extra palette orderings rarely win
  // by enough to justify multiplying the screening cost.
  if (pixels > 1500000 && forms.length > 2) forms = [forms[0], forms[forms.length - 1]];
  if (pixels > 4000000 && forms.length > 1) forms = [forms[0]];
  // Screen form x filter strategy with a fast zlib pass. Screened buffers
  // are only retained for small raws; larger ones are recomputed for the
  // leaders so peak memory stays bounded on multi-megapixel inputs.
  const screened = [];
  for (const form of forms) {
    const rawLen = height * (width * form.bpp + 1);
    // Level-6 screening ranks candidates far more faithfully than level 1
    // (which can bury the Paeth combo that wins at level 9); only very
    // large raws fall back to the fast pass.
    const screenOpts = rawLen > 4000000 ? SCREEN_FAST : SCREEN;
    for (const choice of filterChoicesFor(rawLen)) {
      if (screened.length > 0 && nowMs() > deadlineMs) break;
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const weight = deflateSync(data, screenOpts).length + chunkBytes(form);
      screened.push({ form, choice, data: rawLen <= 1000000 ? data : null, weight });
    }
    if (screened.length > 0 && nowMs() > deadlineMs) break;
  }
  if (screened.length === 0) {
    // No time even to screen: one quick exact encode of the first form.
    const form = forms[0];
    const data = filtered(form.samples, width, height, form.bpp, 4);
    return pngOfForm(width, height, form, deflateSync(data, SCREEN));
  }
  screened.sort((a, b) => a.weight - b.weight);
  // Re-rank the screened leaders with a level-9 pass (level 6 on very large
  // raws), then spend the heavy deflater on the winner. The winner's stream
  // is kept: it is the fallback the optimal parse has to beat.
  const leaderCount = pixels > 1500000 ? 2 : 4;
  const leaders = [];
  for (const s of screened.slice(0, leaderCount)) {
    if (leaders.length > 0 && nowMs() > deadlineMs) break;
    const data = s.data !== null ? s.data : filtered(s.form.samples, width, height, s.form.bpp, s.choice);
    const rawLen = data.length;
    const finalOpts =
      rawLen > 6000000
        ? { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY }
        : { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY };
    const stream = deflateSync(data, finalOpts);
    leaders.push({ form: s.form, choice: s.choice, data, stream, z9: stream.length + chunkBytes(s.form) });
  }
  leaders.sort((a, b) => a.z9 - b.z9);
  const win = leaders[0];
  const png = pngOfForm(width, height, win.form, bestZlib(win.data, win.form.colourType === 3, win.stream, deadlineMs));
  return png;
}

// ----------------------------------------------------------------------- main
const ids = readdirSync(I).sort();
for (let idx = 0; idx < ids.length; idx++) {
  const id = ids[idx];
  let input = null;
  try {
    input = new Uint8Array(readFileSync(join(I, id, 'image.png')));
    mkdirSync(join(O, id), { recursive: true });
    let answer = input;
    if (nowMs() < HARD_DEADLINE_MS) {
      // Fair share of the remaining soft time for this image.
      const remainingImages = ids.length - idx;
      const softLeft = Math.max(0, SOFT_DEADLINE_MS - nowMs());
      const perImage = Math.floor(softLeft / remainingImages);
      const deadlineMs = Math.min(HARD_DEADLINE_MS, nowMs() + Math.max(1500, perImage));
      try {
        const image = decodePng(input);
        const squeezed = squeeze(image.rgba, image.width, image.height, deadlineMs);
        // Copying the input is a valid exact answer, so never ship larger.
        if (squeezed.length < input.length) answer = squeezed;
      } catch {
        answer = input;
      }
    }
    writeFileSync(join(O, id, 'image.png'), answer);
  } catch {
    // Never fail the whole run for one instance: copy the input if we have it.
    try {
      if (input !== null) {
        mkdirSync(join(O, id), { recursive: true });
        writeFileSync(join(O, id, 'image.png'), input);
      }
    } catch {}
  }
}
