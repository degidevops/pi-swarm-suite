# Feature: Security, Scope & Guardrails

## Sub-features
- File path traversal defense via `assertSafeName`.
- Argument normalization (`src/core/args.ts`) guarding against malformed LLM tool arguments.
- Scope boundary protection against sneaky escapes (e.g. staging renames via `git mv` caught by `src/core/git.ts:changedPaths` with `--no-renames`, or worker self-commits).
- Automated redteam test suite against malicious/hostile model behavior.

## Driving It

### 1. Scripted Red Team Suite
Command:
```bash
node scripts/redteam.mjs --only RT-01
```
Expected result:
- Path traversal attacks in role names, team names, teammate names, or workflow IDs are rejected with validation errors.
- Report logged in `reports/redteam.md`.

### 2. Argument Normalization Unit Tests
Command:
```bash
npx vitest --run test/args.test.ts
```
Expected result:
- Normalizes renamed fields, JSON-string arrays, numeric IDs, stringified booleans without ever throwing an unhandled exception.

### 3. Scope & Integrity Tests
Command:
```bash
npx vitest --run test/e2e.test.ts -t "integrity guards"
```
Expected result:
- Catches scope escapes done via `git mv`.
- Rejects workers attempting self-commits.

## Failure Journeys / Gotchas
- **Invalid characters or length in identifiers**: Any name that does not strictly match `/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/` (or is not a string) will immediately trigger `assertSafeName` rejection before touching the filesystem.
