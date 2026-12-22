# Install for agents

Hand this file to an agent with terminal access. It installs and verifies the adapter without starting an interactive login.

```text
Install the OMP plugin "omp-antigravity-acp-provider" from https://github.com/SenCha930511/omp-antigravity-acp-provider.

Constraints:
- Do not start a Google login, open a browser, or run any command that waits for user input.
- Do not copy, print, store or transmit credentials, tokens or account identifiers.
- Do not install both the npm and marketplace variants.

Steps:
1. Run `omp --version` and `node --version`. Stop and report if OMP is missing or Node.js is below 22.19.
2. Run `omp plugin list --json` and search `npm[].name` and `marketplace[].id` for `antigravity-acp-provider`. If one exists, stop and report it instead of installing a second copy.
3. Install with `omp plugin install npm:omp-antigravity-acp-provider`. For the marketplace variant, run `omp plugin marketplace add SenCha930511/omp-antigravity-acp-provider` first, then `omp plugin install omp-antigravity-acp-provider@sencha-plugins`.
4. Run `omp plugin list --json` again and confirm exactly one adapter is present. Record its version.
5. Run `omp models antigravity-acp-provider --json`. Offline/cached listing must not start the ACP server or download a runtime. Before discovery, the built-in Gemini, Hydrogen and known partner-model fallback entries may be listed; neither those entries nor an empty catalog proves a live login. Report any failure instead of retrying in a loop.
6. Tell the user to restart OMP, then run `/login` → "Google Antigravity (ACP)" and `/antigravity-acp refresh` inside OMP. Do not perform these steps yourself.

Notes:
- In `runtimeSource: auto`, the adapter prefers an explicit non-wrapper `AGY_ACP_BIN`, then a usable `agy` CLI on `PATH`, then the managed `agy` CLI in `~/.local/opt/agy-cli/` downloaded from Google's manifest with SHA-512 verification, then an installed legacy managed ACP `.par` in `~/.local/opt/agy-acp/current/` when managed CLI installation or probing fails. You do not need to install the `agy` CLI manually in `auto`. Do not set `AGY_ACP_BIN` or `OMP_ACP_LOGIN_BIN` unless the user asks.
- `runtimeSource` accepts `auto`, `cli`, `managed` or `managed-acp`. `cli` requires `agy` on `PATH`. `managed` uses the installed managed `agy` CLI and falls back to an installed legacy `.par` when the managed CLI is missing; `/antigravity-acp update` installs or repairs the managed CLI. `managed-acp` requires the installed legacy `.par` and does not download on its own. Pinned sources never download on their own; only `managed` falls back to an already-installed legacy `.par`.
- The primary Google login is isolated under `~/.omp/agent/antigravity-acp-provider/profiles/primary`; registered accounts use `~/.omp/agent/antigravity-acp-provider/accounts/<id>`. Profiles use file-only credential storage. Legacy global file tokens and GCP ADC settings migrate non-destructively on startup. A logout marker blocks migration, and keychain-only legacy logins need `/login`.
- Default `/antigravity-acp logout` and the OMP `/logout` follow-up clear only adapter-owned profiles, accounts, sessions and the OMP marker. `/antigravity-acp logout --global` also clears legacy global keychain, keyring, CLI token and ACP tree entries.
- ACP sessions are stored in the selected profile's `antigravity-acp` tree. The user's personal `agy` CLI chats under the real `~/.gemini/antigravity-cli/` are never read or deleted by the adapter.
- Offline catalog listing must not start the ACP server or download a runtime. Do not start a login or inspect credential files.

Acceptance: one adapter installed, `omp models antigravity-acp-provider --json` returns valid JSON without starting ACP or downloading a runtime, and no credential material appears in any output. Report the commands run, the adapter version, any model IDs and the first step that failed.
```
