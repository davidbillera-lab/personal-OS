# Spec: the pipeline checks images itself (friction item 6)

Date: 2026-12-04. Source: `specs/2026-12-02-step3-cloud-report.md` friction 6. Decision: `decisions.md` 2026-12-04.

## Problem

A cloud build that adds or changes an image always comes back FIX-FIRST. The reviewer reads text and can't see the image, so it won't clear it (live run 2, PR #65: one 180x180 PNG, FIX-FIRST only for that reason). The lead then decoded the PNG by hand. Every image PR costs a manual check and a FIX-FIRST that means nothing.

## Goal

The pipeline checks each image and font itself before the review: the bytes really are the type the extension says, and for images, the dimensions. The reviewer is told, in its trusted instructions, that these files were checked by the pipeline and are not its job. The PR body shows what was found ("PNG, 180x180, 3.2 KB") so the merge owner doesn't decode anything by hand.

## Out of scope

- No new migration, table or model call. No change to which binaries are let through (`REVIEW_BINARY_EXT`, mode 100644, blob-id proof in `lib/review-diff.ts` stay as they are).
- No image rendering or visual judgement. The check proves type and size, not that the picture is right. The owner still looks at it in the PR.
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

Reads only headers; never decodes pixel data. By extension:

| Extension | Magic bytes | Dimensions from |
|---|---|---|
| png | `89 50 4E 47 0D 0A 1A 0A`, then an `IHDR` chunk | IHDR width/height (big-endian u32) |
| jpg, jpeg | `FF D8 FF` | first SOF0-SOF15 marker (excluding C4, C8, CC), height then width (u16 BE) |
| gif | `GIF87a` or `GIF89a` | bytes 6-9 (u16 LE) |
| webp | `RIFF....WEBP` | `VP8 `, `VP8L` or `VP8X` chunk |
| ico | `00 00 01 00`, image count ≥ 1 | first directory entry (0 means 256) |
| bmp | `BM` | DIB header width/height (i32 LE, height may be negative: use abs) |
| woff / woff2 | `wOFF` / `wOF2` | none |
| ttf | `00 01 00 00` or `true` | none |
| otf | `OTTO` | none |

Refusals (fail-closed, plain English, same `cant()`/`show()` style as the file):
- Bytes don't match the extension: "File X has a .png name but its contents are not a PNG image".
- Header too short or malformed, or dimensions zero or over 16,384 on a side: "File X: could not read its image header".

Tests (`tests/review-diff-binary.test.ts` or the existing review-diff test file): one valid tiny sample per format, built from bytes in the test (no fixture files: global git excludes drop them), a wrong-type file per family (PNG bytes named `.jpg`, text named `.png`), a truncated header, oversized dimensions.

## Piece 2: run the check in the cloud finisher, before the reviewer

In `decide()` (`lib/cloud-build.ts` ~1250), after `listBinaries` and `binaryListTooLong`:

1. Caps, checked before any download, each a `block` with a reason that tells the owner what to do:
   - more than 20 binaries with a head blob: "This change adds or changes N binary files; the pipeline checks at most 20. Split it into smaller requests."
   - a blob over 5 MB (checked after the read, see below): "File X is over 5 MB; keep large files out of the repo or split the request."
2. For each binary with a head blob (`new_blob` not null; a deleted file needs no check): read it with `gh.blob(repo, new_blob, budget(...))` (at most 4 at a time), run `inspectBinary`. Any refusal → `block(reason, kept)`. The reviewer is never paid for.
3. A read failure or timeout is infrastructure, not an answer: throw, so the run defers like other GitHub failures (same pattern as the review-input proof). Never block on it.
4. Add the result to each `BinaryNote`: optional `kind`, `width`, `height`, `bytes`. `binaryLine` prints them when present, e.g. `binary, checked by the pipeline (PNG, 180x180, 3,214 bytes), not reviewed: app/apple-icon.png, mode 100644, base blob none -> head blob 1a2b...`. Old saved notes without these fields still print as today. Saved into `cloud_qc.binaries` as now (write-once).
5. The check runs before the QC admission re-check, so its time is counted: re-check `QC_ADMISSION_MS` after it, as the code already does before paying for the reviewer.

Blob size: `readBlob` (`lib/github.ts:140`) downloads the whole base64 body and verifies length and sha, so the 5 MB cap is checked on `bytes.length` after the read. One oversized read can happen before the block; mark it with a `minimal:` comment (upgrade path: read sizes from the tree first). `new_blob` must be a full 40-character sha for `readBlob`; if `BinaryNote` holds an abbreviated id, take the full one from the compare `changes` already in `decide()`.

Tests (finish-flow): image that passes → reviewer called, note includes kind and size, PR body line shows them; wrong-type image → blocked, reviewer not called; 21 binaries → blocked before any read; blob read throws → deferred, not blocked.

## Piece 3: tell the reviewer, in trusted instructions

The binary appendix in the diff is built from agent-controlled paths, so instructions there carry no weight. Put the rule in the system prompt instead, cloud mode only:

- `deps.qc` / `runCodexQCCore(..., cloud)` gets `cloud.checkedBinaries?: number` (a count only; no paths in the system prompt).
- When it is > 0, append to `REVIEWER_PROMPT` for that call: "N image or font files in this change were checked by the pipeline (their contents match their file type; image dimensions were read). You cannot see binary files and they are out of your scope. Judge the text diff only. Do not return FIX-FIRST or RECONSIDER because of these files; flag only how the text uses them (wrong path, wrong size in markup, missing alt text)."
- The appendix line in the diff changes to say "checked by the pipeline, not reviewed" to match.

Test: with `checkedBinaries: 1` the `system` passed to `routeTask` contains the rule; with 0 or undefined it is `REVIEWER_PROMPT` unchanged.

## Verify

Full vitest (`--maxWorkers=3`, PowerShell, after `Set-Location C:\Users\david\Documents\personal-os`) and `npx tsc --noEmit` (baseline 194). Live: the next cloud build that adds an image should come back SHIP with the PR body line showing type and size. Stop-loss: if the first two image builds still come back FIX-FIRST because of the image, reassess (the prompt rule is not holding).

## Risks and trade-offs

- **A valid header isn't a safe file.** A file can be a real PNG and still carry extra bytes. This check proves type and size only; the extension allowlist, mode 100644 and "nothing loads a file because of its name" remain the safety boundary (decisions.md, review-diff header). The owner still sees the full binary list in the PR.
- **More blocks.** A misnamed or corrupt image now blocks the build instead of reaching review. That is fail-closed on purpose; the reason says which file.
- **Caps.** 20 files and 5 MB each. A bigger icon set must be split. Chosen to keep the finisher inside its time budget.
- **Prompt rule might be ignored.** The reviewer is a model; the stop-loss above catches it.

## Build order

One PR, one build session: spec commit, then pieces 1, 2 and 3 as separate commits. Relay to a build subagent with this spec as the brief.
