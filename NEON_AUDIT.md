# Neon audit fixes, 2 December 2026

These fixes preserve the committed demo media and existing saved outputs. No paid provider calls were made during verification.

| Finding | Frequency (1–10) | Impact (1–10) | Score | Finding addressed |
| --- | --- | --- | --- | --- |
| 92 | 5 | 8 | 40 | POST /api/walls does not guard against concurrent or duplicate wall submissions and does not share the 3-clip concurrency limit across walls |
| 94 | 3 | 2 | 6 | wall-gif.ts tells users to pass --max or fewer columns, but the CLI does not parse any flags |

Verification: 54 offline tests passed; TypeScript typecheck passed. Tests use local fixtures or mocked provider responses. Existing demo artifacts are unchanged.
