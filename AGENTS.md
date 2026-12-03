# Safari School Transport — Engineering & Security Guardrails

Living root-cause guardrails learned across backend slices so vulnerabilities and compiler/database pitfalls never repeat.

## 1. Multi-Tenant PostgreSQL + PostGIS & RLS

- **Mandatory RLS + FORCE RLS**: Every tenant table enables `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` scoped by `current_setting('app.current_school_id', true)::uuid`.
- **Explicit Casts (`42P08` Prevention)**: When reusing `$N` across assignments, `CASE WHEN $N = '...'`, or PostGIS `ST_MakePoint`, cast explicitly (`$4::varchar`, `$3::uuid`, `$5::double precision`).
- **Write-Only Audit Logs**: Non-admin roles (`PARENT`, `DRIVER`, `ATTENDANT`) can `INSERT` into `audit_logs` without `SELECT`; never append `RETURNING` to `INSERT INTO audit_logs`.
- **Visibility Without Exposure**: Parent DTOs expose coarse journey status and stop ETA only—never raw GPS `(lat, lng)` coordinates, speeds, or unconsented/other-student records.

## 2. Edge Security, Idempotency & Redis Streams

- **Authenticate First**: Never advance per-bus replay counters or device rate-limit state until cryptographic/token authentication succeeds.
- **Sliding Anti-Replay Window**: `setImmediate` yields under burst load reorder microtasks; use a bounded sliding sequence window + `messageId` dedup rather than strict `seq > prevSeq`.
- **Crash-Safe Idempotency**: Validate payloads first, claim Redis `SET key 1 EX ttl NX` with rollback `DEL` on `XADD` failure, publish to notification streams _before_ DB checkpoints/XACK, and reject stale `deviceTs` regression.

## 3. Strict TypeScript (`NodeNext` + CFA)

- **ESM Imports**: Relative imports/exports end with `.js` and honor `verbatimModuleSyntax`.
- **Closure-Mutated State (`TS2322` / `TS2367` / `TS2349`)**: TypeScript narrows `let x = obj.prop` on assignment and ignores mutations inside closures. Hold closure-mutated unions or nullable callbacks in a typed box (`const stateBox: { current: JourneyState } = { current: snapshot.state }`, `const gate: { release: (() => void) | null } = { release: null }`).
- **Interfaces & Errors**: `interface` lacks implicit `Record<string, unknown>` index signatures (use `type`). `Error.prototype.message` is non-enumerable—never clone `AppError` via `Object.assign(Object.create(...), err)`.

## 4. Codespaces Delivery Discipline

- **Single-Line TTY & Anchor Discipline**: Keep pasted terminal patch commands `< 2,000` chars on one line (avoiding both the 4,096-byte Linux `n_tty` line buffer and `xterm.js` readline horizontal-scroll wrap) and match code via whitespace-tolerant regexes rather than multi-line literal strings that `pnpm format` (Prettier) may rewrap.
- **Tarball Uploads**: Check both `origin/<branch>` and `origin/main` after `git fetch --all` when unpacking `.tar.gz` bundles, and remove archives before committing.
