// PNG squeeze entry: optimal-parsing DEFLATE encoder (zopfli-style, lite).
// Written from scratch in-session for this entry. Pure Node stdlib, no deps.
// Input: raw bytes to compress. Output: a raw DEFLATE stream (no zlib wrapper).
// Deterministic: every decision is a pure function of the input bytes.

// ---- DEFLATE tables -------------------------------------------------------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// length code index for a match length (0..258 -> 0..28)
function lenCodeOf(len: number): number {
  if (len >= 258) return 28;
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
function distCodeOf(dist: number): number {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}
// fixed Huffman lengths (RFC 1951)
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

// ---- bit writer -----------------------------------------------------------
// Bits are appended LSB-first into a growing byte array; `bitpos` counts them.
// Snapshots let a block try two encodings and keep the shorter.
class BitWriter {
  bytes: number[] = [];
  bitpos = 0;
  writeBits(value: number, count: number): void {
    let v = value & (count === 32 ? 0xffffffff : (1 << count) - 1);
    let c = count;
    while (c > 0) {
      const byteIdx = this.bitpos >> 3;
      const bitIdx = this.bitpos & 7;
      if (byteIdx === this.bytes.length) this.bytes.push(0);
      const take = Math.min(8 - bitIdx, c);
      this.bytes[byteIdx] |= (v & ((1 << take) - 1)) << bitIdx;
      v >>>= take;
      c -= take;
      this.bitpos += take;
    }
  }
  // write a Huffman code, MSB first (codes are stored reversed below)
  writeCode(code: number, len: number): void {
    // code is stored bit-reversed (LSB-first order); emit len bits LSB first
    this.writeBits(code, len);
  }
  alignByte(): void {
    this.bitpos = (this.bitpos + 7) & ~7;
    while (this.bytes.length < (this.bitpos >> 3)) this.bytes.push(0);
  }
  // Append whole bytes; only valid at a byte boundary (after alignByte).
  writeBytes(data: Uint8Array): void {
    for (let i = 0; i < data.length; i++) this.bytes.push(data[i]);
    this.bitpos += data.length * 8;
  }
  snapshot(): { bytes: number; bitpos: number } {
    return { bytes: this.bytes.length, bitpos: this.bitpos };
  }
  restore(s: { bytes: number; bitpos: number }): void {
    this.bytes.length = s.bytes;
    this.bitpos = s.bitpos;
    // Clear the bits above the snapshot point in the last partial byte:
    // later writes OR into it, so stale bits would corrupt the stream.
    const bitIdx = s.bitpos & 7;
    if (bitIdx !== 0 && s.bytes > 0) {
      this.bytes[s.bytes - 1] &= (1 << bitIdx) - 1;
    }
  }
  finish(): Uint8Array {
    this.alignByte();
    return Uint8Array.from(this.bytes);
  }
  get bitLength(): number { return this.bitpos; }
}

// ---- Huffman lengths ------------------------------------------------------
// Build code lengths from frequencies, capped at maxBits. Returns Uint8Array.
// A Huffman tree built from any frequencies is a complete prefix code, so to
// cap the depth we flatten the frequencies (add a growing constant to every
// nonzero one) and rebuild, instead of patching lengths after the fact: a
// patched tree can come out incomplete, which inflate rejects.
function huffmanLengths(freqs: Uint32Array): Uint8Array {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  // Two-queue Huffman: leaves sorted by frequency, internal nodes created in
  // non-decreasing frequency order, so both queues stay sorted (O(n)).
  type Node = { freq: number; sym: number; left: Node | null; right: Node | null };
  syms.sort((a, b) => freqs[a] - freqs[b] || a - b);
  const leaves: Node[] = syms.map((s) => ({ freq: freqs[s], sym: s, left: null, right: null }));
  const internal: Node[] = [];
  let li = 0, ii = 0;
  const takeSmallest = (): Node => {
    if (ii >= internal.length) return leaves[li++];
    if (li >= leaves.length) return internal[ii++];
    if (leaves[li].freq <= internal[ii].freq) return leaves[li++];
    return internal[ii++];
  };
  let root: Node = leaves[0];
  for (let k = 0; k < syms.length - 1; k++) {
    const a = takeSmallest();
    const b = takeSmallest();
    root = { freq: a.freq + b.freq, sym: -1, left: a, right: b };
    internal.push(root);
  }
  const assign = (nd: Node, depth: number): void => {
    if (nd.left === null) { lengths[nd.sym] = depth; return; }
    assign(nd.left, depth + 1);
    assign(nd.right!, depth + 1);
  };
  assign(root, 0);
  return lengths;
}

function buildLengths(freqs: Uint32Array, maxBits: number): Uint8Array {
  let lengths = huffmanLengths(freqs);
  let maxLen = 0;
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  if (maxLen <= maxBits) return lengths;
  // Flatten the distribution until the tree is shallow enough.
  let add = 1;
  for (let attempt = 0; attempt < 24; attempt++) {
    const f2 = new Uint32Array(freqs.length);
    for (let i = 0; i < freqs.length; i++) f2[i] = freqs[i] > 0 ? freqs[i] + add : 0;
    lengths = huffmanLengths(f2);
    maxLen = 0;
    for (let i = 0; i < lengths.length; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
    if (maxLen <= maxBits) return lengths;
    add *= 2;
  }
  // Fallback: balanced complete code (shortest lengths to the most frequent).
  const syms: number[] = [];
  for (let i = 0; i < freqs.length; i++) if (freqs[i] > 0) syms.push(i);
  syms.sort((a, b) => freqs[b] - freqs[a] || a - b);
  const L = Math.max(1, Math.ceil(Math.log2(syms.length)));
  const short = (1 << L) - syms.length;
  lengths.fill(0);
  for (let i = 0; i < syms.length; i++) lengths[syms[i]] = i < short ? L - 1 : L;
  return lengths;
}

// Canonical codes from lengths: returns {codes, lengths} with codes bit-reversed
// (LSB-first) as DEFLATE writes them.
function canonicalCodes(lengths: Uint8Array): Uint32Array {
  const n = lengths.length;
  const codes = new Uint32Array(n);
  const blCount = new Uint32Array(16);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  const nextCode = new Uint32Array(16);
  let code = 0;
  for (let b = 1; b <= 15; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len === 0) continue;
    const c = nextCode[len]++;
    // reverse `len` bits
    let rev = 0;
    for (let k = 0; k < len; k++) rev = (rev << 1) | ((c >> k) & 1);
    codes[i] = rev;
  }
  return codes;
}

// ---- match finding --------------------------------------------------------
// Settings for the optimal-parse encoder. Large inputs use the cheap set:
// the work is O(n) either way, so the wall budget is spent where the gain
// per byte is highest. Both are pure functions of the input (deterministic).
export interface DeflateOpts { maxChain: number; parses: number }
export const DEFLATE_FULL: DeflateOpts = { maxChain: 32, parses: 3 };
export const DEFLATE_CHEAP: DeflateOpts = { maxChain: 32, parses: 1 };

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH3_BITS = 14;
const HASH3_SIZE = 1 << HASH3_BITS;
const GOOD_LEN = 32;

// For each position, the best match (len, dist) overall, best with dist <= 2048,
// and best with dist <= 256 (a very close match can beat a longer far one:
// distance codes are much cheaper close in, so the DP needs the tradeoff
// visible as separate candidates, not just the single longest match).
// Fills bestLen/bestDist (Int32Array) for positions 0..n-1 (len 0 = no match).
function findMatches(data: Uint8Array, u32: Uint32Array, bestLen: Int32Array, bestDist: Int32Array, bestLenClose: Int32Array, bestDistClose: Int32Array, bestLenNear: Int32Array, bestDistNear: Int32Array, maxChain: number): void {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  // Separate 3-byte hash table. v6 put 3-byte sequences into the SAME table
  // as the 5-byte hash, so the 32-chain budget was spent on 3-byte-only
  // collisions before reaching the long matches, and it scored worse. Here
  // the 3-byte table is independent and is consulted ONLY when the 5-byte
  // search found no match of length >= 5, so it can never displace or clog
  // a long match; it only fills positions that would otherwise be literals.
  const head3 = new Int32Array(HASH3_SIZE).fill(-1);
  const prev3 = new Int32Array(n).fill(-1);
  const maxDist = 32768;
  // A 5-byte hash keeps chains short (fewer false candidates). Short
  // length-3/4 matches exist, but on the filtered data that wins here the
  // long matches dominate; a 3-byte hash clogged the chains and scored worse
  // on the practice set (and cost more time). The f0/unfiltered case is
  // covered by taking min(mine, zlib-9) instead.
  const hashAt = (p: number): number => {
    const v = (data[p] << 24) ^ (data[p + 1] << 16) ^ (data[p + 2] << 8) ^ data[p + 3] ^ (data[p + 4] * 0x9e37);
    return (Math.imul(v, 2654435761) >>> 17) & (HASH_SIZE - 1);
  };
  const hash3At = (p: number): number => {
    const v = (data[p] << 16) ^ (data[p + 1] << 8) ^ data[p + 2];
    return (Math.imul(v, 2654435761) >>> (32 - HASH3_BITS)) & (HASH3_SIZE - 1);
  };
  // match length between positions a and b, capped; word-at-a-time via u32 view
  // (u32 is a Uint32Array over the same bytes, little-endian).
  const matchLen = (a: number, b: number, cap: number): number => {
    let len = 0;
    const maxLen = Math.min(cap, n - b);
    // Word-at-a-time compare is only valid when both positions share alignment.
    const wordOk = ((b - a) & 3) === 0;
    while (len < maxLen && (a + len) % 4 !== 0) {
      if (data[a + len] !== data[b + len]) return len;
      len++;
    }
    if (wordOk) {
      let wa = (a + len) >>> 2, wb = (b + len) >>> 2;
      while (len + 4 <= maxLen && u32[wa] === u32[wb]) { len += 4; wa++; wb++; }
    }
    while (len < maxLen && data[a + len] === data[b + len]) len++;
    return len;
  };
  for (let i = 0; i + 4 < n; i++) {
    const h = hashAt(i);
    let cand = head[h];
    prev[i] = cand;
    head[h] = i;
    // Always insert into the 3-byte table (cheap O(1)); it is only read
    // when the 5-byte search comes up short (below).
    if (i + 2 < n) {
      const h3 = hash3At(i);
      prev3[i] = head3[h3];
      head3[h3] = i;
    }
    let best = 0, bestD = 0, bestC = 0, bestDC = 0, bestN = 0, bestDN = 0;
    let chain = maxChain;
    const limit = i - maxDist;
    let c = cand;
    while (c >= 0 && c > limit && chain-- > 0) {
      const dist = i - c;
      // quick reject on first 3 bytes already implied by hash; check 4th byte fast
      const l = matchLen(c, i, 258);
      // Once a good match is found, only a few more candidates can beat it:
      // cutting the chain here (zopfli-style) is what keeps the encoder
      // inside the wall budget; the parse loses almost nothing (practice:
      // +272 bytes over 8 instances) because long matches dominate.
      if (l > best && l >= 3) { best = l; bestD = dist; if (l >= GOOD_LEN) chain = Math.min(chain, 4); if (l >= 258) break; }
      if (dist <= 2048 && l > bestC && l >= 3) { bestC = l; bestDC = dist; }
      if (dist <= 256 && l > bestN && l >= 3) { bestN = l; bestDN = dist; }
      c = prev[c];
    }
    // Short-match fallback: only when the 5-byte search found nothing of
    // length >= 5. Walk a few 3-byte-chain candidates (most recent first,
    // so the closest match wins ties) and take the best len-3/4 match. The
    // DP's cost model still decides match-vs-literals, so a short match is
    // only used when it actually saves bits.
    if (best < 5 && i + 2 < n) {
      let c3 = head3[hash3At(i)];
      // head3[i] is i itself (inserted above); start from its predecessor.
      c3 = prev3[i];
      let chain3 = 8;
      const limit3 = i - maxDist;
      while (c3 >= 0 && c3 > limit3 && chain3-- > 0) {
        const dist = i - c3;
        const l = matchLen(c3, i, 258);
        if (l >= 3 && (l > best || (l === best && dist < bestD))) { best = l; bestD = dist; }
        if (dist <= 2048 && l >= 3 && (l > bestC || (l === bestC && dist < bestDC))) { bestC = l; bestDC = dist; }
        if (dist <= 256 && l >= 3 && (l > bestN || (l === bestN && dist < bestDN))) { bestN = l; bestDN = dist; }
        c3 = prev3[c3];
      }
    }
    bestLen[i] = best; bestDist[i] = bestD;
    bestLenClose[i] = bestC; bestDistClose[i] = bestDC;
    bestLenNear[i] = bestN; bestDistNear[i] = bestDN;
  }
}

// ---- optimal parse --------------------------------------------------------
// One DP pass over a block. litCost[0..285] and distCost[0..29] are bit costs
// (x16 fixed point to stay in integers). Returns token arrays.
function optimalParse(data: Uint8Array, bestLen: Int32Array, bestDist: Int32Array, bestLenClose: Int32Array, bestDistClose: Int32Array, bestLenNear: Int32Array, bestDistNear: Int32Array, litCost: Int32Array, distCost: Int32Array): { isMatch: Uint8Array; tokLen: Int32Array; tokDist: Int32Array; count: number } {
  const n = data.length;
  const INF = 1 << 30;
  const cost = new Int32Array(n + 1).fill(INF);
  const choiceLen = new Int32Array(n + 1); // 0 = literal, else match length
  const choiceDist = new Int32Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === INF) continue;
    // literal
    const lc = ci + litCost[data[i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; choiceLen[i + 1] = 0; }
    // matches: overall best, close best (<=2048), near best (<=256)
    for (let m = 0; m < 3; m++) {
      const bl = m === 0 ? bestLen[i] : m === 1 ? bestLenClose[i] : bestLenNear[i];
      const bd = m === 0 ? bestDist[i] : m === 1 ? bestDistClose[i] : bestDistNear[i];
      if (bl < 3 || bd === 0) continue;
      const dc = distCost[distCodeOf(bd)];
      const dextra = DIST_EXTRA[distCodeOf(bd)] * 16;
      const topCode = lenCodeOf(bl);
      for (let k = 0; k <= topCode; k++) {
        const len = Math.min(bl, LEN_BASE[k] + (LEN_EXTRA[k] === 0 ? 0 : (1 << LEN_EXTRA[k]) - 1));
        if (len < 3) continue;
        // A match costs: length-code bits + length extra bits + distance-code
        // bits + distance extra bits. (Forgetting the extra bits makes the
        // DP over-value long/far matches and pick a suboptimal parse.)
        const nc = ci + litCost[257 + k] + LEN_EXTRA[k] * 16 + dc + dextra;
        const j = i + len;
        if (nc < cost[j]) { cost[j] = nc; choiceLen[j] = len; choiceDist[j] = bd; }
      }
    }
  }
  // Reconstruct tokens backwards.
  const isMatch: number[] = [];
  const tokLen: number[] = [];
  const tokDist: number[] = [];
  let j = n;
  while (j > 0) {
    const l = choiceLen[j];
    if (l === 0) { isMatch.push(0); tokLen.push(data[j - 1]); tokDist.push(0); j -= 1; }
    else { isMatch.push(1); tokLen.push(l); tokDist.push(choiceDist[j]); j -= l; }
  }
  isMatch.reverse(); tokLen.reverse(); tokDist.reverse();
  return { isMatch: Uint8Array.from(isMatch), tokLen: Int32Array.from(tokLen), tokDist: Int32Array.from(tokDist), count: isMatch.length };
}

// ---- block emission -------------------------------------------------------
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function emitTokens(w: BitWriter, tokens: { isMatch: Uint8Array; tokLen: Int32Array; tokDist: Int32Array; count: number }, litCodes: Uint32Array, litLens: Uint8Array, distCodes: Uint32Array, distLens: Uint8Array): void {
  for (let t = 0; t < tokens.count; t++) {
    if (tokens.isMatch[t] === 0) {
      const s = tokens.tokLen[t];
      w.writeCode(litCodes[s], litLens[s]);
    } else {
      const len = tokens.tokLen[t];
      const dist = tokens.tokDist[t];
      const lc = lenCodeOf(len);
      const sym = 257 + lc;
      w.writeCode(litCodes[sym], litLens[sym]);
      const extra = LEN_EXTRA[lc];
      if (extra > 0) w.writeBits(len - LEN_BASE[lc], extra);
      const dc = distCodeOf(dist);
      w.writeCode(distCodes[dc], distLens[dc]);
      const dextra = DIST_EXTRA[dc];
      if (dextra > 0) w.writeBits(dist - DIST_BASE[dc], dextra);
    }
  }
  w.writeCode(litCodes[256], litLens[256]); // end of block
}

// Encode one block (<= ~128KB) as a single deflate block. Returns the raw bits.
function encodeBlock(data: Uint8Array, isLast: boolean, w: BitWriter, opts: DeflateOpts): void {
  const n = data.length;
  // Aligned u32 view for fast matching.
  let buf = data;
  if (data.byteOffset % 4 !== 0) { buf = new Uint8Array(data); }
  const u32 = new Uint32Array(buf.buffer, buf.byteOffset, buf.length >>> 2);
  const bestLen = new Int32Array(n);
  const bestDist = new Int32Array(n);
  const bestLenClose = new Int32Array(n);
  const bestDistClose = new Int32Array(n);
  const bestLenNear = new Int32Array(n);
  const bestDistNear = new Int32Array(n);
  findMatches(buf, u32, bestLen, bestDist, bestLenClose, bestDistClose, bestLenNear, bestDistNear, opts.maxChain);

  // Iteration 1: fixed-Huffman costs (x16).
  const litCost = new Int32Array(286);
  const distCost = new Int32Array(30);
  const toCost = (lens: Uint8Array): Int32Array => {
    const c = new Int32Array(lens.length);
    for (let i = 0; i < lens.length; i++) c[i] = (lens[i] === 0 ? 15 : lens[i]) * 16;
    return c;
  };
  let lc = toCost(FIXED_LIT_LEN);
  let dc = toCost(FIXED_DIST_LEN);
  let tokens = optimalParse(buf, bestLen, bestDist, bestLenClose, bestDistClose, bestLenNear, bestDistNear, lc, dc);
  // Rebuild Huffman from the parse, re-parse with real costs (opts.parses - 1
  // further rounds; parses == 1 keeps the fixed-cost parse).
  for (let iter = 0; iter < opts.parses - 1; iter++) {
    const litFreq = new Uint32Array(286);
    const distFreq = new Uint32Array(30);
    for (let t = 0; t < tokens.count; t++) {
      if (tokens.isMatch[t] === 0) litFreq[tokens.tokLen[t]]++;
      else {
        litFreq[257 + lenCodeOf(tokens.tokLen[t])]++;
        distFreq[distCodeOf(tokens.tokDist[t])]++;
      }
    }
    litFreq[256] = 1;
    const litLens = buildLengths(litFreq, 15);
    const distLens = buildLengths(distFreq, 15);
    lc = toCost(litLens);
    dc = toCost(distLens);
    tokens = optimalParse(buf, bestLen, bestDist, bestLenClose, bestDistClose, bestLenNear, bestDistNear, lc, dc);
  }
  // Final tables from the last parse.
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (let t = 0; t < tokens.count; t++) {
    if (tokens.isMatch[t] === 0) litFreq[tokens.tokLen[t]]++;
    else { litFreq[257 + lenCodeOf(tokens.tokLen[t])]++; distFreq[distCodeOf(tokens.tokDist[t])]++; }
  }
  litFreq[256] = 1;
  // A dynamic block needs at least one distance code with a nonzero length.
  let anyDist = false;
  for (let i = 0; i < 30; i++) if (distFreq[i] > 0) { anyDist = true; break; }
  if (!anyDist) distFreq[0] = 1;
  const litLens = buildLengths(litFreq, 15);
  const distLens = buildLengths(distFreq, 15);
  // Trim trailing zero lengths (HLIT/HDIST).
  let hlit = 286; while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  let hdist = 30; while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  // If only one distance code is used, DEFLATE wants at least... (1 is fine).
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);

  // Candidate 1: dynamic Huffman block.
  const writeDynamic = (w: BitWriter): void => {
    w.writeBits(isLast ? 1 : 0, 1);
    w.writeBits(2, 2); // BTYPE = 10 dynamic
    w.writeBits(hlit - 257, 5);
    w.writeBits(hdist - 1, 5);
    w.writeBits(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) w.writeBits(clLens[CL_ORDER[k]], 3);
    for (const it of items) {
      w.writeCode(clCodes[it.sym], clLens[it.sym]);
      if (it.ebits > 0) w.writeBits(it.extra, it.ebits);
    }
    emitTokens(w, tokens, litCodes, litLens, distCodes, distLens);
  };
  const writeFixed = (w: BitWriter): void => {
    w.writeBits(isLast ? 1 : 0, 1);
    w.writeBits(1, 2); // BTYPE = 01 fixed
    const fixLitCodes = canonicalCodes(FIXED_LIT_LEN);
    const fixDistCodes = canonicalCodes(FIXED_DIST_LEN);
    emitTokens(w, tokens, fixLitCodes, FIXED_LIT_LEN, fixDistCodes, FIXED_DIST_LEN);
  };
  // Code-length code: RLE over lit+dist lengths into the CL alphabet.
  const allLens = new Uint8Array(hlit + hdist);
  allLens.set(litLens.subarray(0, hlit), 0);
  allLens.set(distLens.subarray(0, hdist), hlit);
  type CLItem = { sym: number; extra: number; ebits: number };
  const items: CLItem[] = [];
  {
    let i = 0;
    while (i < allLens.length) {
      const v = allLens[i];
      if (v === 0) {
        let run = 0;
        while (i + run < allLens.length && allLens[i + run] === 0 && run < 138) run++;
        while (run >= 11) { const take = Math.min(run, 138); items.push({ sym: 18, extra: take - 11, ebits: 7 }); run -= take; i += take; }
        if (run >= 3) { items.push({ sym: 17, extra: run - 3, ebits: 3 }); i += run; run = 0; }
        while (run > 0) { items.push({ sym: 0, extra: 0, ebits: 0 }); i++; run--; }
      } else {
        items.push({ sym: v, extra: 0, ebits: 0 });
        i++;
        let run = 0;
        while (i + run < allLens.length && allLens[i + run] === v && run < 6) run++;
        while (run >= 3) { const take = Math.min(run, 6); items.push({ sym: 16, extra: take - 3, ebits: 2 }); run -= take; i += take; }
      }
    }
  }
  const clFreq = new Uint32Array(19);
  for (const it of items) clFreq[it.sym]++;
  const clLens = buildLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLens);
  let hclen = 19; while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  const snap = w.snapshot();
  writeDynamic(w);
  const dynBits = w.bitLength - snap.bitpos;
  w.restore(snap);
  writeFixed(w);
  const fixBits = w.bitLength - snap.bitpos;
  if (dynBits <= fixBits) { w.restore(snap); writeDynamic(w); }
  // Candidate 3: stored block (only if it could win).
  const bestBits = Math.min(dynBits, fixBits);
  const storedEstBits = (1 + 5 * Math.ceil(n / 65535) + n) * 8;
  if (storedEstBits < bestBits) {
    const snap2 = w.snapshot();
    w.restore(snap);
    w.writeBits(isLast ? 1 : 0, 1);
    w.writeBits(0, 2);
    w.alignByte();
    let off = 0;
    while (off < n) {
      const chunkLen = Math.min(65535, n - off);
      w.writeBytes(Uint8Array.of(chunkLen & 0xff, (chunkLen >> 8) & 0xff, (~chunkLen) & 0xff, ((~chunkLen) >> 8) & 0xff));
      w.writeBytes(data.subarray(off, off + chunkLen));
      off += chunkLen;
    }
    const storedBits = w.bitLength - snap.bitpos;
    if (storedBits >= bestBits) w.restore(snap2);
  }
}

// Exported for profiling / testing (not part of the entry's public surface).
export { findMatches, optimalParse };
const BLOCK_SIZE = 262144;

export function deflateOptimal(data: Uint8Array): Uint8Array {
  return deflateOptimalBlocks(data, BLOCK_SIZE, DEFLATE_FULL);
}

// Block size is a parameter for experiments; the entry uses BLOCK_SIZE.
export function deflateOptimalBlocks(data: Uint8Array, blockSize: number, opts: DeflateOpts = DEFLATE_FULL): Uint8Array {
  const w = new BitWriter();
  if (data.length === 0) {
    // single empty fixed block
    w.writeBits(1, 1); w.writeBits(1, 2);
    w.writeCode(canonicalCodes(FIXED_LIT_LEN)[256], 7);
    return w.finish();
  }
  // One continuous bitstream: blocks are NOT byte-aligned between each other.
  for (let off = 0; off < data.length; off += blockSize) {
    const end = Math.min(data.length, off + blockSize);
    encodeBlock(data.subarray(off, end), end === data.length, w, opts);
  }
  return w.finish();
}

export function adler32(data: Uint8Array): number {
  let a = 1, b = 0;
  const MOD = 65521;
  for (let i = 0; i < data.length;) {
    const chunk = Math.min(data.length - i, 5552);
    for (let k = 0; k < chunk; k++) { a += data[i + k]; b += a; }
    a %= MOD; b %= MOD;
    i += chunk;
  }
  return ((b << 16) | a) >>> 0;
}

// zlib stream: 0x78 0xDA header + raw deflate + adler32 (matches level-9 header)
export function zlibWrap(raw: Uint8Array, original: Uint8Array): Uint8Array {
  const ad = adler32(original);
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78; out[1] = 0xda;
  out.set(raw, 2);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}
