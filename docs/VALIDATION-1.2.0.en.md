# V1.2.0 release validation

[简体中文](VALIDATION-1.2.0.md) · **English**

Offline checks ran on the publication copy on 2026-11-18, starting with empty application data directories.

| Check | Result |
| --- | --- |
| TypeScript compilation | Passed |
| Complete TypeScript suite | 665 passed, 5 failed, 670 total |
| Selected Python suites | 227 of 233 test methods passed across 16 files. Six methods failed, producing seven failure/error records including subtests. |
| Empty initialization | 14 business tables had zero rows. Semantic documents and vectors were empty, as were event and summary queries. |
| Desktop network template | Compose accepted a supplied test subnet and automatic container addressing. The routing script passed its shell syntax check. |

The Python selection covered image receipts, delivery, window recovery, database access, background load, backups and heartbeat export. Image receipt recovery and subsequent queue progress were exercised with local fixtures. The run did not send live WeChat messages or measure production latency.

## Failing cases

- Two life tests expected the character to be at work and the reasoning setting to be medium. The results were leisure and low, respectively.
- The image ownership case expected review approval and received a block.
- The fresh/resumed thread prompt test could not find the expected energy field in the supplied snapshot.
- The quiet reply test expected two calls and observed one.
- Two Python reader tests expected a low-level write exception. On a partial or zero-length write, the driver wrapped the underlying cause in a connection exception.
- Four visual-recovery integration methods failed in mocked mention selection or locator retry. One of these methods failed under two injected OCR conditions. The original fixtures reproduced the same failures.

## Reproduction

Follow the [deployment guide](DEPLOYMENT.en.md) in an isolated data directory. Compile with `npm run build:desktop` and prepare the `dist` build used by compatibility tests. Run `node --test --test-concurrency=1 dist-desktop/tests/*.test.js`. Individual Python suites can be run from the repository root, for example `python3 -B tests/desktop-delivery-recovery.test.py`.
