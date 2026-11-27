# AGENTS.md

Hermes Live Voice: a TypeScript gateway + CLI (`hermes-live`) that bridges a realtime
voice provider (OpenAI Realtime, Gemini Live, Hugging Face local, or mock) to Hermes
Agent over an authenticated protocol-v6 WebSocket. Also ships a Python Hermes
Dashboard plugin and a browser SDK.

## Commands

- `npm ci` — dev requires Node >= 22.12 (Vitest 5). The published package still runs on Node 20.
- `npm run verify` — the full PR gate: typecheck, script/docs/release/workflow/browser/dashboard/plugin/python/local-runtime smokes, unit tests, build, then CLI/gateway/packed-package smokes. Slow; run before claiming done.
- `npm run typecheck` — `tsc -p tsconfig.json --noEmit` (`strict`, `noUnusedLocals/Parameters`). No ESLint/Prettier in this repo; this is the static gate.
- `npm test` / `npm run test:watch` — Vitest, no config file, picks up `test/**/*.test.ts|js` from source (no build needed).
- Single test: `npx vitest run test/task-supervisor.test.ts -t "partial test name"`.
- `npm run build` — deletes `dist/` then `tsc -p tsconfig.build.json`; entry `dist/cli.js`.
- `npm run dev` → `tsx src/cli.ts dev`; `npm run check` → `tsx src/cli.ts check` (Hermes/provider readiness).
- `HERMES_LIVE_PROVIDER=mock` for deterministic gateway work; mock needs no credentials.
- `npm run sync:dashboard-assets` after editing `clients/browser/hermes-live-client.js` or `mic-worklet.js`. CI fails (`check:dashboard-assets`) if the copies under `plugins/hermes-live/dashboard/dist/` are stale.

## Architecture boundaries (enforced by `test/architecture-boundaries.test.ts`)

- `src/domain/**` must not import from `application/` or `adapters/`.
- `src/application/**` must not import `ws` or `adapters/`; depend on ports in `src/application/*/ports/`.
- Provider behavior → `src/adapters/outbound/realtime`; Hermes API → `src/adapters/outbound/hermes`; session/tool policy → `src/application/live-gateway`; wire schemas → `src/domain/protocol`.
- The realtime provider receives only gateway tools (`start_background_task`, `list_background_tasks`, `get_background_task`, `follow_up_background_task`, `stop_background_task`, `continue_hermes_conversation`, `pause_voice_input`). Never give it Hermes credentials, raw Hermes tools, upstream run ids, or the task state file.
- Two execution planes: canonical chat (Hermes Sessions Chat) and background tasks (`POST /v1/runs`). Tasks outlive voice sessions and gateway restarts while the Hermes process lives; they do **not** survive a Hermes restart (state becomes `unknown`, never a fabricated result).
- Public protocol is v6 and must not expose upstream run ids, reasoning, tool args/output, approval identity, or provider envelopes.

## Gotchas

- Zod: import from `zod/v3`. The public API is Zod 3 schemas; `zod` is a peer dependency with a Zod 4 lockfile baseline. Do not migrate to native Zod 4 schemas.
- `plugins/hermes-live/dashboard/dist/index.js` is hand-maintained source, not generated. Only `hermes-live-client.js` and `mic-worklet.js` beside it are generated copies of `clients/browser/*`.
- Project `.env` files are **not** auto-loaded. Config comes from process env or the managed config file; `.env.example` is a template for containers/source dev only.
- Version parity is required across `package.json`, `package-lock.json`, `plugins/hermes-live/plugin.yaml`, and `plugins/hermes-live/dashboard/manifest.json` (manifest/package parity is tested).
- `npm run check:docs` validates every relative link and anchor in all `*.md`. Adding/renaming headings can break `verify`.
- User-visible changes need an entry under `## Unreleased` in `CHANGELOG.md`.
- GitHub Actions must stay pinned to full commit SHAs (`check:workflow-pins`) and pass `actionlint`; workflow edits also affect release automation — see `docs/releasing.md` before touching `.github/workflows/`.
- Gateway refuses network-accessible binding without `HERMES_LIVE_AUTH_TOKEN` (>= 16 chars) unless `HERMES_LIVE_ALLOW_UNAUTHENTICATED=true`. Do not weaken auth/origin checks.
- Approval-required Hermes work is denied and stopped by design; there is no approval UI.
- `npm run check:live-provider` needs real provider credentials. Don't claim provider/model support from mock or fixture tests alone.

## Testing notes

- Unit tests import `src/` directly. Script smokes (`gateway-smoke`, `package-smoke`, `live-provider-cli-smoke`, `cli-*`) use `dist/` and require `npm run build` first.
- `test/dashboard-flow.test.js` mounts React with happy-dom against the checked-in dashboard bundle plus a fixture WebSocket server.
- Windows CI runs only a subset (`typecheck`, selected gateway/realtime/browser tests, build, `check:gateway`). Guard POSIX-only behavior with `it.runIf(process.platform !== "win32")`.
- Hermes API fixtures live in `test/fixtures/hermes-agent-v0.18.2|v0.20.0`. Provider event-shape changes need normalized fixtures; never put credentials, user audio, prompts, or tool output in fixtures.

## Reference

`docs/architecture.md` (system shape), `docs/background-tasks.md` (task state/recovery),
`docs/security.md`, `docs/client-protocol.md`, `docs/setup.md`, and `CONTRIBUTING.md`
(PR scope + evidence rules) are the authoritative docs. Prefer them over README prose
when they disagree.
