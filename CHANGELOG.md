# Changelog

## 0.5.6 — 2026-12-29

- Pin `HOME`, `USERPROFILE` and the CLI file token store to the isolated profile for `agy` 1.6+ CLI OAuth launches, so `/antigravity-acp refresh` and inference find the profile login. GCP ADC, API-key credentials and older `agy` versions keep the real `HOME`. Fixes [#139](https://github.com/SenCha930511/omp-antigravity-acp-provider/issues/139). Added in [#142](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/142).
- Keep warm ACP sessions across OMP `/shake` one-way rewrites: compacted tool results (`compactedAt`), collapsed tool exchanges (`collapsedStub`), and assistant thinking stripping or collapsed tool-call shells (`shakeRewriteAt`). Text block and prose edits still rebuild conservatively. Fixes [#141](https://github.com/SenCha930511/omp-antigravity-acp-provider/issues/141). Added in [#142](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/142).

## 0.5.5 — 2026-12-27

- Pass an absolute `--gemini-dir` derived from `GEMINI_HOME` on every `agy` CLI launch. The top-level `agy` CLI ignores `GEMINI_HOME`, so profile isolation and the generated `omp-acp-bridge` agent previously landed in the real home. Windows batch launches quote every argument and refuse quotes, percent signs and newlines. Fixes [#129](https://github.com/SenCha930511/omp-antigravity-acp-provider/issues/129). Added in [#135](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/135).
- Read CLI quota from the selected profile's own login, and never start the quota probe for a logged-out profile, including one that can still reach gcloud Application Default Credentials or has `GEMINI_API_KEY` set. Fixes [#129](https://github.com/SenCha930511/omp-antigravity-acp-provider/issues/129). Added in [#135](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/135).
- Run `agy login` with the OAuth client that agy 1.6.4 prints, so the adapter accepts its sign-in URL instead of rejecting the client. Fixes [#126](https://github.com/SenCha930511/omp-antigravity-acp-provider/issues/126). Added in [#135](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/135).
- Replay valid OMP histories that contain mid-turn user messages, turns that end on a tool result or pruned tool results, instead of refusing them. Fixes [#128](https://github.com/SenCha930511/omp-antigravity-acp-provider/issues/128). Added in [#135](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/135).
- Treat an empty or missing ACP model selector as a transient server failure and retry, instead of reporting that the model is no longer advertised. Fixes [#130](https://github.com/SenCha930511/omp-antigravity-acp-provider/issues/130). Added in [#135](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/135).
- Dispatch explicit one-off OMP requests such as compaction summaries on their own non-persistent ACP session instead of consuming a session prepared for recovery, and release those resources on completion, abort or shutdown. Added in [#125](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/125).
- Harden profile routing, credential rotation and token sync, config locking, redaction, web-search address checks, shared-daemon framing and session cleanup. Warmup and image directories follow the selected profile, the adapter and account registries share one config lock, and model projection keeps thinking variants regardless of server order. Added in [#124](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/124).
- Run CLI quota probes with `HOME`, `USERPROFILE` and `GEMINI_HOME` pinned to the profile, start them only when the profile holds a CLI-usable credential, mirror the CLI token between `antigravity-acp` and `.gemini/antigravity-acp` with its timestamps preserved, and stop a probe that receives an interactive OAuth prompt. Added in [#123](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/123).
- Let only the adapter's stored login marker drive login and logout synchronization, so OMP's temporary withdrawal and relisting of lent logins no longer re-registers the provider or signs a user out, which could leave in-process subagents unresponsive. Added in [#121](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/121).
- Refresh development dependencies (`@modelcontextprotocol/sdk` 1.32.3, `typebox` 1.4.10). Added in [#127](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/127).
- Upgrade the transitive `hono` dependency pulled in by `@modelcontextprotocol/sdk` from 4.13.18 to 4.13.28, including security fixes for `HEAD` response bodies, quadratic `validator()` parsing of crafted `Content-Type` headers, unescaped `renderToReadableStream()` output, and router matching. Added in [#117](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/117).

## 0.5.3 — 2026-12-23

- Declare agy's five-minute implicit prompt-cache lifetime as `promptCache: { short: 300 }` on runtime and catalog model rows, so OMP expires prompt cache on the same schedule as Antigravity. Added in [#119](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/119).
- Report completed Antigravity model-step usage from the local session store at every tool boundary, including when agy advertises `/usage`. Tool-use messages now carry the step's cache-read tokens so OMP refreshes its prompt-cache timestamp during a live session and does not compact prematurely on steer; the final response reports only the remaining steps. Added in [#119](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/119).

## 0.5.2 — 2026-12-23

- Preserve warm rewind anchors after completed tool calls when routine ACP tool notifications are hidden. Every tool handoff still invalidates earlier candidate output, and a later answer can anchor a settled turn regardless of `debugToolUpdates`. Per-turn ACP tool identities reject orphaned or conflicting notifications and calls that remain open at turn end. Added in [#114](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/114).
- Wait for an evicted runtime's teardown before re-acquiring the same session lease, so reusing the session immediately after idle eviction does not fail with `ELOCKED`. Added in [#114](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/114).
- Select the `agy` 1.6 unified CLI token while `antigravity-oauth-token-unified-session` exists and sync it into the ACP profile as `antigravity-oauth-token`, so `/login` completes instead of failing `session/new` with `-32000 Authentication required`. Local and global logout clear unified tokens and session markers, legacy unified logins migrate, and account email comes from the unified file. Added in [#115](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/115).
- Add `antigravity-acp-provider/*` to OMP's `enabledModels` whitelist after startup discovery, first-use discovery, native OAuth login, and `/antigravity-acp login`, so discovered CLI chat models appear in `/model` without a manual refresh. Configs without an `enabledModels` allow-list keep the existing no-op behavior. Added in [#116](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/116).

## 0.5.1 — 2026-12-22

- Manage the `agy` CLI as the primary managed runtime. Install it from Google's manifest into `~/.local/opt/agy-cli/`, verify the recorded SHA-512 before every launch and login, commit payloads atomically with unique payload directories, keep the previous version, and update in the background once per day. `runtimeSource: auto` prefers an explicit `AGY_ACP_BIN`, then a usable `PATH` CLI, then the managed CLI, then an installed legacy managed ACP `.par`. `runtimeSource: managed` falls back to an installed legacy `.par` when the managed CLI is missing; `runtimeSource: managed-acp` selects the legacy `.par` directly. Added in [#112](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/112).
- Isolate the primary Google login under `<stateDir>/profiles/primary` and registered accounts under `<stateDir>/accounts/<id>`, using file-only credential storage. Migrate legacy file tokens and GCP ADC settings non-destructively on startup, keep the real `HOME` for gcloud ADC, resume partial migrations, and recheck logout markers so token sync and migration cannot revive a logged-out profile. Added in [#112](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/112).
- Harden Google login: fail fast with actionable guidance when no login binary is usable, validate authorization URLs and pasted codes or callback URLs, bound stdout and stderr to 64 KiB per stream, enforce a 60-second URL start timeout, and mask the prompt where the host supports secret input. Added in [#112](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/112).
- Make logout adapter-local by default. `/antigravity-acp logout` and the OMP `/logout` follow-up clear only adapter-owned profiles, accounts, sessions and the OMP marker; `/antigravity-acp logout --global` also clears legacy global keychain, keyring, CLI token and ACP tree entries. Added in [#112](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/112).
- Lend ready primary and registered accounts to OMP 19.4.11+ through `ProviderConfig.credentials`. Marker API keys route to the selected account home, catalog discovery and quota caches are account-scoped, malformed markers fail closed, and unknown accounts never fall back to another account. Added in [#112](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/112).
- Support `agy` 1.6.1 unified Linux keyring entries, `agy login` browser and headless flows, dynamic context-window discovery from ACP `usage_update`, and `gemini-helium` model limits. Added in [#109](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/109).
- Yield interactive `ask` tool calls immediately so OMP's host form receives focus, while ordinary tools keep their batch window. Added in [#110](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/110).
- Recover warm ACP sessions after interruption, reasoning, partial output and edits using targeted ACP `session/fork` without per-build live verification, while keeping history, branch identity, compaction and branch-local delivery checks. Added in [#111](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/111).

## 0.4.5 — 2026-12-21

- Support multiple Antigravity accounts in one OMP process. Each registered account keeps its own `GEMINI_HOME` under the adapter state directory, with `/antigravity-acp add [id]`, `login [id]`, `use <id>`, `accounts`, and `logout [id]` commands, per-account readiness and quota cooldown, and automatic rotation to another available account when one hits quota exhaustion without producing output. Account-scoped login cleanup preserves other accounts, switching or logging out closes the old account's bindings and processes, and single-account installs keep the legacy profile. Fixes [#102](https://github.com/SenCha930511/omp-antigravity-acp-provider/issues/102). Added in [#80](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/80).
- Forward an explicit agent selection to the `agy` CLI with `OMP_ACP_AGENT` for new CLI-launched ACP sessions. The variable takes precedence over the generated `omp-acp-bridge` agent used by `nativeTools: disabled`; unset or empty preserves the default agent, and explicit non-wrapper `AGY_ACP_BIN` overrides and the managed runtime do not consume it. Added in [#13](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/13).
- Make `/login` work on SSH hosts. The ACP server refuses to start OAuth when it detects `SSH_CONNECTION`/`SSH_CLIENT`/`SSH_TTY` or no graphical display, so the headless relay now hides those markers from the login child and supplies a display value alongside its capture browser. The relayed localhost callback continues to complete the login.
- Treat the ACP server's headless token file (`~/.gemini/antigravity-acp/antigravity-oauth-token`, the same wrapper the CLI sync copies in) as a complete local login. Login readiness previously inspected only `acp_token.json`, so a synced or server-written token left inference blocked as "not signed in".
- Allow `/login` on Linux hosts without a Secret Service backend (no GNOME Keyring, no `secret-tool`, no D-Bus secret service, or a timeout). An unreachable keyring is now treated as absent instead of failing with "Unable to confirm removal of the Antigravity credentials"; the ACP server already stores its token in the file store on those hosts. A reachable keyring entry that survives removal still refuses the login. Fixed in [#46](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/46).
- Restore saved conversation branches and replay only missing history after edits or menu Retry, including after partial answers, on explicitly verified Antigravity ACP builds. Keep pending tool results with their original branch across restarts. Added in [#98](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/98).
- Keep long conversations warm when you cancel before any output and edit the last request on compatible Antigravity ACP servers. Cold replay errors now explain why the adapter had to rebuild and why a warm fork was unavailable. Added in [#98](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/98).
- Keep warm ACP sessions when OMP adds thinking time to a completed reply. Preserve signatures and tool arguments when comparing history, and report unsupported content before sending a request. Added in [#105](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/105).
- Recognize agy 1.6.1 when `acp --version` is unavailable, and accept its unified Windows Credential Manager login instead of incorrectly reporting "not signed in". Keep unified credentials covered by logout. Fixes [#103](https://github.com/SenCha930511/omp-antigravity-acp-provider/issues/103). Added in [#104](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/104).
- Harden security, runtime lifecycle, and command flows. Redaction masks quoted, Digest, Token, and ApiKey Authorization values in both redactors; web-search redirects to non-public targets are rejected instead of falling back; shared-daemon fallback close is bounded and forwards stderr; timeout errors keep their classification; permission continuations stay pending until setup succeeds; managed updates block new work and install the signed approved release when the official registry is ahead; `/antigravity-acp doctor` is read-only; account labels follow effective credential precedence; and logout removes OMP-stored API keys. Added in [#106](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/106).
- Refresh development dependencies (`@earendil-works/pi-ai` 1.10.0, `typebox` 1.4.9). Added in [#97](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/97).

## 0.4.4 — 2026-12-16

- Re-apply OMP system instructions after a completed server-side compaction on warm sessions without a cold history rebuild. The adapter tracks `compaction_update` revisions, resumes replaceable-prompt sessions via `session/resume`, falls back to the `urn:omp:antigravity-acp:instructions` message on legacy or refused-resume sessions and `/btw` shadows, and preserves pending refreshes across concurrent completions and pre-dispatch rollbacks. Added in [#95](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/95).
- Sync the `pi-bridge` tool list mid-session and re-evaluate `permissions: "follow"` live. The bridge advertises `tools.listChanged`, serves an authenticated bounded `GET /mcp` SSE stream that broadcasts `notifications/tools/list_changed`, and refreshes warm sessions via `session/resume` coalesced with policy edits and compaction. Follow mode is re-evaluated across turns, host lifecycle hooks, headless permission decisions, and `/antigravity-acp status|login|refresh|account|permissions follow`, respects repeatable `--config` YAML overlays, and fences `autoApproveProcess` per runtime bundle so skipped-permission mode does not leak after a downgrade. Added in [#95](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/95).
- Add bounded warm role pools for `@web` and `@image` while keeping isolated roles off `sharedDaemon`, with fresh per-call sessions, workspaces, and default-mode verification. Warm role keys are partitioned by API keys, local auth directories, and GCP ADC identity, `closeSession() === false` is treated as a failed close, and `/antigravity-acp shared-daemon on|off` toggles the shared daemon while preserving unknown sparse config keys. Added in [#95](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/95).
- Add API-equivalent pricing for `gemini-4-carbon`, `gemini-4-neon`, and the `gemini-pro-orchestrator` variants, and attribute quota reports by credential route. Quota reports include source-scoped `metadata.email` (`cli` vs `managed`, omitted for `GEMINI_API_KEY`), caches are keyed by credential route, and invalidation is fenced across login transitions. Added in [#95](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/95).
- Login readiness now accepts gcloud Application Default Credentials with a configured GCP project, so an `agy` Google Cloud login no longer fails every message with "Antigravity ACP is not signed in".
- Disable ACP-native tools on the `agy` CLI runtime by launching it with a generated tool-less `omp-acp-bridge` main agent (`tools: []`, `inheritMcp: true`, `excludeDefaultComponents: true`). The CLI ignores `_meta.antigravity.enabledTools`, so `native-tools disabled` previously left `invoke_subagent`, `run_command`, `write_file`, and other native tools visible. The agent launch requires agy 1.5.30 or newer; older CLI versions keep their previous launch and native tools remain visible, so upgrade to enforce this mode. agy core plumbing tools (`list_resources`, `read_resource`, `manage_task`) remain. Fixed in [#90](https://github.com/SenCha930511/omp-antigravity-acp-provider/issues/90).
- Restore OMP's inlined tool descriptions on the ACP MCP bridge for Gemini models. When `inlineToolDescriptors` is active, OMP moves the full tool documentation into the system prompt and strips the provider tool schemas; the adapter now reads the request's own `namespace functions` catalog and backfills missing top-level and parameter descriptions before projecting tools to ACP. Existing descriptions are preserved, `customWireName` tools such as `apply_patch` are matched, and `Examples:` blocks remain trimmable by the bridge budget. Fixed in [#92](https://github.com/SenCha930511/omp-antigravity-acp-provider/issues/92).

## 0.4.3 — 2026-12-15

- Fail a turn when Antigravity returns its plain-text context-overflow notice as an ordinary reply. The turn reports a compacting `context` error, the uncertain ACP session is retired, and OMP can compact instead of treating the notice as an answer or appending the same request again. Adapted from upstream #132.
- Check for managed runtime updates in the background at most once per day, so a working managed runtime never waits on the network before a turn. Local executable-permission repair stays inline, and the recorded payload hashes are verified before the runtime can start. A damaged payload is repaired inline; a damaged newer-than-approved payload fails readiness and is never downgraded automatically. Background update failures are reported in the runtime setup status. `/antigravity-acp update` still forces an immediate check. Adapted from upstream #146.
- Project every bridgeable OMP tool instead of stopping at 64, and raise the loopback MCP connection cap for parallel tool calls. Adapted from upstream #100.
- Add the OMP `@image` role. Select `antigravity-acp-provider/antigravity-image-generator` to run `generate_image` through official ACP from any chat model. The role starts a disposable workspace with only `generate_image` enabled, no OMP MCP bridge, native filtering and default permissions; only matching one-time requests for the supplied arguments are approved. Reference images are staged privately, artifacts are read only from the current session or workspace, and cancellation or shutdown awaits cleanup. Added in [#83](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/83).
- Add the OMP `@web` role. Select `antigravity-acp-provider/google` to run `web_search` outside Antigravity chat sessions. The role uses official ACP with only `search_web`, no OMP tools, a private working directory and confirmed default mode; it denies permissions and cleans up on cancellation, timeout and shutdown. Sources stay grounded in completed tool output, site and exclusion scopes are honored, missing evidence is rejected, and synthesis from off-scope sources is not returned. ACP has no hard recency filter, so the standalone recency option is ignored. Added in [#84](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/84).
- Migrate the ACP v1 client to `@agentclientprotocol/sdk` 2.15.0. The adapter now uses the connected agent's typed request and notification API while retaining the bounded stdio stream, permission decisions, watchdogs, legacy `session/set_model` fallback and capability-gated session close. It stays on ACP v1 and does not enable experimental v2 turns. Fixed in [#86](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/86).
- Add `npm run probe:acp-versions -- --probe` to report whether an installed `agy` negotiates ACP v2 or falls back to v1. The diagnostic sends one `initialize` to each of two fresh processes, isolates the child home and working directory, does not forward credentials or print raw server payloads, and bounds reply size, wait time and teardown. It never sends auth, session or prompt requests. Added in [#87](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/87).
- Harden the new role and probe boundaries. `invoke_subagent` grants are bound to the exact staged JSON request, including `ImagePaths`; `Role` must be `Image Generator` and `Model` must be omitted. Unauthorized tools or subagents abort immediately, and a new subagent id without `rawInput` is rejected. Model-asserted web sources and citations are marked `verified: false` with `provenance: "model"`; grounding redirects are capped at 32 with concurrency 4, and aggregate text, tool output, calls and source candidates have fixed caps that fail closed. The ACP probe rejects relative and `node_modules` PATH entries, resolves symlinks before trusting them, and kills its process tree on POSIX or with `taskkill /T /F` on Windows. Fixed in [#88](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/88).

## 0.4.2 — 2026-12-14

- Add an opt-in shared ACP daemon so concurrent OMP processes multiplex over one Antigravity ACP server instead of spawning an `agy` + `language_server` tree per session. Enable it with `"sharedDaemon": true` in `config.json` or `OMP_ACP_SHARED_DAEMON=1`, and tune idle shutdown with `OMP_ACP_SHARED_DAEMON_IDLE_MS` (default 900000, `0` disables). Daemons are isolated by state directory, upstream command, credential fingerprint, home directory, proxy and TLS settings; local clients authenticate with a per-daemon token over a 0600 Unix socket or loopback TCP, `/antigravity-acp status` reports daemon PID, client and session counts, and logout stops active daemons before clearing credentials. Fixed in [#69](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/69).
- Recognize managed macOS Keychain logins before opening a managed session, while keeping CLI-only credentials, file-mode profiles and logged-out profiles out of that fallback. Fixed in [#76](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/76).
- Stop the managed runtime from leaking temp directories when a session closes: end the ACP input stream before a forced kill, wait up to 15 seconds on Windows for the onefile bootloader to finish cleanup, skip managed cold spawns for background probes, and resolve `close()` when a forced kill fails. Fixed in [#78](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/78), reported in [#77](https://github.com/SenCha930511/omp-antigravity-acp-provider/issues/77).
- Replace the main session instructions in place when a session resumes instead of rebuilding the conversation. Active turns are published only after durable admission and permission confirmation, trusted checkpoints survive pre-dispatch failures, a turn keeps its lease and pending tools until dispatch settles, and relay results are deduplicated against committed history so a warm retry delivers them exactly once. Fixed in [#71](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/71).

## 0.4.1 — 2026-12-11

- Stop transient Windows console windows during background quota polling, login probes, and ACP startup. Native `agy.exe` now launches without the `agy-acp-cli.cmd` → `cmd.exe` hop, `cmdkey` probes and Windows quota children run with `windowsHide`, the CLI auto-updater is disabled by default with `AGY_CLI_DISABLE_AUTO_UPDATE=true`, and the quota probe no longer uses `detached` on Windows, which had cancelled `CREATE_NO_WINDOW`. Fixed in [#70](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/70), reported in [#68](https://github.com/SenCha930511/omp-antigravity-acp-provider/issues/68).
- Classify `agy 1.5.27` terminal `⚠` banners instead of leaking them as assistant output or failing hidden history seed steps as non-`OK`. Quota banners, gRPC `NOT_FOUND`/server errors, and `unknown model key` now map to the real failure; compact Go reset durations such as `83h59m20s` become ISO reset times; a poisoned session replays once on a fresh process. Fixed in [#67](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/67).
- Refresh development dependencies (`@earendil-works/pi-ai` 1.8.0, `typebox` 1.4.8), the pinned GitHub Actions toolchain, and the OMP CI test pin.

## 0.4.0 — 2026-12-09

- Keep OMP's local compaction summaries separate from the active ACP conversation. Warm ACP sessions can use fresh server-reported occupancy to guide automatic compaction, even when the saved OMP transcript is larger. An old occupancy measurement is not reused after tool or permission results.
- Request OMP compaction before replaying oversized history into a cold ACP session, with bounded recovery when compaction cannot reduce the replay enough. Configure the hidden history step limit with `maxColdSeedSteps` or `OMP_ACP_MAX_COLD_SEED_STEPS` (default 6, range 0–64). Warm turns and splitting a large current request aren't subject to this limit.
- Keep compaction summaries tool-free. Summary turns expose no OMP tools, use the ephemeral no-tools guidance, and cancel permission requests instead of parking them as OMP permission calls. Fixed in [#65](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/65).
- Report `gemini-4-neon` with a 1,048,576-token context window and a 65,536-token output limit instead of the conservative unknown-model floor. Fixed in [#64](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/64).

## 0.3.10 — 2026-12-08

- Fail closed on logout and credential removal. Every runtime must exit before shared session state is cleared, and a live process aborts logout instead of leaving a false signed-out state. Followed OMP logouts serialize with new logins, recheck the marker before each store deletion, and treat a failed Windows Credential Manager probe as unknown rather than absent. Managed runtime installs require SHA-256 integrity, reject hashless legacy records, and use exclusive stale-lock takeover.
- Harden process and update lifecycles. Supervisors terminate the agent process group on exit, process close fails when SIGKILL does not reap, managed activation is atomic with rollback, and login locks honor live PIDs. Account changes quarantine an undeletable catalog cache, invalidate startup discovery, and prevent a stale refresh from republishing the previous account's models.
- Correct protocol and usage accounting. `/usage` cancellation no longer depends on `cancel()` settling, reasoning tokens are not priced twice, unknown model IDs use the conservative 32,768/8,192 floor, OAuth callback waits time out, and initialize cancellation signals propagate. Tool fingerprints include Pi names, oversized MCP bodies return 413, and split API notices wait for a newline.
- Tighten release and offline verification. Marketplace checks clone the exact tag and require npm publication for the real release gate, packed assets must match exactly, and regression coverage includes the final-response usage call sites.

## 0.3.9 — 2026-12-08

- Keep warm ACP sessions across OMP's oldest-first `toolResult` pruning. When a completed prefix only loses pruned tool results, the adapter sends the next request without replaying the conversation; the prune marker, tool call ID, name and error status must match, and a changed or pruned-while-closed history rebuilds. The main and `/btw` sessions both use the checkpoint. Fixed in [#55](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/55).
- Reject duplicate ACP turns across rebased prefixes. A queued or active request that only differs by pruning, oldest-image eviction, same-instruction system deltas or tool updates now returns `invalid_input` instead of dispatching a second generation. `OMP_ACP_TRACE=1` records the route, reason and first mismatching message for rebuilds without conversation text, tool arguments, paths or session IDs. Fixed in [#55](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/55).

## 0.3.8 — 2026-12-08

- Keep startup model discovery off the `session_start` handler. A cold discovery can download the managed runtime or wait on an ACP process, and OMP bounds every extension handler at 30 seconds; awaiting it there timed out session start and left the session without its plugin hooks. The refresh now runs in the background and updates the catalog in place; `/antigravity-acp refresh` still forces one. Fixed in [#56](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/56).
- Stop an empty Windows `cmdkey /list` result from reading as a stored login. The command echoes the queried target in its header even when nothing is stored, so the presence probe matched the header and reported a login that was not there; it now requires the target to repeat inside the stored item's own credential block. This restores Windows CLI-only logins that the 0.3.7 presence check reported as signed out. Fixed in [#56](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/56).

## 0.3.7 — 2026-12-04

- Recognize Windows `agy` CLI logins stored in Credential Manager. The adapter checks the `LegacyGeneric:target=gemini:antigravity-acp` and `LegacyGeneric:target=gemini:antigravity` entries with `cmdkey` without reading their secrets. A presence-only entry no longer blocks a fresh login, and logout continues to leave Credential Manager untouched. Reported in [#48](https://github.com/SenCha930511/omp-antigravity-acp-provider/issues/48).

## 0.3.6 — 2026-12-03

- Keep a parent session's warm ACP runtime alive when a subagent starts, parks or wakes in the same OMP process. Extension instances now share one adapter engine per state directory while every host keeps its own conversation, routing and teardown; a subagent's `session_shutdown` no longer closes the parent's session, and the idle-runtime cap gains one slot per attached host. An explicit logout still drains every runtime for that state directory.
- Make hidden history seeding progress-aware and fail closed. Each step now has a 60-second inactivity deadline (`OMP_ACP_SEED_IDLE_TIMEOUT_MS`) and a 180-second hard cap (`OMP_ACP_SEED_MAX_TIMEOUT_MS`); thought chunks, acknowledgement text, usage updates and filtered retry notices renew only the inactivity window. Non-`OK` prose aborts immediately instead of burning the deadline, quota notices keep their reset time, and a failed seed always retires the partial session, including after quota exhaustion. `OMP_ACP_TRACE=1` adds content-free `[ACP seed]` timing and progress lines.
- Refresh development dependencies and lockfile transitive packages, including `@earendil-works/pi-ai` 1.7.0, `typebox` 1.4.7, and the Windows command-injection fix in `cross-spawn` 7.1.2.

## 0.3.5 — 2026-12-02

- Report `gemini-pro-orchestrator-neon` with its 1,048,576-token context window and 65,536-token output limit in `/model` instead of the conservative unknown-model floor. The orchestrator is advertised as a fixed selector without thinking levels, so it previously displayed 32,768 tokens.
- Add `native-tools search` for mixed tool routing. Web searches prefer Antigravity's native `search_web`, while reads, writes, commands and delegation stay on OMP `omp_*` tools. OMP `web_search` remains available as a fallback. The mode requires ACP 1.4.1+ and fails closed on older runtimes.

## 0.3.4 — 2026-11-26

- Keep the CLI `/usage` quota probe away from OMP's terminal. A profile without a login could make `agy -p /usage` open `/dev/tty` and consume the interactive session's keystrokes; the probe now runs detached with stdin ignored, and timeout, output-cap or abort stops signal its whole process group (SIGTERM, then SIGKILL for members that ignore it). The CLI login is synced into the isolated `antigravity-acp` profile before the probe, so CLI-only users get quota instead of an interactive sign-in, while an explicit logout still wins. Contributed by [@AurelioB](https://github.com/AurelioB) in [#38](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/38).

## 0.3.3 — 2026-11-20

- Add a prompt-cloak rule for the OMP 19.0.0 commit-guidance clause. `agy` refuses that sentence with `RESOURCE_EXHAUSTED (code 429)` while quota remains, so disabled-mode sessions now reword it before the system append. Reported in [#34](https://github.com/SenCha930511/omp-antigravity-acp-provider/issues/34).

## 0.3.2 — 2026-11-17

- Harden relay and turn-boundary delivery: carry a completed but unawaited relay result into the next OMP turn as history or a bounded `<tool_result>` envelope, settle batches at turn boundaries, preserve settled results across cancellation, refusal and non-quota failures, discard them on rewind, and keep late chunks from an expired auth attempt away from the replay writer. ACP tools now use `omp_*` names with `omp_await_result` as the relay control.
- Replay an expired-auth turn once on a fresh process, fail banner-only empty turns, classify `agy` diagnostic banners as turn failures, and keep a logout marker authoritative when CLI token sync runs. Auto-approve permission requests in headless or non-interactive OMP sessions, and group shared quota buckets while preserving five-hour limits.
- Add prompt-fingerprint cloaking for refused and quota wording, strip internal schemas and URLs from OMP system instructions before ACP dispatch, retain disabled native-tool mode through system-append routing, and remove the lean-agent spawn because `agy` hides session MCP tools from it.
- Resolve per-model context and output limits from a shared CloudCode-observed table, extend offline catalog limits and rates, and add `antigravity-acp-provider/*` to an existing non-empty OMP `enabledModels` whitelist on refresh.
- Keep bridged tool schemas RE2-safe and inside the `agy` MCP budget, reject ambiguous aliases, report missing required keys with the expected signature, and preserve parallel or out-of-order relay results.
- Add runtime-delivery, tool-delivery, tool-schema, model-limit, whitelist and headless-permission coverage, skip the POSIX mode assertion on Windows, and document the unofficial/at-your-own-risk status and generic bridge-source attribution.

## 0.3.1 — 2026-11-16

- Register the provider and API as `antigravity-acp-provider`. OMP 18.20 reserves `antigravity-acp` as a built-in API name and ships its own provider under that name, so the previous registration crashed OMP at startup with `ConfigurationError: Cannot register custom API "antigravity-acp": built-in API names are reserved.` Model references change from `antigravity-acp/<model>` to `antigravity-acp-provider/<model>`; update `enabledModels` whitelists and any pinned `--model` values. The built-in provider and this adapter can now be installed side by side. This release contains no other changes. The `v0.3.0` tag was never published; 0.3.1 is the first release with this fix.

## 0.2.4 — 2026-11-14

- Move post-publish `test:marketplace` verification after `github-release` and resolve the packed tarball to an unambiguous filesystem path for `npm publish`. The `v0.2.3` tag was created but failed pre-publish `release-verify` before npm publication; `0.2.4` ships the full release.
- Default `nativeTools` to `disabled` for strict OMP-only sessions (requires ACP 1.4.1+ with system-append support; `/antigravity-acp native-tools prefer` or `"nativeTools": "prefer"` restores ACP-native tools on older runtimes), and refer to Antigravity host instructions in the disabled-mode append override.
- Reduce bundle size, startup cost, and steady-state memory usage: lazy-load `unzipper` into `assets/zip-archive.mjs`, trim non-English `zod` locales from the runtime bundle, stream oversized prompt and history text chunks by string offsets (gating double-pass plan verification behind `OMP_ACP_PLAN_VERIFY=1`), read SQLite model steps in bounded batches with capped page cache and disabled mmap, lower the default idle runtime cap (`OMP_ACP_MAX_IDLE_RUNTIMES=1`), expire idle standby warmup connections (`OMP_ACP_STANDBY_TTL_MS=300000`), and release retained auth-context, compaction, and transcript-routing state.
- Harden startup auth, login coordination, quota discovery, and stream transport: coordinate concurrent Google sign-ins across OMP processes with a stale-safe login lock, fall back to Linux Secret Service metadata for `/antigravity-acp account` when `acp_token.json` is absent, retry transient startup session auth races, run quota discovery in an isolated temporary directory, consume queued NDJSON frames linearly without shifting the array, and classify protocol-wrapped `oauth2.googleapis.com/token` network/EOF errors (except `invalid_grant`) as transport failures with proxy hints.
- Harden CI and release verification (`check:portable`/`check:posix`, `scripts/verify-release-tarball.mjs`, reusable `release-verify.yml`, and `release-dry-run.yml`) and update development dependencies.

## 0.2.2 — 2026-11-14

- Publish the exact packed tarball through a filesystem path so npm does not parse the tarball name as a GitHub shorthand. The v0.2.1 tag was created but the release failed before publication; 0.2.2 is the first published 0.2.x release.
- Add an offline Gemini 4 Hydrogen catalog including `xhigh`, conservative known limits for advertised Claude/GPT-OSS models and partner-model fallbacks. An uncached first inference can discover the real server catalog, while offline/cached listing remains usable without starting ACP. Metadata adaptation: `@notmaddock` and `@00lllooolll00`.
- Preserve warm ACP sessions only across proven oldest-image evictions, retaining bounded image positions and digests without keeping image bytes. Bound every hidden history/request seed to 60 seconds, require an exact `OK`, and reject tool or permission attempts before the adapter dispatches bridged work; unsafe partial sessions are rebuilt. Adapted from `@ldfhhc`.
- Add read-only session SQLite accounting with `bun:sqlite` preferred on Bun and `node:sqlite` as fallback. Native response usage wins, per-session cursors and bounded WAL retries replace completed-step accounting only when no supplemental `/usage` query is running, and `OMP_ACP_USAGE=off` disables supplemental query and database accounting together. Adapted from `@00lllooolll00`.
- Add coordinated, opt-out standby warmup: initialization follows startup discovery and creates no throwaway session; the first binding rebinds the warmed transport only when runtime, cwd, permission and tool-policy identities match. Cache unchanged CLI binary stat metadata across operating systems, and allow 20 seconds for quota advertisement plus a bounded 1.5-second pre-close grace that cannot bypass process cleanup on abort. Adapted from `@00lllooolll00`.
- Harden fresh-login and logout synchronization. Automatic credential disable suppression has a bounded lifetime, cancelled or failed external Google login attempts clear only this login's suppression, and a confirmed-absent OMP marker cannot restore the logged-in API-key fallback. Existing re-login and failed-credential-removal protections remain in place.
- Add the `release:bump` helper for six synchronized version declarations and a tag-only release workflow that verifies offline tests, the packed tarball and npm trusted-publishing provenance before creating a GitHub release. The workflow is configuration, not evidence of an already published release. Release helper adapted from `@00lllooolll00`.
- Accept Google's standard OAuth authorization endpoints and AccountChooser redirects in headless login while preserving the Google host, allowed path, loopback redirect and state checks. Adapted from `@masred` in [PR #14](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/14).
- Harden turn and process boundaries found in the 2026-11-14 audit: keep completed relay results awaitable for one turn, enforce oldest-first image eviction across messages, scope compaction notices and auth gates to the owning session/channel, preserve stderr tails, validate config before writing, keep invalid context budgets from blocking registration, cancel timed-out `/usage` side turns without closing the warm connection, and return JSON-RPC parse errors from the MCP bridge. The default permission mode is now `follow`, which reads OMP's `tools.approvalMode` plus `--approval-mode`/`--auto-approve` overrides at startup and maps them to the ACP mode.
- Harden Windows install, ACP error handling and session source tracking: remove CALL so literal percent paths expand once, classify protocol failures, sanitize fallback causes and stacks, and reject intermediate symlinks before tracking a session source.

## 0.1.44 — 2026-11-13

- Harden MCP tool calls and failure text. Habitual alias arguments (`path` for `file_path`) are renamed only when the tool schema makes the mapping unambiguous, missing required keys and the expected tool signature are reported in one actionable error instead of a bare schema failure, loopback addresses are always appended to `NO_PROXY`/`no_proxy` when a proxied environment is detected so the loopback MCP bridge never routes through an external proxy, and OAuth material (authorization URLs, sensitive query values, bearer tokens, `code_challenge`/`access_token` pairs) is redacted from classified failure messages while diagnostics like `exit code=1` survive.
- Send ACP `session/cancel` immediately on explicit user cancellation instead of waiting for the steering grace. Queue steering still holds the active turn, and the graceful drain and checkpoint reuse semantics are unchanged.
- Add API-equivalent rates for newly advertised Gemini 4 Hydrogen, Claude Opus 5.5, Claude Sonnet 5.5 and GPT-OSS 120B models. ACP does not advertise pricing metadata, so the adapter uses a model-ID rate table and applies it to both catalog cost display and usage estimates.
- Attempt one background model refresh on the first OMP session start after the plugin loads. The cached catalog remains usable when login or ACP startup fails, and `/antigravity-acp refresh` still forces an immediate refresh.
- Prefer a usable `agy` CLI over the managed runtime in `auto` mode, even when the CLI is older, and use the CLI's `/usage` command for quota. `runtimeSource` can pin `cli` or `managed`, and a pinned source fails instead of downloading the other channel.
- Harden release and CI checks: a new `check:versions` script verifies all six release version declarations agree, the pull-request workflow runs it with its own tests, and OMP session-switch tests wait for the cleanup registry JSON to initialize so partial lock directories cannot fail Linux runs.

## 0.1.43 — 2026-11-11

- Add `/antigravity-acp quota` live quota reporting through a separate short-lived ACP session. Concurrent reads share one request, snapshots are cached for 60 seconds, managed ACP is preferred when the CLI lacks `/usage`, and temporary-session usage is excluded from adapter accounting. Quota exhaustion is classified as non-retryable with an optional reset time.
- Stop reporting cumulative ACP billing counters as context occupancy. When the runtime sends no `usage_update`, the adapter estimates the full OMP context (system prompt, retained messages and tool schemas) with `estimateTransferTokens`, sets `usage.contextTokens` with `contextTokensSource: "estimate"`, and leaves `input`, `cacheRead` and `output` intact. Server-reported occupancy still wins. This prevents OMP's experimental context management from treating a multi-turn `cacheRead` total as a single prompt and triggering a false `experimental-context-rollover-retry`.
- Harden transcript routing and lifecycle handling across `/fresh`, branch, fork, resume and shutdown. Source identity is now proven by the exact session file and owner generation; failed or late replacements cannot resurrect stale routes, duplicate mappings fail closed, and shutdown closes every routing identity while preserving teardown errors.
- Make `/antigravity-acp` status, account, usage, quota, context, cleanup, diagnostics and tools output readable sections instead of raw JSON. Tool omissions retain their reasons, context settings show shared defaults and effective model limits separately, and diagnostics report count/median/max only for populated stages.
- Reduce hot-path allocations and repeated disk work: cache saved-session counts by file stat, group diagnostics samples in one pass, avoid unnecessary message-array copies, and predict history chunk bytes before rendering. Add offline tests for quota, context rollover, managed-context launch and session shutdown cleanup.

## 0.1.42 — 2026-11-10

- Preserve the selected CLI profile when `AGY_ACP_BIN` already points at the adapter's own generated wrapper. A second extension instance now re-detects the CLI version and refreshes the runtime record instead of treating the wrapper as an explicit environment override, so CLI 1.5.3 `yolo` remains mapped to wire `default` plus `--dangerously-skip-permissions` and `auto_edit` remains `accept-edits`. A non-wrapper explicit `AGY_ACP_BIN` still keeps its original behavior.

## 0.1.41 — 2026-11-10

- Adapt permission negotiation to the official CLI ACP 1.5.3 vocabulary. `auto_edit` maps to `accept-edits`, while `yolo` selects wire mode `default` and launches through the CLI's official `--dangerously-skip-permissions` flag. Managed ACP 1.4.5 keeps its native `auto_edit` and `yolo` modes, explicit `AGY_ACP_BIN` stays untouched, and a mode change recreates the runtime so auto-approval cannot leak into a later request.
- Restore OMP tools when CLI ACP 1.5.3 omits `mcpCapabilities` despite supporting HTTP MCP discovery and `tools/list`. Normalization applies only to the verified official 1.5.3+ identity and preserves explicit `http: false` and unknown runtimes.
- Harden CLI source selection and wrapper validation, preserve the selected routing session ID, report requested and wire permission modes separately, and add offline plus no-inference live compatibility probes.

## 0.1.40 — 2026-11-10

- Accept the official Antigravity ACP 1.5.3 agent name `Antigravity ACP Server` alongside `antigravity-acp`. Disabled native-tool mode still requires version 1.4.1 or newer and `systemPrompt.append`, sends `enabledTools: []`, and rejects unknown identities. This restores hard native-tool filtering when OMP selects the 1.5.3 CLI server.

## 0.1.39 — 2026-11-10

- Plan cold-history prompt chunks from prefix byte metrics instead of rendering every candidate. Accepted boundaries and the first rejected candidate still render through the original path, so output and overflow behavior stay exact; a corrupt historical image attachment mapping now fails before transport. Exhaustive range tests cover small and large histories.
- Add a focused test-file filter to `npm test`; unknown or empty filters fail instead of silently running nothing.
- Add a reproducible seven-scenario context-transfer benchmark. On Node 26.13.0 the 500-record fixture drops from 16.031 ms to 4.202 ms and the 239-image fixture from 39.008 ms to 4.286 ms; these measure prompt preparation only.

## 0.1.38 — 2026-11-09

- Pin the CLI wrapper's ACP storage to the managed runtime's tree. The `agy` CLI binary defaults its ACP server to `--app_data_dir=antigravity-cli`, which mixed adapter sessions with personal CLI chats and put them outside session cleanup's tracked tree; the generated `agy-acp-cli.sh` now passes `--app_data_dir=antigravity-acp` (the managed `.par`'s own default), so CLI-launched sessions land in `~/.gemini/antigravity-acp/` where cleanup and ownership tracking operate, while personal `agy` chats in `~/.gemini/antigravity-cli/` are never read or deleted. Existing wrappers rewrite themselves on the next startup.
- Document the two ACP server channels, the selection order (`AGY_ACP_BIN` override first, newer server version wins, managed runtime as fallback with automatic download) and the storage layout in the README and AGENT_INSTALL.md.

## 0.1.37 — 2026-11-09

- Complete `/antigravity-acp` in the OMP input. Typing the command plus a space lists every subcommand with its description, fixed argument values (`permissions`, `cleanup`, `debug`, `diagnostics`, `native-tools`, `usage`) filter as you type, and `context set` completes `default`, the cached model IDs and the setting keys. Requires OMP 18.x, which forwards an extension command's `getArgumentCompletions` to its autocomplete.
- Auto-select the newest ACP server. When the `agy` CLI on PATH reports a newer `acp` subcommand version than the registry-installed runtime, the adapter writes an `agy-acp-cli.sh` wrapper into its state dir and routes the launch through upstream's `AGY_ACP_BIN` override, so models that ship in the CLI first (Claude Opus/Sonnet 5.5, GPT-OSS) appear without manual setup. An explicit `AGY_ACP_BIN` always wins, every OMP process re-evaluates the choice, the decision lands in `acp-runtime-source.json`, and Windows stays managed-only because the wrapper is a POSIX script.


## 0.1.36 — 2026-11-08

- Drop agy's transport-retry and output-cap continuation notices from the assistant transcript. A split notice is held until the next chunk settles it, and a thought chunk releases a held prefix that was model text.
- Classify ACP failures into auth, quota, rate-limit, context, timeout, server, transport and protocol. OMP now sees account exhaustion as non-retryable while a transient throttle keeps its retry path.
- Disable Node's MCP bridge keep-alive, request and header timeouts so a long parked tool call is not cut off by the HTTP server defaults.
- Coalesce concurrent `/usage` reads. The query is a per-turn delta baseline, so it is not TTL-cached.
- Continue a turn that ends at the model's output limit on the same ACP session, up to three times. If agy already reported its own output-cap continuation, the adapter skips its own continuation. `OMP_ACP_MAX_CONTINUATIONS=0` disables the loop.
- Relay a tool call that outlives `OMP_ACP_TOOL_RELAY_MS` (default 85000, `0` disables, otherwise 5000 through 165000) instead of holding the MCP request open. The model calls `pi_omp_await_result` on a separate control MCP server and receives the same original result. A result that arrives after the ACP turn ends is replayed in a fresh turn, never delivered as a second tool execution.
- Correlate permission requests by session, turn and `toolCallId` with structured `mcpServerName`/`mcpToolName` metadata. A conflicting update, a previous-turn id, or a permission-before-update that claims MCP identity fails closed with `reject_once` when available, otherwise `cancelled`. Normal requests still go through OMP's human review.
- Keep the bridge's MCP `tools/list` on the current OMP tool set. The offline wire test covers add, remove and restore on one warm ACP session; a live agent re-list against official agy is not claimed.
- Report a `refusal` stop reason as an explicit provider refusal. An empty `end_turn` remains tolerated for OMP's warm `/retry` path.
- Add a multi-session fake ACP server with a real loopback MCP client, plus wire tests for tool calls, parallel relay results, cancellation, permission identity, refusal, notice flushing and bounded runtime shutdown.


## 0.1.35 — 2026-11-08

- Keep ACP `plan` and tool status updates out of the model thinking stream. Only `agent_thought_chunk` text reaches `thinking_delta`; debug tool status still travels through OMP notifications.
- Disable supplemental synchronous `/usage` queries by default. ACP `usage_update` still supplies context occupancy, and `/antigravity-acp usage auto` restores the detailed query.
- Shorten `TOOL_ROUTING` while keeping the native-tool approval rule. Modern ACP removes the legacy routing copy from the instructions resource.
- Keep idle ACP runtimes warm for 15 minutes by default. `OMP_ACP_IDLE_TIMEOUT_MS=0` still keeps them until OMP exits.



## 0.1.34 — 2026-11-08

- Restore the missing `showAcpUpdate` import in `TierConnection`. Without it, normal ACP `agent_message_chunk` and `usage_update` notifications threw `ReferenceError`, so OMP saw usage but no text or tool calls and eventually reported an empty stop after its retry cap.
- Clear `TranscriptRouting` ambiguity after the last pending stream is consumed, and make the credential watcher use the latest OMP context instead of the context that first installed it.
- Give a slow `session/cancel` RPC the natural-completion grace instead of treating the send deadline as a failed cancellation; hold a runtime lease while `status`/`tools` snapshot a runtime; skip advertised catalog models whose selector is unavailable instead of failing the whole refresh.
- Keep oversized system instructions in the final prompt when they cannot share a seed step with its acknowledgement, and accept future `/usage` categories as long as the known counts do not exceed the reported total.
- Preserve `TOOL_ROUTING` in the system-instruction fingerprint so legacy prompt mode cannot keep a warm session after the routing text changes, and route catalog discovery through the adapter's connection factory.


## 0.1.33 — 2026-11-08

- Split a single oversized current user request into hidden request seed steps and a final request part, so messages above the official 188,000-byte per-step limit no longer fail immediately. UTF-8 boundaries, images, usage accounting and wire/image budgets are preserved, and oversized historical text records are chunked on cold replay.
- Surface server-owned ACP compaction as a one-shot OMP notice, align ACP context occupancy to OMP's configured window, and retire a compacted binding only when a tool or permission is parked.
- Keep warm ACP sessions across volatile system reminders, tool-set changes, normalized assistant boundaries and common session transitions; tighten cleanup leases, transcript routing and checkpoint restoration.

## 0.1.32 — 2026-11-06

- Default to queue steering (`OMP_ACP_STEER_MODE=queue`): a new OMP message waits for the active ACP turn and continues on the warm session with only the unseen delta, instead of interrupting the turn and risking a cold replay that can trigger OMP compaction. `OMP_ACP_STEER_MODE=steer` restores immediate interruption; tool/permission boundaries still use the bounded steer drain. Acknowledged `session/cancel` notifications now wait for the terminal response before deciding whether reconstruction is needed.
- Refuse to start ACP for inference or `/antigravity-acp refresh` when no local Google login is available. The adapter now reports "run /login" instead of leaving the message pending while `session/new` opens an interactive consent flow.
- Ignore OMP's date/cwd reminder in the instruction fingerprint, and distinguish system-only changes from conversation changes, so a changed reminder or an unchanged parked continuation cannot force an unnecessary full replay.
- Keep the warm ACP session when the OMP tool set changes during a parked tool/permission continuation or at a steer boundary, instead of rebuilding solely because the projected tool schema changed.
- Fall back to the structured error `message` when ACP omits `details`, preserving the server's diagnostic text.

## 0.1.31 — 2026-10-31

- Treat an identical resend as OMP `/retry` and regenerate on the warm ACP session instead of rebuilding cold: when the incoming context exactly matches what the session already accepted (the retry drops the generated answer from the OMP branch), the adapter now sends a compact regenerate nudge that restates the original request, keeping every retry off the full cold-replay path that could exceed the 188,000-byte per-step guard and force OMP compaction. Edited prefixes, missing partial answers and other unsafe boundaries still rebuild as before, and the regenerated answer becomes the expected boundary so follow-up turns stay warm.

## 0.1.30 — 2026-10-31

- Keep the warm ACP session when a steer lands on a tool boundary and the superseded turn ends by the server's own budget (`max_turn_requests` / `max_tokens`) instead of a clean `end_turn`: the drain and cancellation checkpoint now accept those terminal reasons, so the next request continues with only the unseen delta instead of a cold replay that exceeds the 188,000-byte per-step guard and forces OMP to compact the conversation.

## 0.1.29 — 2026-10-31

- Reuse the warm ACP session when steering on servers without `session/cancel` (verified `agy_acp_server` 1.4.3 returns `-32601`): hold the caller's abort, keep the transport open so the superseded turn ends naturally, freeze message/thought/tool/plan updates so the retained partial output matches the checkpoint fingerprint, and send the new request as a warm delta instead of a full cold replay that could trip the 188,000-byte per-step guard and force OMP compaction. The grace is activity-aware — long thinking or tool loops keep extending it — and only a silent gap beyond `OMP_ACP_STEER_GRACE_MS` (default 60000 ms, `0` restores the old rebuild) or the absolute `OMP_ACP_STEER_GRACE_MAX_MS` cap (default 300000 ms, `0` uncapped) falls back to cold reconstruction; the vendored progress watchdog stays the outer safety net.

- Let `balanced` cleanup reclaim a still-mapped conversation once its last activity exceeds `idleDays`, after proving unique ownership and removing the mapping first; the next turn rebuilds from OMP history. `conservative` and `timeout` keep mapped sessions, and live leases or ambiguous mappings still preserve them.
- Keep cleanup working when one OMP journal is unreadable: an empty or truncated `.jsonl` now marks the relocation scan incomplete instead of aborting it for every session, and an incomplete scan can never prove a missing source was deleted.
- Always release a session's one-shot registration when its runtime teardown fails, instead of skipping the unbind because one closing promise rejected.
- Strip every advertised effort suffix (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) before API cost lookup, from the same shared list the catalog uses, so `-max` and `-minimal` variants are no longer unpriced.

## 0.1.28 — 2026-10-30

- Make the macOS keychain path asynchronous with explicit outcomes: present, confirmed absent only for the not-found exit with matching stderr, and rejection with fixed credential-free messages for every other failure, so timeouts or permission errors can no longer be reported as signed out or as successful credential removal.
- Refuse a fresh Google login when durable keychain removal cannot be confirmed, instead of silently reusing a possibly retained previous-account credential.
- Re-check the OMP credential marker immediately before the followed logout deletes the keychain entry, and refresh the watcher state inside the command-logout guard, so a quick re-login after `/antigravity-acp logout` cannot have its new keychain credential deleted by a stale deferred logout.
- Surface followed-logout failures as one fixed error notice instead of unhandled promise rejections, including on the busy-retry path.
- Retry transient `ELOCKED` cleanup-registry contention with a bounded 5-second budget on the resume/load path only, keeping warm native session restoration under short lock races; every other path still fails fast with the original error identity.
- Compute the pending-prefix fingerprint once per dispatch in the supersedes-continuation path (previously twice) and index source-tracking mappings in one scan inside the cleanup transaction, with behavior-equivalence and call-count regressions.

## 0.1.27 — 2026-10-30

- Add an optional balanced cleanup preset with orphan retention, minimum recovery windows, soft budgets and reclaimed-byte reporting; preserve the existing default policy and OMP history.
- Retire saved owned one-shot mappings only on OMP's explicit final release, after runtime teardown, including after idle eviction; preserve newer/shared mappings and gate reused routing IDs through cleanup.
- Honor OMP provider close/release hooks across fresh routing IDs, side requests and adapter reloads; wait for teardown and block stale deferred dispatch.
- Project OMP tool declarations before hashing so mutable host state cannot trigger history replay; preserve array system-prompt paragraphs.
- Prevent concurrent identical transcript snapshots from dispatching twice while allowing identical text in a later user turn.
- Rebuild ambiguous session mappings, clear previous-account mappings on fresh login, and rebuild when cwd or a parked prompt's model changes.
- Add built-runtime transition regressions and an optional offline integration using real OMP RPC and process restart. See the session transition audit.
- Preserve warm idle runtimes when acquiring active work, reduce LRU temporary allocations, and await teardown across concurrent global shutdowns.
- Validate complete checkpoint mappings before cleanup and release obsolete in-memory activity entries.
- Keep catalog projections, settings and lookups consistent; restore source limits when overrides are removed and publish refreshes only after successful persistence. Reuse fallback catalogs when the cache is absent.
- Reject oversized history during serialization, avoid argument-spread stack overflows, and count escaped resource text in wire budgets without copying image base64.
- Reject overflowing idle timers, surplus command arguments and inherited context-setting keys; safely handle model names that match object methods.
- Add offline regressions and a before/after resource benchmark with 256 equivalent prompt fixtures. See the resource audit for measurements and limits.
- Cancel any pending followed logout when a fresh Google login succeeds and restore the config apiKey fallback, so command-driven re-login cannot be undone by a stale deferred logout; make login and command logout remove the macOS keychain credential durably.
- Close five conservative-mode session leaks: discard discovery/login/verify sessions, retire replaced, unrestorable and mode-mismatched saved mappings, and release pre-acquired cleanup leases when session restore fails, while keeping usage baselines while prompts are active.
- Wait for in-flight teardown of previously visited sessions in the same scope during `session_shutdown`, so a synchronous OMP close cannot outlive the final registry flush.
- Persist permission and native-tools settings before mutating live state or closing runtimes, so a failed disk write cannot desynchronize runtime and on-disk configuration.
- Skip background cleanup scans when a turn confirmed nothing for replacement, avoiding a full directory walk after every ordinary response.
- Publish a slimmer npm tarball (37 files instead of 75) by excluding vendored sources and build scripts from the package.

## 0.1.26 — 2026-10-29

- Wait for the retiring ACP process to exit during binding drop before releasing the session lease, preventing lock contention (`This OMP session is already open in another ACP runtime`) during history compaction or reconstruction.
- Memoize lease releases to ensure idempotent cleanup.
- Add `closeIdle` runtime cleanup and protect OAuth login bindings with session lease.
- Add offline regression tests for compaction lease handoff and idle runtime cleanup.

## 0.1.25 — 2026-10-29

- Vendor `pi-antigravity-acp-provider 0.1.15` source under `extension/vendor/pi-antigravity-acp-provider` (MIT) instead of npm dependency. All imports, build and test scripts now point to local vendor for direct modification. Updated docs and added required runtime deps (`@agentclientprotocol/sdk`, `@modelcontextprotocol/sdk`, `unzipper`, `zod`).

## 0.1.24 — 2026-10-29
- Keep session ownership if ACP shutdown times out and release it only after the process actually exits. Add an offline regression for the timed-out shutdown and subsequent handoff.

## 0.1.23 — 2026-10-29

- Hold a cross-process session lease through restoration and warm runtime lifetime, preventing simultaneous ownership of a single OMP session. Losing the lease closes its ACP connection; restart all older OMP processes to participate in coordination.
- Use OMP's active agent directory for adapter state, so named profiles and custom agent directories do not share mappings or settings. Existing default state remains in place; other profiles reconstruct mappings from their OMP history on first use and use their own settings.
- Refuse to read or overwrite a registry containing malformed or unsupported individual records, preserving the original file for recovery.
- Add offline regressions for separate-process lease exclusion, runtime handoff and lost ownership, profile paths, and unsupported records.

## 0.1.22 — 2026-10-29

- Fix a regression in 0.1.21 that held continuation ownership until the entire ACP prompt finished, rejecting normal later tool/permission batches as already in progress. Release ownership after attaching the writer and delivering the current batch, while retaining protection against overlapping duplicate callers.
- Add built-runtime regressions for consecutive tool batches, consecutive permissions and mixed tool/permission sequences within one prompt, including immediate continuation without an event-loop delay.

## 0.1.21 — 2026-10-29

- Reject oversized ACP step text before inference so cold replay after plan refinement cannot silently lose the newest request or recent decisions. Keep the server step limit independent of model-window, wire and image budgets, and report context overflow for OMP's existing compaction recovery.
- Persist a versioned in-flight marker before prompt dispatch and clear it only with a successful terminal checkpoint. Rebuild uncertain/legacy mappings, retire unknown prompt failures, preserve known-good sessions on local preflight failures, and prevent late dispatch after shutdown.
- Claim tool and permission continuation ownership before asynchronous work so duplicate callers receive an explicit error instead of orphaning the first response stream.
- Invalidate incomplete tool/permission-result fallbacks, conditionally remove old mappings, and prevent retiring turns from repersisting them while teardown completes.
- Reconstruct when a retained completed assistant answer changes or disappears; preserve normal warm reuse and normalize empty completed-answer fingerprints.
- Add built-runtime plan-refinement coverage and an optional offline integration with OMP's adaptive summary windows.

## 0.1.20 — 2026-10-21

- Reconcile verified deleted OMP journals with owned ACP sessions: preserve live/moved/unknown sources, confirm absence across checks, remove mappings conditionally and honor cleanup off/conservative/timeout modes.
- Validate the outer tool-projection cache against tool values, including in-place name/schema/array edits, before reusing bridge schemas and prompt guidance.
- Protect saved mappings and live leases during asynchronous session cleanup; add soft count/byte budgets, orphan grace, bounded background batches, lifecycle retries and status accounting. Conservative mode remains the default.
- Limit idle runtimes with an LRU cap (default two), deduplicate concurrent catalog discovery/refresh and remove stale catalog entries.
- Add opt-in timing diagnostics with 128 in-memory samples, disabled by default and without conversation content.
- Bundle required upstream code and supervisor assets into a standalone package with no production dependencies; verify clean installation and offline OMP loading. The separately downloaded Google runtime is unchanged.
- Cache value-validated system/tool fingerprints across regenerated containers, with per-runtime memory limits and teardown clearing; preserve exact digests and schema-mutation detection.
- Replace blocking session-registry writes with asynchronous locked merge/atomic-rename transactions. Await cancellation checkpoints, initialization and active writes at lifecycle boundaries; prevent mode-change/queued-request deadlocks.

- Reuse large-message history fingerprints only after validating independent value snapshots, preserving SHA-256 compatibility and post-await continuity checks. Small/complex/unsupported messages retain the original algorithm; weak keys release discarded history.
- Add built-runtime digest compatibility, mutable-history cancellation regressions and offline timing/memory probes.

## 0.1.19 — 2026-10-21

- Prevent new or edited user requests from being swallowed by a pending tool/permission continuation after interruption.
- Reuse ACP sessions after acknowledged cancellation when accepted history and partial output match; queue new requests behind cancellation and rebuild only on uncertain/edited state or forced close.
- Persist cancellation checkpoints across idle restoration and skip supplemental usage queries on cancelled turns.
- Separate replayed history from the current request explicitly and label cold tool handoffs as work already in progress.
- Restore missing context-setting imports after the command refactor and include command/continuity regressions in the required checks.


## 0.1.18 — 2026-10-21

- Removed the macOS keychain secret read behind the Google account email display. When Antigravity stores its OAuth token in the keychain (no token file), every `/antigravity-acp account` or login confirmation read the keychain item's secret via `security find-generic-password -w`, which pops the macOS keychain password dialog each time because the security CLI is not in the item's ACL. The adapter never reads that secret now: the email still appears when the ACP token file exists, and `/antigravity-acp account` reports `signed in (token in macOS keychain; email not read)` instead, using prompt-free attribute lookups only.

## 0.1.17 — 2026-10-21

- Lazy command handling: `/antigravity-acp usage`, `refresh`, `account` and permission validation no longer instantiate an idle AntigravityRuntime; `account` reports the saved-session count and requested permission mode from stored state, and logout completes even when the runtime pool is empty (session store and credentials are cleared directly instead of creating a runtime just to log it out).
- Strict command validation: unknown subcommands and stray arguments (`/antigravity-acp unknown`, `permissions invalid`, `refresh extra`, `tools extra`, `status extra`) now fail with explicit usage errors before any runtime work instead of silently falling through to the status display.
- Hot-path and I/O savings: `buildPromptParts` reuses fully resolved context policies on the runtime hot path and stops shallow-copying message blocks or merging image arrays; `SessionCleanup` caches its policy by mtime+size and verifies the cleanup root once per collect; `CatalogStore` deduplicates `fetchDynamicModels` by cache-file stat and settings identity; the tool projection cache also hits when the host passes an equal-but-new tool array; `TierConnection` usage captures are keyed per session so concurrent `/usage` queries cannot clobber each other.
- Shared helpers: one logout summary formatter, one `saveToolPolicy` writer, and one `splitLegacyEffort` parser replace their duplicated copies.
- TypeScript rule compliance: adapter sources no longer use `ReturnType<typeof …>`, the `new Promise` constructor or `as unknown as RuntimeBundleView` casts; the runtime pool is typed directly as `SessionRuntimePool<RuntimeBundleView>`.
- Faster test builds: `scripts/test.mjs` externalizes node_modules packages and enables code splitting, keeping the pinned upstream TypeScript bundled (Node cannot type-strip TypeScript inside node_modules). `extension/runtime.mjs` deliberately keeps its full bundle because OMP's marketplace launcher cannot resolve bare package imports in its dynamic-import subgraph.
- Adds `test/commands.test.ts` covering no-runtime reporting and usage-error validation for the command handler.

## 0.1.16 — 2026-10-21

- Fix the 0.1.15 marketplace regression where the adapter failed to load with `Cannot find package '@agentclientprotocol/sdk'`: the refactor had `catalog-store.ts` import `TierConnection` from the unbundled `tier-connection.ts` source, pulling the pinned upstream sources into OMP's launcher import path where OMP's extension loader cannot resolve bare package imports. `TierConnection` is imported from the prebuilt `extension/runtime.mjs` bundle again, keeping the load-time graph bundle-only.
- Add a load-time graph test (`npm run test:graph`, part of `npm run check`) that fails if any module reachable from `extension/index.ts` bare-imports a package, so upstream-dependent sources can never re-enter the launcher path unnoticed.

## 0.1.15 — 2026-10-21

- Internal hardening refactor with no behavior change: auth watching, logout following, catalog management, and command handling moved into focused modules (`auth-sync.ts`, `catalog-store.ts`, `commands.ts`), atomic JSON writes and file-error handling deduplicated into `fs-atomic.ts`, and `any` types replaced with explicit interfaces across the adapter.
- Fix a cross-session usage-capture leak: supplemental usage queries now scope captured agent message chunks to the session that requested them, and a finished query no longer clears a newer concurrent capture.
- Throttle session-cleanup registry touches to at most one disk write per minute per session, flushing pending timestamps on the next registry transaction or cleanup collect.
- Keep the upstream build patches byte-identical while making them data-driven, and estimate transfer tokens from UTF-8 byte counts instead of a per-character scan (identical results for ASCII and CJK text).

## 0.1.14 — 2026-10-21

- Stop OMP's `/logout` from reporting `antigravity-acp is still authenticated via provider config (fallback)`: when the marker credential is removed, the adapter synchronously unregisters and re-registers the provider without the non-secret config apiKey, so OMP finds no remaining auth source and the catalog correctly hides until the next `/login`.
- Keep the config fallback for fresh profiles that never stored a marker, and restore it whenever a marker is stored again, so first-run model listing and `/login` continue to work as before.

## 0.1.13 — 2026-10-21

- Show the signed-in Google account: `/antigravity-acp account` extracts the email claim from the ACP server's stored id_token (token file first, then the ACP keychain item), logins record it on OMP's marker credential so OMP's account list can label it, and login confirmations name the account.
- Only the ACP-owned keychain item is ever read; the agy CLI's separate item stays untouched, and token bytes are never logged or persisted.

## 0.1.12 — 2026-10-21

- Always start a fresh Google sign-in for OMP `/login` and `/antigravity-acp login`: stored credentials and this process's old-account servers are dropped first, so a new server process cannot silently reuse the saved login and keep the previous account.
- Remove the macOS keychain entry durably at logout: wait for this adapter's ACP server processes to fully exit, then verify the deletion, retrying when a dying server flushes its token back.
- Report logout results in one line; `/antigravity-acp account` keeps the details.
- Display `/antigravity-acp account` in the upstream provider's status wording (Authentication, credential-storage preflight, permission mode, active bindings) plus OMP-specific marker lines, replacing the JSON dump.

## 0.1.11 — 2026-10-21

- Follow OMP's `/logout`: when the stored marker record is removed, automatically finish the Antigravity-side logout (close this process's ACP runtimes, clear saved sessions, delete the local token file and settings auth choice, remove the macOS keychain entry) and confirm with a notification.
- Never trigger that cleanup for automatic credential soft-disables, self-removal by `/antigravity-acp logout`, or a quick re-login after removal; defer it while Antigravity requests are active.
- Add `OMP_ACP_FOLLOW_LOGOUT=0` to keep OMP's `/logout` limited to removing the marker record.
- Extend the offline auth-command suite with credential-store watch scenarios.

## 0.1.10 — 2026-10-21

- Add `/antigravity-acp account` to inspect authentication state on both the OMP and Antigravity sides, including the macOS keychain entry and saved ACP session count.
- Add `/antigravity-acp login` to run the Antigravity Google authorization in a command dialog, and `/antigravity-acp logout` to clear Antigravity credentials, saved ACP sessions, the macOS keychain entry and OMP's marker record in one step; logout refuses to run while requests are active.
- Keep OMP `/login`/`/logout` semantics explicit: OMP removes only its non-secret marker record, while the adapter command performs the complete local logout.
- Add an offline auth-command regression suite with isolated `GEMINI_HOME`, stubbed keychain and stubbed OAuth flow.

## 0.1.9 — 2026-10-20

- Add persistent `off`, `conservative` (default) and `timeout` ACP session-cleanup modes with a configurable idle deadline.
- Delete only adapter-owned local session databases, SQLite sidecars, metadata and per-session brain artifacts; never adopt unidentified pre-existing sessions.
- Conservative cleanup waits for a successful replacement turn and release of all participating OMP/ACP process leases. Discovery sessions are explicitly disposable.
- Keep normal shutdown/idle restoration intact; add cross-process locking, path/symlink guards and failure-safe retries.
- Add filesystem, policy-command and built-runtime reconstruction regressions without Google inference.

## 0.1.8 — 2026-10-20

- Separate estimated token budgets from wire payload and image size limits; remove the erroneous context-window-to-byte clamp.
- Add persistent default/per-model context settings and `/antigravity-acp context` inspection/update commands.
- Add `/antigravity-acp usage auto|off`, retaining context occupancy when supplemental statistics are disabled.
- Emit recognizable local context/payload overflow errors for OMP recovery and document provider-specific compaction thresholds.
- Verify actual OMP automatic compaction with Flash and a synthetic occupancy trigger; benchmark usage-query latency over six Flash turns.

## 0.1.7 — 2026-10-20

- Replace the 32,000-character reconstruction cutoff with bounded full-history transfer, explicit overflow errors and historical image attachments.
- Read official advertised `/usage` totals and attach per-turn main-agent token deltas, including thinking output; mark absent cache metadata unknown.
- Supply ACP context occupancy independently of aggregate consumption through OMP's `usage.contextTokens` field.
- Reclaim idle runtimes after five minutes while protecting active streams, pending tools and permissions; preserve server session restoration.
- Stabilize tool ordering and context resource identifiers to avoid unnecessary prefix changes, without promising backend cache hits.
- Add offline regressions, Flash-only continuity/resource measurements and opt-out performance settings.

## 0.1.6 — 2026-10-20

- Rename the project, npm package and marketplace plugin to `omp-antigravity-acp-provider`.
- Preserve the `antigravity-acp` provider ID, commands, configuration and session paths.
- Retain upstream fork attribution.

## 0.1.5 — 2026-10-20

- Hide duplicate ACP tool-status lines by default; `/antigravity-acp debug on|off` controls their display immediately without recreating the connection.
- Preserve normal OMP tool calls/results, real thought events, plans and SDK progress watchdog updates.
- Persist the debug option independently of native-tool filtering and retain existing 0.1.4 policy files.
- Add presentation, settings and live same-session debug-toggle checks.

## 0.1.4 — 2026-10-20

- Append OMP tool-routing instructions to the official ACP system prompt and eagerly load pi-bridge tools on supported runtimes.
- Add `/antigravity-acp native-tools prefer|disabled` with an independent OMP policy file. Default to prefer; disabled mode filters native built-ins and fails closed on incompatible runtimes.
- Apply session metadata to new/load/resume, preserving routing after model changes and clearing persisted native-tool filters when returning to prefer mode.
- Add offline routing/policy regressions, explicit live metadata/restoration probes, and research reports distinguishing absent server thought output from client display behavior.

## 0.1.3 — 2026-10-20

- Add npm ecosystem/resource keywords used by zmarketplace to discover OMP extensions.
- Clarify the package description and document zmarketplace search and OMP installation.
- Keep adapter runtime behavior unchanged from 0.1.2.

## 0.1.2 — 2026-10-19

- Discover all server-advertised ACP models without a Gemini-only whitelist, including grouped model selectors and legacy catalogs.
- Read thinking options per model and preserve every advertised OMP-compatible effort, including off, minimal, xhigh and max.
- Migrate existing cached catalogs on refresh; use conservative metadata and unconfigured cost placeholders for unknown models.

- Add the GitHub-hosted sencha-plugins OMP marketplace and a source launcher for the published adapter.
- Prepare production dependencies atomically on first load and reuse the cache offline afterward; npm install scripts and unnecessary Pi CLI peers are disabled.
- Add marketplace provisioning regressions and an isolated end-to-end install/uninstall check.

## 0.1.1 — 2026-10-19

- Make the derivative fork relationship, upstream authorship and OMP-specific modification scope explicit in the README, package metadata and third-party notices.
- Prepare a public npm package with a prebuilt runtime, portable asset resolution, bundled dependency notices and installation instructions.
- Add repository links and publication-time checks.

## 0.1.0 — 2026-10-19

- Extract the locally verified OMP adapter into a portable source project.
- Support official ACP model and thinking selectors for Argon and Flash.
- Keep startup and model listing offline with cached discovery.
- Prefer OMP tools through the authenticated MCP bridge.
- Estimate API-equivalent token costs separately from subscription charges.
- Scope runtimes by OMP session and recreate them after planning-session shutdown.
- Resolve upstream supervisor and runtime-manifest assets at runtime.
