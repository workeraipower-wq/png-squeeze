// PNG squeeze entry: squeeze 1280x720 screenshots into the smallest PNG.
// Strategy: pick the best colour form (palette / grey / RGB / RGBA / tRNS key),
// the best per-row filters (fixed, min-sum, fewest-pairs, brute force by
// compressed size), then encode the winner with an optimal-parsing DEFLATE
// (own code, zopfli-style) or zlib level 9, whichever is smaller.
// Deterministic: no clock, no randomness; every choice is a pure function
// of the input bytes.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, constants } from 'node:zlib';
import { analyse, buildPng, decodePng, filterRow, paletteForm, samplesOf, signedSum, transparentKey } from './png.ts';
import { deflateOptimal, zlibWrap } from './deflate.ts';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  overhead: number; // PLTE + tRNS chunk bytes in the file
}

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  const chunkBytes = (plte: Uint8Array | null, trns: Uint8Array | null): number =>
    (plte === null ? 0 : 12 + plte.length) + (trns === null ? 0 : 12 + trns.length);
  if (colours !== null && !grey) {
    for (const order of ['count', 'luminance'] as const) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, overhead: chunkBytes(p.plte, p.trns) });
    }
    return forms;
  }
  // Grey images: a palette is never better than grey itself (its luminance
  // order reproduces the grey values, plus the PLTE overhead), so only the
  // channel form is tried. (The scale compressor tries both; the palette
  // cannot win here, so skipping it only saves screening time.)
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct]!;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, overhead: chunkBytes(null, trns) });
  return forms;
}

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

const FILTERS_PALETTE: FilterChoice[] = [0, 'brute'];
const FILTERS_CHANNEL: FilterChoice[] = [0, 'brute'];

// Filter the samples with `choice`; returns the filtered bytes (filter byte
// per row + filtered row). 'brute' picks, per row, the filter whose trial
// compresses smallest with the preceding 32 KiB as dictionary.
function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: FilterChoice): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = new Uint8Array(stride + 1);
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial.subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial.subarray(1));
      else if (choice === 'pairs') {
        stamp++;
        let n = 0;
        const row = trial.subarray(1);
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
        }
        cost = n;
      } else {
        trial[0] = t;
        cost = deflateSync(trial, before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

function squeezeOne(id: string): void {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const { width, height } = image;
  const forms = formsOf(image.rgba);
  // Screen every (form, filter) with zlib level 6 to rank (level 1 ranks
  // badly here: it prefers a luminance palette over the count palette that
  // level 9 and the own deflate both prefer; level 6 ranks like level 9),
  // then take the best and encode it for real.
  const cands: { form: Form; choice: FilterChoice; raw: Uint8Array; rankSize: number }[] = [];
  for (const form of forms) {
    const choices = form.colourType === 3 ? FILTERS_PALETTE : FILTERS_CHANNEL;
    for (const choice of choices) {
      const raw = filtered(form.samples, width, height, form.bpp, choice);
      const rankSize = deflateSync(raw, { level: 6, memLevel: 9 }).length + form.overhead;
      cands.push({ form, choice, raw, rankSize });
    }
  }
  cands.sort((a, b) => a.rankSize - b.rankSize);
  // Encode a candidate with the final encoder: own optimal-parse deflate
  // (adaptive filters only) or zlib level 9, whichever is smaller. Both are
  // deterministic functions of the input. The optimal parse only pays on
  // adaptively filtered data: on a fixed filter the data stays near-raw, and
  // zlib-9 wins there (re-verified 2026-11-28: cheap parse on fixed winners
  // changed no bytes and cost +9.8 s wall, so it stays skipped).
  const encode = (c: { form: Form; choice: FilterChoice; raw: Uint8Array }): { form: Form; idat: Uint8Array } => {
    if (typeof c.choice === 'number') {
      // Fixed filter: zlib-9 wins here, and its memLevel matters more than
      // expected — smaller hash tables (memLevel 5/6) beat memLevel 9 on
      // every instance (e.g. i002: 51,149 vs 52,216). Take the min over
      // {5, 6, 9}; on data where 9 is best it still wins, so this can only
      // help. (Adaptive candidates skip this: the optimal parse beats any
      // zlib-9 there by >1 KB.)
      let best = deflateSync(c.raw, { level: 9, memLevel: 9 });
      for (const ml of [5, 6]) {
        const s = deflateSync(c.raw, { level: 9, memLevel: ml });
        if (s.length < best.length) best = s;
      }
      return { form: c.form, idat: best };
    }
    const mine = zlibWrap(deflateOptimal(c.raw), c.raw);
    const zlib9 = deflateSync(c.raw, { level: 9, memLevel: 9 });
    return { form: c.form, idat: mine.length <= zlib9.length ? mine : zlib9 };
  };
  let best = encode(cands[0]);
  // Challenger re-encode: zlib-6 screening can misrank against the final
  // encoder (an adaptive 2nd candidate can beat a fixed winner once the
  // optimal parse is applied: i008 brute -740 bytes, i006 brute -834 bytes
  // in the 2026-11-29 diagnostics). So if the runner-up is adaptively
  // filtered, non-palette (palette brute never wins: its indices compress
  // best unfiltered) and within 250 rank bytes, encode it for real and
  // keep it if it wins. Only one extra encode per instance, so the wall
  // cost stays bounded.
  if (cands.length > 1) {
    const ch = cands[1];
    if (typeof ch.choice !== 'number' && ch.form.colourType !== 3 && ch.rankSize - cands[0].rankSize <= 250) {
      const chEnc = encode(ch);
      if (chEnc.idat.length < best.idat.length) best = chEnc;
    }
  }
  const { form, idat } = best;
  const png = buildPng(width, height, form.colourType, form.plte, form.trns, idat);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}

for (const id of readdirSync(I).sort()) {
  squeezeOne(id);
}
