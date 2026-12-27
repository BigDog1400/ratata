# Ratata — E2E Test Suite Readiness Sign-Off (`TEST_READY.md`)

- **Status**: **READY** (All 4 E2E Sub-Milestones `E2E-1`..`E2E-4` passed **5/5 Unanimous Verification Gates**: 2 independent Reviewers `APPROVE`, 2 independent Adversarial Challengers `CONFIRMED`, 1 Whole-Track Forensic Integrity Auditor `CLEAN`)
- **Published At**: `2026-12-21T08:35:00Z`
- **Primary Architecture & Harness Specification**: [`TEST_INFRA.md`](./TEST_INFRA.md)
- **Standalone Suite Location**: [`tests/e2e/`](./tests/e2e/) (isolated npm package; zero pollution of root `Cargo.toml`, `package.json`, or `pnpm-workspace.yaml`)
- **Opaque-Box Guarantee**: **100% external black-box testing** — zero direct source imports from `crates/`, `packages/`, or `apps/`. All tests interact strictly via external HTTP APIs, binary `RTRP` v1 / `.rpack` payloads, Streamable HTTP `/mcp` & `ratata-server mcp-stdio`, CLI subcommands (`backup-now`, `restore`), real `postgres:16-alpine` Docker, strict `--memory=256m --memory-swap=256m` Docker (`ratata:e2e`), and compiled workspace SDK `dist/` artifacts.

---

## 1. Independently Verified Test Inventory

| Tier | Scope | Target Floor | Implemented & Verified | Coverage |
|---|---|---:|---:|---|
| **Tier 1** | Feature Coverage (Isolated Happy Paths) | `>= 65` | **`68`** | `13/13` Feature Areas (`>= 5` each: `FA-04=7`, `FA-09=6`, all others `5`), **`26/26`** `PROJECT.md` features |
| **Tier 2** | Boundary, Negative, Error-Path & Security Cases | `>= 65` | **`67`** | `13/13` Feature Areas (`>= 5` each: `FA-04=6`, `FA-09=6`, all others `5`), **`26/26`** `PROJECT.md` features |
| **Tier 3** | Cross-Feature Pairwise Interactions | `>= 13` | **`16`** | `13/13` Feature Areas participating (`>= 3` distinct partner FAs per area), `21/26` `PROJECT.md` features exercised pairwise |
| **Tier 4** | Full-Stack Real-World Application Scenarios | `>= 7` | **`7`** | `T4-01`..`T4-07`, `13/13` Feature Areas, **`26/26`** `PROJECT.md` features |
| **Total E2E** | **All 4 Tiers Combined** | **`>= 150`** | **`158`** | **158 globally unique IDs (`0` duplicates), `13/13` FAs, `26/26` `PROJECT.md` features** |
| **Self-Tests** | Harness, S3 Mock, RTRP Codec, MCP, Docker/PG, Contract & Live HTTP Mocks | `>= 50` | **`99`** (`8` files) | Exact `99 === 99` parsed `it(` === executed parity; includes `20/20` `spec/rtrp-vectors/` golden vectors & `19/19` live conforming-vs-broken HTTP mock proofs (`7` T1 + `7` T2 + `5` T3/T4) |

---

## 2. How to Run the E2E Suite (For M2–M7 Verification)

All commands run from `/home/antigravity/BigDog1400/ratata/tests/e2e` (dependencies already installed via `npm ci`):

```bash
# 1. Verify test infrastructure health (typecheck, lint, 99 harness/contract self-tests)
cd /home/antigravity/BigDog1400/ratata/tests/e2e
npm run typecheck
npm run lint
npm run self-test

# 2. List tests (human-readable or full >110 KiB piped JSON)
npm run e2e -- --list
npm run --silent e2e -- --list --tier all --json | jq '.total, .byTier'

# 3. Progressive tier execution against compiled ratata-server binary
npm run e2e -- --tier 1 --binary ../../target/release/ratata-server
npm run e2e -- --tier 2 --binary ../../target/release/ratata-server
npm run e2e -- --tier 3 --binary ../../target/release/ratata-server
npm run e2e -- --tier 4 --binary ../../target/release/ratata-server

# 4. Full integrated suite (all 158 tests) with structured JSON summary
npm run e2e -- --tier all --binary ../../target/release/ratata-server --json

# 5. Filtered feature-area or single-test execution (M2–M6 targeted checks)
npm run e2e -- --tier 1 --filter FA-01 --binary ../../target/release/ratata-server
npm run e2e -- --tier all --filter T4-05 --binary ../../target/release/ratata-server
```

### Exit Code Semantics (Fail-Loud Contract)
- **`0`**: All selected tests passed with zero failures, zero errors, and clean LIFO teardown.
- **`1`**: One or more tests failed (`E2EAssertionError`) OR errored (e.g., missing `ratata-server` binary `RATATA_BINARY_MISSING`, missing Docker image, unbuilt workspace SDK `SdkPackageNotBuiltError`, or `CLEANUP_FAILED`). Tests **never** auto-pass or silently skip when prerequisites are absent.
- **`2`**: Invalid CLI flags/arguments or zero matching tests selected.

### Prerequisites for Full 158-Test Execution (M7)
1. **Compiled Server Binary**: `target/release/ratata-server` (built with embedded `apps/dashboard/dist/` SPA assets for `FA-12` SPA & `T4-07`).
2. **Compiled Workspace SDKs**: `packages/sdk-core`, `packages/sdk-web`, `packages/sdk-react-native`, and `packages/replay-protocol` built to JS `dist/` (`FA-08`, `T3-13`, `T4-06`).
3. **Docker Daemon & Images**:
   - `postgres:16-alpine` (cached & verified live by `docker-pg.self.test.ts` — required by `FA-07`, `T3-08`, `T3-09`, `T4-03`, `T4-04`).
   - `ratata:e2e` single-binary Docker image built from repository `Dockerfile` (required by `T1-FA13-05`, `T2-FA13-05`, `T4-07`).
4. **No External Cloud Credentials Required**: Tigris/S3 is served locally by the in-process SigV4 `S3MockServer` (`Range` GET, Lifecycle XML, fault injection, Class A/B accounting).

---

## 3. Independently Verified Gate Record

Every gate below passed **5/5 unanimously** (2 independent Reviewers + 2 independent Adversarial Challengers + 1 Forensic Integrity Auditor with binary veto):

| Sub-Milestone | Scope | Final Gate | Independent Verdicts | Verified Key Metrics |
|---|---|---|---|---|
| **E2E-1** | `TEST_INFRA.md` + 11 Harness Modules + S3 Mock + `RTRP` v1/`.rpack` Codec + MCP/PG/Docker/SDK Helpers | **PASS (Iter 4)** | Auditor `CLEAN`, Rev 1 `APPROVE`, Rev 2 `APPROVE`, Ch 1 `CONFIRMED`, Ch 2 `CONFIRMED` | `61/61` flake-free self-tests, `20/20` `spec/rtrp-vectors/` golden vectors bit-exact, `0` leaks |
| **E2E-2** | Tier 1 Feature Coverage (`68` tests across `FA-01`..`FA-13`) + `tiers/helpers.ts` | **PASS (Iter 2)** | Auditor `CLEAN`, Rev 1 `APPROVE`, Rev 2 `APPROVE`, Ch 1 `CONFIRMED`, Ch 2 `CONFIRMED` | `68` unique T1 tests (`26/26` features), `75/75` self-tests, `29/29` mutation probes & `9,164/9,164` UTC evals |
| **E2E-3** | Tier 2 Boundary, Negative & Security Cases (`67` tests across `FA-01`..`FA-13`) | **PASS (Iter 2)** | Auditor `CLEAN`, Rev 1 `APPROVE`, Rev 2 `APPROVE`, Ch 1 `CONFIRMED`, Ch 2 `CONFIRMED` | `67` unique T2 tests (`135` T1+T2, `26/26` features), `86/86` self-tests, `111/111` mutation/security probes |
| **E2E-4** | Tier 3 Cross-Feature (`16`) + Tier 4 Real-World (`7`) + `cli.ts` >64 KiB Pipe-Drain Fix + Whole-Track Audit | **PASS (Iter 2)** | Auditor `CLEAN`, Rev 1 `APPROVE`, Rev 2 `APPROVE`, Ch 1 `CONFIRMED`, Ch 2 `CONFIRMED` | **`158` unique E2E tests**, **`99/99` self-tests (`8/8` files)**, **`118,053` B piped JSON**, `0` suppressions, `0` leaks |

### Final Independently Verified Command Output Snapshot (E2E-4 Iter 2 Auditor & Verifiers)
- `npm run typecheck`: exit `0` (`tsc --noEmit` under TS `5.9.3` strict + `noUncheckedIndexedAccess` + `verbatimModuleSyntax`)
- `npm run lint`: exit `0` (`eslint src` under ESLint `10.17.0`, `0` errors, `0` warnings, `0` suppressions/`any`)
- `npm run self-test`: exit `0` (`Test Files 8 passed (8)`, `Tests 99 passed (99)` — exact `99 === 99` parsed === executed parity)
- `npm run --silent e2e -- --list --tier all --json | (sleep 0.15; cat)`: exit `0`, **`118,053` bytes** valid JSON (`total: 158`, `byTier: {"1":68,"2":67,"3":16,"4":7}`), clean early `EPIPE` exit-code preservation (`0` & `1`)
- `docker ps -a --filter label=ratata.e2e=true` & `docker network ls --filter label=ratata.e2e=true`: **`0`** leaked containers, **`0`** leaked networks, **`0`** `/tmp/*ratata*` leaks
