# Spec: the pipeline checks images itself (friction item 6)

Date: 2026-12-04. Source: `specs/2026-12-02-step3-cloud-report.md` friction 6. Decision: `decisions.md` 2026-12-04.

## Problem

A cloud build that adds or changes an image always comes back FIX-FIRST. The reviewer reads text and can't see the image, so it won't clear it (live run 2, PR #65: one 180x180 PNG, FIX-FIRST only for that reason). The lead then decoded the PNG by hand. Every image PR costs a manual check and a FIX-FIRST that means nothing.

## Goal

The pipeline screens each image and font itself before the review: the file signature matches the extension, the image size is read, the header fields and the specific lengths the pipeline reads (listed per format below) fit inside the file, and other chunks, segments, tables and payloads are not checked. It is not a full validation (image and font data are not decoded). The reviewer is told, in its trusted instructions, that these files were screened for type and size and that it cannot see them. The PR body shows what was found ("PNG, 180x180, 3.2 KB") so the merge owner doesn't decode anything by hand.

## Out of scope

- No new migration, table or model call. No change to which binaries are let through (`REVIEW_BINARY_EXT`, mode 100644, blob-id proof in `lib/review-diff.ts` stay as they are).
- No image rendering or visual judgement. The check proves only: the file signature matches its extension, image size read, the header fields and the specific lengths the pipeline reads (listed per format below) fit inside the file; other chunks, segments, tables and payloads are not checked. It does not prove the picture is right or the file is fully valid. The owner still looks at it in the PR.
- Out of scope by decision: full structural validation (JPEG scans, PNG palettes, WebP sub-chunks, ICO payload type, WOFF metadata). The PR preview is the visual check.
- Non-cloud QC paths (dashboard PR review, `mc_complete_task`) don't change.

## What already exists (reuse)

| Need | Existing code |
|---|---|
| The binary list | `listBinaries(diff, paths)` → `BinaryNote[]` (`lib/review-diff.ts:176`), called at `lib/cloud-build.ts:1251` |
| Reading a blob, sha-verified | `gh.blob(repo, sha, t)` → `readBlob` (`lib/cloud-build.ts:712`, `lib/github.ts:140`) |
| Blocking a build with a reason | `block(reason, kept)` in `decide()` |
| Disclosure | `binaryLine` (PR body and reviewer appendix), `prBody` (`lib/cloud-build.ts:1087`), `cloud_qc.binaries` (write-once) |
| Reviewer call | `deps.qc(...)` → `runCodexQCCore(..., cloud)` → `REVIEWER_PROMPT` as `system` (`lib/codex-qc.ts:18, 119-121`) |
| Time budget | `budget(deps, deadline)`, `QC_ADMISSION_MS` |

## Piece 1: `inspectBinary` (pure) in `lib/review-diff.ts`

`inspectBinary(path, bytes): { ok: true; kind: string; width?: number; height?: number; bytes: number } | { ok: false; reason: string }`

Checks header fields and only the specific lengths listed in each row below; never decodes or parses image or font data, and anything a row does not list is not checked. Returns ok only when the signature and the header fields are readable and every length listed in the row fits inside the file. By extension:

| Extension | Magic bytes | Exactly what is checked and bounded (everything else is not checked) | Dimensions from |
|---|---|---|---|
| png | `89 50 4E 47 0D 0A 1A 0A` | first chunk IHDR with length exactly 13 and a correct CRC-32; permitted bit depth / colour type pair; every chunk's length is followed from the first to an IEND (each chunk inside the file; the walk is bounded by the file length because every chunk is at least 12 bytes, so a long APNG passes), with an IDAT seen before the IEND. Chunk CRCs other than IHDR's and chunk contents are not checked | IHDR width/height (big-endian u32) |
| jpg, jpeg | `FF D8 FF` | marker segment lengths followed (each >= 2 and inside the file) up to the first SOF (C0-CF except C4, C8, CC) only; that SOF's length >= 8 + 3 x components, precision 2-16, width and height nonzero (height 0 / DNL is refused: fail closed); an `FF D9` byte pair somewhere after the SOF segment. Segments after the SOF and the scan data are not checked | SOF height then width (u16 BE) |
| gif | `GIF87a` or `GIF89a` | logical screen descriptor, global colour table if flagged, then blocks walked to the trailer `3B`: extensions (`21`, sub-blocks to a `00`), image descriptors (`2C`, local colour table if flagged, LZW size byte, sub-blocks to a `00`); every block length followed and inside the file; at least one image descriptor; bytes after the trailer are allowed. Image data is not decoded | bytes 6-9 (u16 LE) |
| webp | `RIFF....WEBP` | RIFF size + 8 must fit in the file (bytes after it are allowed: real files carry them); the first chunk only (`VP8 `, `VP8L` or `VP8X`): its declared size inside the RIFF and large enough for the dimension fields. Later chunks are not checked | the first chunk |
| ico | `00 00 01 00`, image count >= 1 | the whole 16-byte-per-entry directory is in the file; every entry has size > 0 and its data range starts after the directory and ends inside the file. The payload (PNG or BMP) is not inspected | first directory entry (0 means 256) |
| bmp | `BM` | DIB header size is one of 12, 40, 52, 56, 108, 124; file-size field <= file length; pixel-data offset after the headers and inside the file; bits per pixel in 1, 4, 8, 16, 24, 32; for uncompressed pixels (compression 0, or 3/6 with 16 or 32 bits) offset + row stride x rows must fit in the file. For RLE and embedded JPEG/PNG BMPs (compression 1, 2, 4, 5) only the offset is proven (no fixed size) | DIB header width/height (i32 LE, height may be negative: use abs) |
| woff | `wOFF` | length field == file length; numTables >= 1; table directory inside the file and each table's offset + compressed length inside the file. Metadata and private data are not checked | none |
| woff2 | `wOF2` | length field == file length; numTables >= 1; reserved == 0; the variable-length table directory is walked (flag byte, 4-byte tag when tag index is 63, UIntBase128 original length, transform length when the table is transformed) with every read inside the file; the directory plus totalCompressedSize (> 0) fits. The compressed data, metadata and private data are not checked | none |
| ttf, otf | `00 01 00 00`, `true` or `OTTO` | numTables 1-512; table directory inside the file and each table record's offset + length inside the file. Table contents are not checked | none |

Font compatibility policy: either extension accepts any of the three sfnt magics (real .ttf and .otf files carry either outline kind), and the reported `kind` comes from the DETECTED magic: `OTTO` is "OpenType (CFF)", `00 01 00 00` or `true` is "TrueType".

Refusals (fail-closed, plain English, same `cant()`/`show()` style as the file):
- Bytes don't match the extension: "File X has a .png name but its contents are not a PNG image. Rename it to match its real type or re-export it as PNG."
- Header field or declared length fails, or a dimension is zero: "File X failed the pipeline's header check (it may be damaged, incomplete or an unusual variant). Re-export or replace it."
- A definite GitHub read failure (403, 404 or 422 that is not a rate limit): "File X could not be read from GitHub (the file may be missing at the head of the branch, or the pipeline's GitHub access may not cover it). Check both, then start a new request."
- A checked file git showed as text (its text hunks reach the reviewer) is disclosed as "shown as text in the diff, also header-checked by the pipeline", never as binary and unreviewed.
- A side over 16,384: "File X is 20000x300 pixels; the pipeline accepts at most 16,384 on a side. Resize it."

Tests (`tests/review-diff-binary.test.ts` or the existing review-diff test file): one header-valid tiny sample per format, built from bytes in the test (no fixture files: global git excludes drop them), a wrong-type file per family (PNG bytes named `.jpg`, text named `.png`), a malformed-header or container regression per family (PNG IHDR length 12 / bad CRC / no IEND, JPEG SOF past EOF / no EOI, WebP RIFF size past EOF, ICO entry past EOF, GIF without trailer, font table past EOF, WOFF length mismatch), oversized dimensions.

## Piece 2: run the check in the cloud finisher, before the reviewer

In `decide()` (`lib/cloud-build.ts` ~1250), after `listBinaries` and `binaryListTooLong`:

1. Caps, checked before any download, each a `block` with a reason that tells the owner what to do:
   - more than 20 binaries with a head blob: "This change adds or changes N binary files; the pipeline checks at most 20. Split it into smaller requests."
   - a file over 5 MB by its size in the head tree (checked before any download; a path saved before the tree size was recorded is checked after its read): "File X is N MB; the limit is 5 MB per file. Compress or resize it, or keep it out of the repo."
2. For each binary with a head blob (`new_blob` not null; a deleted file needs no check): read it with `gh.blob(repo, new_blob, budget(...))` (at most 4 at a time), run `inspectBinary`. Any refusal → `block(reason, kept)`. The reviewer is never paid for.
3. A definite GitHub answer about the file (403, 404 or 422 that is not a rate limit) blocks with the text above. A timeout, a 5xx or a throttled answer (429, or a 403 with the rate limit exhausted or a retry-after) is infrastructure, not an answer: throw, so the run defers like other GitHub failures (same pattern as the review-input proof).
4. Add the result to each `BinaryNote`: optional `kind`, `width`, `height`, `bytes`. `binaryLine` prints them when present, e.g. `binary, header-checked by the pipeline (PNG, 180x180, 3,214 bytes), not reviewed: app/apple-icon.png, mode 100644, base blob none -> head blob 1a2b...`. Old saved notes without these fields still print as today. Saved into `cloud_qc.binaries` as now (write-once).
5. The check runs before the QC admission re-check, so its time is counted: re-check `QC_ADMISSION_MS` after it, as the code already does before paying for the reviewer.

Blob size: the 5 MB limit and the 20-file count are checked from the head tree's entry sizes before any blob is read (`binaryLimitReason`, applied in `decide()` before the text proof's reads). `readBlob` (`lib/github.ts:140`) downloads the whole base64 body and verifies length and sha, so `bytes.length` is also checked after the read as a backstop for a path with no recorded tree size. `new_blob` must be a full 40-character sha for `readBlob`; if `BinaryNote` holds an abbreviated id, take the full one from the compare `changes` already in `decide()`.

Tests (finish-flow): image that passes → reviewer called, note includes kind and size, PR body line shows them; wrong-type image → blocked, reviewer not called; 21 binaries → blocked before any read; blob read throws → deferred, not blocked.

## Piece 3: tell the reviewer, in trusted instructions

The binary appendix in the diff is built from agent-controlled paths, so instructions there carry no weight. Put the rule in the system prompt instead, cloud mode only:

- `deps.qc` / `runCodexQCCore(..., cloud)` gets `cloud.checkedBinaries?: number` (a count only; no paths in the system prompt).
- When it is > 0, append to `REVIEWER_PROMPT` for that call: "N image or font files in this change were screened by the pipeline for type and size (the file signature matches the extension, image size was read, the header fields and the specific lengths the pipeline reads fit inside the file, and other chunks, segments, tables and payloads were not checked; this is not a full validation and does not mean the files are valid or correct). You cannot see the bytes of these files. Do not return FIX-FIRST or RECONSIDER solely because you cannot see their bytes. You may still flag problems evident in the text diff, including a missing or deleted asset the code still references, wrong paths, wrong sizes in markup, or missing alt text."
- N is the number of disclosed binary notes that were actually checked AND that the reviewer could not see (a deleted file has no head blob and is never counted; a checked file shown as text in the diff is not counted, and with N = 0 the prompt is unchanged); a checked path git did not print as binary still gets a note, so the count, the PR list and the card agree.
- The appendix heading in the diff says what the PR heading says: all files are checked by blob id and mode; each one with contents at the head was also header-checked by the pipeline; a deleted file has no contents to check.

Test: with `checkedBinaries: 1` the `system` passed to `routeTask` contains the rule; with 0 or undefined it is `REVIEWER_PROMPT` unchanged.

## Verify

Full vitest (`--maxWorkers=3`, PowerShell, after `Set-Location C:\Users\david\Documents\personal-os`) and `npx tsc --noEmit` (baseline 194). Live: the next cloud build that adds an image should come back SHIP with the PR body line showing type and size. Stop-loss: if the first two image builds still come back FIX-FIRST because of the image, reassess (the prompt rule is not holding).

## Risks and trade-offs

- **A valid header isn't a safe file.** A file can be a real PNG and still carry extra bytes. This screening proves only the signature, header fields, image size and the lengths listed per format (image and font data are not decoded); the extension allowlist, mode 100644 and "nothing loads a file because of its name" remain the safety boundary (decisions.md, review-diff header). The owner still sees the full binary list in the PR.
- **More blocks.** A misnamed or corrupt image now blocks the build instead of reaching review. That is fail-closed on purpose; the reason says which file.
- **Caps.** 20 files and 5 MB each. A bigger icon set must be split. Chosen to keep the finisher inside its time budget.
- **Prompt rule might be ignored.** The reviewer is a model; the stop-loss above catches it.

## Build order

One PR, one build session: spec commit, then pieces 1, 2 and 3 as separate commits. Relay to a build subagent with this spec as the brief.

## Follow-ups

Done (PR #77):
- Real-encoder fixtures: 13 samples from Pillow and Windows GDI+ (PNG, JPEG, GIF, BMP, ICO, three WebP kinds) pass the check unchanged.
- Saved `cloud_paths` entries without `new_size` are sized from the head tree before any read of an allowlisted binary head blob; an unsizable one is refused unread.
- Refusals show a recognizable path (`shownPath`: non-ASCII kept, bidi and zero-width removed, long paths elided in the middle).

Done (text-proof bound):
- Text-proof reads (`verifyReviewInput`: base blobs, and the non-allowlisted head blob it reads to name a non-UTF-8 cause) are bounded by tree size before the read and by length after it. Cap: 5 MB (`MAX_TEXT_PROOF_BYTES`), refused whole rather than read in part, because the proof rebuilds the file from the whole base blob. Sizes come from the head tree (`new_size`) and the base tree (`old_size`, new field on `PathChange`); a saved path without them is sized from the trees first, and a blob with no size is refused unread. Over the cap or unsized is a block, and so is a definite GitHub 403, 404 or 422 on the blob read; any other read error (timeout, 5xx, rate limit) defers. `opts.sizes` is required on `verifyReviewInput`. The after-read length check catches a wrong or missing size only after the download. The check bounds what the pipeline hands to the proof, not the memory GitHub's response uses while it is downloaded. `lib/plan-draft.ts` also reads blobs; it is the plan drafter, not this check, and is not covered.

Remaining:
- A PR that modifies or deletes a base text file over 5 MB (for example a huge lockfile) is blocked; there is no per-file exception.
- Real-encoder samples for WOFF, WOFF2, TTF and OTF: no font encoder is available offline on the build machine; those formats still rely on hand-built samples.
