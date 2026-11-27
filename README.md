# png-squeeze

Lossless PNG squeeze for the make.fun `png-squeeze-01` bounty: given 8 screenshots
(1280x720 RGBA), write the smallest possible lossless PNG for each, within 60 s
for the whole set, using only the Node.js standard library.

## How it works

`main.ts` reads the 8 input PNGs from `MAKEFUN_INPUT_DIR` and writes
`/output/<id>/image.png` to `MAKEFUN_OUTPUT_DIR`. For each image it:

1. Decodes the PNG (`png.ts`: inflate + unfilter, colour types 0/2/3/4/6).
2. Builds candidate forms: palette (count order and luminance order, with
   transparent entries first) when the image has at most 256 colours and is
   not grey; otherwise grey / RGB / RGBA, plus a tRNS transparent-colour key
   when that saves a byte per pixel.
3. Screens every (form, filter) pair with zlib level 6 (level 6 ranks like
   level 9 here; level 1 ranks badly). Filters tried: unfiltered, Sub, Up,
   Average, Paeth, per-row minimum-signed-sum, per-row distinct-pair count,
   and per-row brute force (best of 5 by a short deflate of the row, with the
   preceding 32 KiB as dictionary).
4. Encodes the winner with a self-contained optimal-parsing DEFLATE encoder
   (`deflate.ts`: hash-chain match finder, dynamic-programming optimal parse
   with iterative Huffman cost refinement, dynamic/fixed/stored block choice)
   and with zlib level 9, keeping the smaller of the two.

Everything is deterministic: no wall clock, no randomness. The program runs
in ~47 s locally on the practice set (the grading CPU is faster; the kit's
own scale compressor takes ~3.2 s locally vs ~2 s stated).

## Practice-set score

715,965 / 1,000,000 on the kit practice set (baseline fixed-Paeth: 420,399;
dev-leaderboard top at the time of submission: 705,550).

## Files

- `main.ts` — entry point, form/filter screening, PNG writing.
- `png.ts` — PNG decode/encode, filters, palette analysis.
- `deflate.ts` — optimal-parsing DEFLATE encoder (zopfli-lite).

## License

MIT. See `LICENSE`.
