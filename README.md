# omp-antigravity-acp-provider

[![npm version](https://img.shields.io/npm/v/omp-antigravity-acp-provider.svg)](https://www.npmjs.com/package/omp-antigravity-acp-provider)
[![npm downloads](https://img.shields.io/npm/dm/omp-antigravity-acp-provider.svg)](https://www.npmjs.com/package/omp-antigravity-acp-provider)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A522.19-339933?logo=node.js&logoColor=white)](package.json)
[![OMP marketplace](https://img.shields.io/badge/OMP-marketplace-7c3aed)](https://github.com/SenCha930511/omp-antigravity-acp-provider)
[![ACP runtime](https://img.shields.io/badge/ACP%20runtime-%E2%89%A51.3.0-4285F4)](https://github.com/SenCha930511/omp-antigravity-acp-provider)
[![GitHub stars](https://img.shields.io/github/stars/SenCha930511/omp-antigravity-acp-provider)](https://github.com/SenCha930511/omp-antigravity-acp-provider/stargazers)

Google Antigravity's official ACP server, adapted for **Oh My Pi (OMP)**.

**An OMP-focused derivative fork of [zacbemis/pi-antigravity-acp-provider](https://github.com/zacbemis/pi-antigravity-acp-provider).** Original project by [zacbemis](https://github.com/zacbemis) and contributors, licensed under MIT.

This is an independent adaptation, **NOT** an official Google or OMP integration. It uses ACP over stdio. The local HTTP MCP bridge carries tool calls; it is not a model API reverse proxy.

> **Warning.** Use this adapter at your own risk. It is an independent, unofficial integration, not affiliated with or endorsed by Google or OMP. It can change or lose data, consume account quota, and break when upstream services change. Review the code and your account policies before using it in production.

This plugin registers the OMP provider and API name `antigravity-acp-provider`. OMP 19.8.9 includes a built-in Antigravity provider with the provider id `antigravity-cli` and API name `antigravity-acp`, so the two can be installed side by side. Select this adapter's models as `antigravity-acp-provider/<model-id>`.

## Features

- All server-advertised models, including Claude, GPT-OSS and future IDs when the ACP endpoint advertises them.
- Managed `agy` CLI as the primary managed runtime. The adapter installs the managed CLI from Google's manifest into `~/.local/opt/agy-cli/`, verifies the SHA-512, keeps versioned binaries, and updates in the background once per day. In `runtimeSource: auto`, an explicit `AGY_ACP_BIN` wins, then a usable `agy` CLI on `PATH`, then the managed CLI, then an installed legacy managed ACP `.par` runtime when managed CLI installation fails.
- Primary Google login in an isolated profile. The adapter stores the primary login under `<stateDir>/profiles/primary` and registered accounts under `<stateDir>/accounts/<id>`. Legacy global file tokens and GCP ADC settings migrate non-destructively on startup. A logout marker blocks migration, and keychain-only legacy logins prompt for `/login`.
- Google login validation and fail-fast guidance. The adapter resolves the login binary before runtime preparation, validates the authorization URL against `accounts.google.com` and the agy OAuth client id, validates pasted codes and callback URLs, bounds stdout and stderr to 64 KiB per stream, enforces a 60-second URL start timeout, and masks the prompt where the host supports secret input.
- Local logout by default. `/antigravity-acp logout` and the OMP `/logout` follow-up clear only adapter-owned profiles, accounts, sessions and the OMP marker. The adapter follows OMP logout when OMP removes the stored login marker and no other OAuth account remains. Refreshing the account list when a subagent starts does not sign you out. `/antigravity-acp logout --global` also clears legacy global keychain, keyring, CLI token and ACP tree entries.
- OMP 19.4.11+ account integration. The provider config includes `ProviderConfig.credentials` (a `CredentialSource`) that lends ready primary and registered accounts as non-secret marker logins, so OMP account selectors, pinning and rotation can see them while real tokens stay in adapter-owned files.
- Per-model thinking levels, exposed only when the server confirms them. The offline catalog includes Gemini 3.x fallback models, Gemini 4 Hydrogen through `xhigh`, Gemini Helium (`low`, `medium`, `high`, `xhigh`), Argon, and known partner models; the first inference after an empty cache attempts real server discovery.
- Opt-in OMP `@image` role for generating and editing images from any chat provider through Antigravity ACP.
- OMP tools through an authenticated loopback MCP bridge, exposed to ACP as `omp_*` names.
- Restore OMP's inlined tool descriptions on the MCP bridge for Gemini models, so `omp_*` tools keep their usage contracts and parameter guidance even when OMP strips provider schemas.
- ACP-native tools are disabled by default for strict OMP-only sessions; `/antigravity-acp native-tools prefer` restores them, and `native-tools search` keeps only native web search.
- Native Antigravity searches through OMP's `@web` role, independent of the active chat model.
- Standby ACP initialization coordinated with discovery, plus warm session reuse and guarded oldest-image history continuity.
- `/login` plus `/antigravity-acp` account, multi-account, usage and cleanup commands.
- API-equivalent cost estimates from a model-ID rate table, not subscription billing. Native response usage takes precedence, with a read-only SQLite fallback for completed model steps when no supplemental usage query runs.
- Long-running OMP tools survive the MCP request window through a relay. The model resumes the same result with `omp_await_result`; the control tool is a separate MCP server and never appears in OMP's tool list.
- Permission requests are tied to the originating session, turn and tool call. Forged, conflicting or previous-turn identities fail closed, while normal requests still use OMP's human review.
- The MCP `tools/list` reflects the current OMP tool set. The offline wire test covers add, remove and restore on one warm ACP session.
- Tool-argument hardening on the MCP bridge. Habitual alias mistakes such as `path` for `file_path` are corrected only when the tool schema makes the mapping unambiguous, and rejected calls return the missing required keys plus the tool's expected signature instead of a bare schema failure.
- Loopback traffic always bypasses proxied environments. When `HTTP(S)_PROXY` or `ALL_PROXY` is set for the ACP child process, the adapter appends `localhost`, `127.0.0.1` and `::1` to `NO_PROXY`/`no_proxy` so the loopback MCP bridge is never routed through an external proxy.
- OAuth material is redacted from failure text. Authorization URLs, sensitive query values, `Bearer` tokens and OAuth pairs such as `code_challenge` or `access_token` are masked before messages reach OMP, while ordinary diagnostics like `exit code=1` stay intact.
- Fresh-login and logout synchronization bounds credential-disable suppression and clears only the current login attempt's state, so a failed or cancelled login cannot suppress a later real logout.

## Supported platforms

The adapter is a Node.js OMP plugin. The table lists the configuration each platform accepts and the validation actually performed, not a promise that every path has been run on every system.

| Platform | Configuration | Validation |
| --- | --- | --- |
| macOS on arm64 | `agy` on `PATH`, an explicit `AGY_ACP_BIN`, the managed `agy` CLI in `~/.local/opt/agy-cli/`, or the legacy managed ACP `.par` in `~/.local/opt/agy-acp/current/`. Legacy keychain entries are checked with `/usr/bin/security` only for detection, diagnostics and `logout --global`. | Live: Gemini inference, MCP tools, steering, cancellation and continuation, local plugin linking. |
| Linux | `agy` on `PATH`, an explicit `AGY_ACP_BIN`, the managed `agy` CLI in `~/.local/opt/agy-cli/`, or the legacy managed ACP `.par` in `~/.local/opt/agy-acp/current/`. Legacy Secret Service items (`antigravity-unified`, `antigravity`, `antigravity-acp`) are detected and removed with `secret-tool` when libsecret is installed. Isolated profiles store credentials in files. | Offline tests with synthetic fixtures. No live Linux plugin run in this environment. |
| Windows | `agy.exe` on `PATH`, an explicit `AGY_ACP_BIN` pointing at your ACP command, the managed `agy` CLI in `%USERPROFILE%\.local\opt\agy-cli\`, the legacy managed ACP `.exe` in `%USERPROFILE%\.local\opt\agy-acp\current\`, or the generated `.cmd` wrapper. | Offline tests with synthetic `cmdkey` output. The full managed-runtime download has not been run on Windows. |

### Credentials and keyrings

Google browser consent works on every platform. The adapter keeps the primary Google login in an isolated profile at `<stateDir>/profiles/primary` and each registered account in `<stateDir>/accounts/<id>`. `<stateDir>` is `~/.omp/agent/antigravity-acp-provider` unless OMP sets a different agent directory.

Health checks and inference run with `GEMINI_HOME` set to the selected profile and `AGY_ACP_FORCE_FILE_STORAGE=1`, so the ACP server writes token files in the profile. They keep the real `HOME`, so gcloud Application Default Credentials resolve the user's gcloud config. `agy login` and the CLI `/usage` quota probe run with `HOME`, `USERPROFILE` and `GEMINI_HOME` pinned to the profile and with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` and `AGY_ACP_FORCE_FILE_STORAGE=1`.

On startup, the adapter copies legacy global file tokens and GCP ADC settings into the primary profile without deleting the originals. A logout marker blocks this migration. A legacy login that exists only in a platform keychain, Secret Service or Credential Manager is not copied, so the adapter reports it and asks you to run `/login`. Platform stores are used only for legacy detection, diagnostics and explicit `logout --global` cleanup.

- **macOS.** Legacy entries are `gemini` / `antigravity-acp`, `gemini` / `antigravity-unified` and `gemini` / `antigravity`. Attribute-only lookups with `/usr/bin/security` do not prompt for the keychain password. `logout --global` removes all three entries. `account` can show an email address when a token file contains it.
- **Linux.** Legacy entries are the `service=gemini` Secret Service items `antigravity-unified`, `antigravity` and `antigravity-acp`. When `secret-tool` from libsecret is installed, the adapter checks them for legacy detection and `logout --global` removes them. `secret-tool` is not required. Without it, or when the Secret Service is unreachable, legacy keyring detection is skipped instead of blocking sign-in.
- **Windows.** Legacy entries are the Credential Manager targets `LegacyGeneric:target=gemini:antigravity-acp`, `gemini:antigravity-unified` and `gemini:antigravity`. Existence-only lookups with `cmdkey` do not read the secret. `logout --global` removes these entries.
- **Google Cloud (Application Default Credentials).** When `agy` is configured for a GCP project (`gcp.project` in the profile's `antigravity-acp/settings.json`, or `GOOGLE_CLOUD_PROJECT`), the ACP server signs in with gcloud Application Default Credentials and stores no token file. On every platform, the adapter treats that as a ready login when the ADC file exists: `GOOGLE_APPLICATION_CREDENTIALS` when set, otherwise `application_default_credentials.json` under `CLOUDSDK_CONFIG` or the default gcloud config directory. Only file presence is checked; the server validates the credential. A recorded logout still masks this login.

`GEMINI_API_KEY` and a Gemini API key saved in OMP's auth store remain supported on every platform.

On Windows, CLI discovery searches for `agy.exe`, `agy.cmd`, `agy.bat` and `agy`. Set `AGY_ACP_BIN` explicitly for an npm-generated `.cmd` shim.

## Install: for human

Follow these steps in order. The whole flow takes a few minutes, plus Google's sign-in. A runtime download is only needed when no usable `agy` CLI is installed.

### 1. Check prerequisites

- OMP is installed and `omp --version` works.
- Node.js 22.19 or newer (`node --version`) and npm are on `PATH`; the marketplace launcher uses them on first load.
- A supported platform: macOS, Linux or Windows. [Supported platforms](#supported-platforms) lists what each one accepts and what has been validated.
- Internet access when the adapter needs to download the managed `agy` CLI into `~/.local/opt/agy-cli/` or, when configured, the legacy managed ACP runtime. In `runtimeSource: auto`, you do not need to install the `agy` CLI manually.

### 2. Install exactly one adapter

Use the marketplace (this repository is also the **sencha-plugins** marketplace):

```sh
omp plugin marketplace add SenCha930511/omp-antigravity-acp-provider
omp plugin install omp-antigravity-acp-provider@sencha-plugins
```

Or install the published npm package directly:

```sh
omp plugin install npm:omp-antigravity-acp-provider
```

To pin a release, replace `X.Y.Z` with its version: `omp plugin install npm:omp-antigravity-acp-provider@X.Y.Z`.

Do not install both. Remove or disable any older Antigravity ACP adapter first.

### 3. Restart OMP

The provider registers at startup. Restart every running OMP process so they agree on session ownership.

### 4. Sign in

Run `/login`, choose **Google Antigravity (ACP)**, and complete Google's consent in the browser. The adapter resolves the login binary first and fails with guidance when none is usable. In `runtimeSource: auto`, it uses `agy` from `PATH` or the managed CLI at `~/.local/opt/agy-cli/`, and downloads the managed CLI if needed. `runtimeSource: managed` requires the installed managed CLI, and `runtimeSource: cli` requires `agy` on `PATH`. Set `OMP_ACP_LOGIN_BIN` to point at a specific `agy` executable.

On a headless or SSH session the adapter runs `agy login --no-browser`, shows the validated Google authorization URL, and prompts for the authorization code or callback URL with masked input where the host supports it. Set `OMP_ACP_LOGIN_MODE` to `manual` or `browser` to override the automatic choice.

The primary login is stored in `<stateDir>/profiles/primary` with file storage. On OMP 19.4.11 or newer, ready primary and registered accounts appear in OMP's account selector and can be pinned or rotated. Default `/antigravity-acp logout` clears only adapter-owned profiles, accounts, sessions and the OMP marker. Use `/antigravity-acp logout --global` to also remove legacy global keychain, keyring, CLI token and ACP tree entries.

Alternatively, add the **Antigravity Gemini API key** method in `/login` and paste a Gemini API key, or export `GEMINI_API_KEY` before starting OMP. On Linux, legacy keyring requirements are covered under [Supported platforms](#supported-platforms).

### 5. Load models and pick one

```text
/antigravity-acp refresh
/model
```

`refresh` asks the ACP server which models the account can use; `/model` lists them. Set an effort with OMP's thinking control when the model advertises levels. When OMP already has a non-empty `enabledModels` whitelist, `refresh` adds `antigravity-acp-provider/*` to it automatically, so restart OMP or reopen `/model` if the picker was already open. No whitelist is created when none exists.

### 6. Verify

```text
/antigravity-acp status
```

This shows the runtime, native-tool mode and usage state. Send a short prompt to confirm inference.

### Generate or edit images with `@image`

Set the OMP `image` model role to `antigravity-acp-provider/antigravity-image-generator`, or pass that full model ID to the native `generate_image` tool as its `model` override. This doesn't change your chat model. Ask for a new image, or include an existing image in the tool's `input` to edit it. Supported references are PNG, JPEG and WebP (up to eight, 35 MiB total). OMP saves the returned image through its normal tool flow.

The role uses your Antigravity credentials and needs official ACP 1.4.1+ with native tool filtering and an account/runtime that supports `generate_image` or the built-in `image-generator` subagent (`invoke_subagent`). It opens a separate one-shot session restricted to image generation (reusing a pooled warm process when warmup is enabled, with a fresh session and workspace). It does not enable native tools for your chat sessions or require switching your permission mode.

### Upgrade or remove

```sh
omp plugin upgrade omp-antigravity-acp-provider
```

To remove the installed plugin, use `omp plugin uninstall omp-antigravity-acp-provider`. Removing a plugin does not sign out Google or delete its ACP history. Handle logout and session cleanup separately before removal when that is desired; do not install both the npm and marketplace variants.

### Troubleshooting

| Symptom | Check |
| --- | --- |
| `omp: command not found` | This is an OMP plugin. Install OMP first; there is no standalone CLI. |
| No models after `/antigravity-acp refresh` | Run `/antigravity-acp account` to confirm the isolated profile or a registered account is signed in. If it reports a legacy global login, run `/login` to move it into the isolated profile. Then retry with internet access. ACP can advertise fewer models than the Antigravity app. If OMP has an `enabledModels` whitelist, refresh adds `antigravity-acp-provider/*` to it; restart OMP or reopen `/model` when the picker was already open. |
| Login fails with no usable binary | Install `agy` on `PATH`, run `/antigravity-acp update` to install the managed `agy` CLI, or set `runtimeSource` to `auto` or `managed`. Set `OMP_ACP_LOGIN_BIN` only to override the login executable. |
| `account`, `accounts`, `status` or `doctor` reports a legacy login | The adapter found a legacy global file token, keychain, Secret Service or Credential Manager entry. Run `/login` to move file logins into the isolated profile. Keychain-only logins require a fresh `/login`. Run `/antigravity-acp logout --global` to remove legacy entries. |
| Two Antigravity providers appear | That is expected. In OMP 19.8.9 the built-in Antigravity provider id is `antigravity-cli` and its API name is `antigravity-acp`. This plugin registers `antigravity-acp-provider`. Remove only a second copy of this adapter (`antigravity-acp-omp`, the upstream Pi extension, or a duplicate npm install), then restart OMP. |
| Login opens the wrong Google account | Both login paths always start a fresh sign-in. Choose the intended account (or "Use another account") on Google's consent screen. |
| Default `disabled` native-tool mode rejects the session | The official runtime must advertise system-append support (1.4.1+). Upgrade the runtime or run `/antigravity-acp native-tools prefer`. |
| The first request is slow | Managed CLI or runtime download and cold ACP start happen once; later turns reuse the warm session. |
| A tool call returns a relay notice | The model should call `omp_await_result` with the notice's `call_id`. Lower `OMP_ACP_TOOL_RELAY_MS` or set it to `0` to disable relay. |

## Install: for agents

The installation runbook is in [AGENT_INSTALL.md](AGENT_INSTALL.md). Hand that file to an agent with terminal access; it installs and verifies the adapter without starting an interactive login. For example: `Read AGENT_INSTALL.md and follow it.`

## ACP server channels and selection

The adapter chooses one ACP server at every OMP startup from three sources.

- **`agy` CLI on `PATH`.** Preferred in `auto` whenever `agy` or `agy.exe` is on `PATH` and `agy acp --version` returns a semantic version. The adapter writes `agy-acp-cli.sh` or `agy-acp-cli.cmd` and records that wrapper target in its launch plan without mutating `AGY_ACP_BIN`. On Windows, a native `agy.exe` launches directly.
- **Managed `agy` CLI.** Installed from Google's manifest into `~/.local/opt/agy-cli/versions/<version>-<hash>-<id>/`. Each download is SHA-512 verified against the manifest, the installed binary is verified before launch, and old versions are pruned. In `auto`, this is the managed runtime when no usable `PATH` CLI exists. If it is missing or unusable, `auto` installs it before use. In `runtimeUpdates: automatic`, a working managed CLI checks for a newer release in the background at most once per day.
- **Legacy managed ACP `.par`.** The registry-signed release in `~/.local/opt/agy-acp/current/`. In `auto`, it is used only when managed CLI installation or probing fails and a legacy `.par` is already installed. `runtimeSource: managed-acp` selects it directly. A pinned `runtimeSource: managed` also falls back to it when the managed `agy` CLI is missing. It is never downloaded on its own.
  The bundled signed manifest may select 1.3.0 until Google's newer release is approved. System-append routing and the default `native-tools disabled` require 1.4.1 or newer; on 1.3.0, upgrade or run `/antigravity-acp native-tools prefer`.

Selection order:

1. An explicit non-wrapper `AGY_ACP_BIN` wins. The adapter's generated wrapper is not a user override.
2. `runtimeSource: cli` requires a usable `agy` CLI on `PATH`. A missing or unusable CLI fails the first ACP use and downloads nothing.
3. `runtimeSource: managed` uses the installed managed `agy` CLI. If the managed CLI is missing and a legacy managed ACP `.par` is installed, it falls back to the legacy `.par`. If neither is available, the first ACP use fails and nothing is downloaded on its own. `/antigravity-acp update` installs or repairs the managed CLI.
4. `runtimeSource: managed-acp` requires an installed legacy managed ACP `.par` in `~/.local/opt/agy-acp/current/`. A missing runtime fails the first ACP use and does not download on its own.
5. In `auto`, a usable `agy` CLI on `PATH` wins, even when its version is older than the managed CLI. If writing the CLI wrapper or runtime record fails, selection falls through.
6. In `auto`, the adapter uses the managed `agy` CLI when it is installed and usable. When it is missing or unusable, the adapter installs it from Google's manifest. If installation or probing fails and a legacy managed ACP `.par` is installed, the adapter uses the legacy `.par`.

Inference and quota use the same selection.

`OMP_ACP_AGENT` sets a process-wide default agent for new CLI-launched ACP sessions. Set it before creating a new OMP session. Unset or empty preserves the default agy agent. Changing it requires a new OMP session. Restarting OMP and resuming an old conversation is not enough because agy retains the original agent on resumed conversations. The variable does not provide per-subagent dynamic selection. When set, it takes precedence over the generated `omp-acp-bridge` agent used by `nativeTools: disabled`, so the selected agent's own tool configuration applies instead of the tool-less bridge. For custom agents, agy controls command availability. An explicit non-wrapper `AGY_ACP_BIN` override and the legacy managed ACP `.par` runtime do not consume this variable.

On the first session start after OMP launches, the adapter attempts one background model refresh. A successful refresh re-registers the provider so newly advertised models and their API-equivalent rates become available. If login or ACP startup fails, the cached catalog remains usable and `/antigravity-acp refresh` still forces a refresh. Before a cache exists, the offline catalog advertises Gemini 3.x fallback models, Hydrogen (`low`, `medium`, `high`, `xhigh`), Gemini Helium (`low`, `medium`, `high`, `xhigh`), Argon and known partner models rather than treating those unverified entries as a completed server discovery. The first real inference then attempts discovery and updates the registered catalog.

### Standby warmup

Warmup is enabled by default. Set `OMP_ACP_WARMUP=off` to keep every request on the cold path. With authentication and a usable runtime target, it creates one initialized, **session-less** standby after startup discovery closes, then lets the first matching inference rebind its handlers on that transport. It never creates a throwaway inference session.

Runtime target, cwd, permission auto-approval, native-tool policy and usage mode must match before reuse. Policy changes, failed initialization, invalidation and shutdown close the standby; initialization or authentication failure is silent and leaves the normal inference path available. Synthetic tests cover invalidation and handler rebinding; [Supported platforms](#supported-platforms) distinguishes those from live platform validation.

When warmup is enabled, `@web` and `@image` also maintain bounded in-process warm connection pools (up to two idle processes per role). Each call still uses a fresh session and workspace and stays isolated from `sharedDaemon`. Slots are partitioned by credential and auth environment: switching API keys per request leaves existing slots available for later compatible requests. Explicit logout, shutdown, account invalidation, and CLI token sync invalidate the pools and close their idle processes.

The CLI selection record caches binary stat metadata to avoid repeatedly querying an unchanged binary's version. This is a local cache optimization, not a claim that every CLI runtime is equally fast on every platform.

Create or edit `~/.omp/agent/antigravity-acp-provider/config.json`:

```json
{
  "permissions": "follow",
  "runtimeUpdates": "automatic",
  "runtimeSource": "auto",
  "nativeTools": "disabled",
  "debugToolUpdates": false,
  "usageMode": "off",
  "diagnostics": false,
  "sharedDaemon": false
}
```

`permissions` accepts `default`, `auto_edit`, `yolo`, or `follow`. `runtimeUpdates` accepts `automatic`, `notify`, or `manual` (`off` is accepted as `manual`). `runtimeSource` accepts `auto`, `cli`, `managed`, or `managed-acp`. `nativeTools` accepts `prefer`, `disabled`, or `search`. `usageMode` accepts `auto` or `off`. `debugToolUpdates` and `diagnostics` are config-only booleans (`diagnostics` stage latencies and rebuild reasons appear in `/antigravity-acp doctor`); `sharedDaemon` is a boolean configured here or via `/antigravity-acp shared-daemon on|off` (and overridden by `OMP_ACP_SHARED_DAEMON`). Missing fields use these defaults: `permissions: "follow"`, `runtimeUpdates: "automatic"`, `runtimeSource: "auto"`, `nativeTools: "disabled"`, `debugToolUpdates: false`, `usageMode: "off"`, `diagnostics: false`, and `sharedDaemon: false`.

`follow` re-evaluates OMP's effective approval mode during turns, session switches, permission prompts, and the `status`, `doctor`, `login`, `refresh`, `account`, and `permissions follow` commands. Explicit OMP CLI `--approval-mode` and `--auto-approve` flags take precedence, followed by `--config` overlays (last one wins), project `.omp` settings, and the active agent config. The adapter maps `yolo` to `yolo`, `write` to `auto_edit`, and both ask modes to `default`.

Slash commands write the command-backed fields and keep the legacy setting files in sync. Context budgets remain in `context.json`; cleanup policy remains in `cleanup.json`.

- `auto` uses a usable `agy` CLI on `PATH` first, then the managed `agy` CLI. If the managed CLI is missing or unusable, it installs it from Google's manifest. If that fails and a legacy managed ACP `.par` is installed, it uses the legacy `.par`.
- `cli` requires a usable `agy` CLI on `PATH`. If the CLI is missing or unusable, the first ACP use fails and nothing is downloaded.
- `managed` uses the installed managed `agy` CLI. If the managed CLI is missing and a legacy managed ACP `.par` is installed, it falls back to the legacy `.par`. If neither is available, the first ACP use fails and nothing is downloaded on its own. `/antigravity-acp update` installs or repairs the managed CLI.
- `managed-acp` requires an installed legacy managed ACP `.par` in `~/.local/opt/agy-acp/current/`. If it is missing, the first ACP use fails and nothing is downloaded.

A pinned source never downloads on its own. `managed` may fall back to an already-installed legacy `.par` when the managed CLI is missing; `cli` and `managed-acp` never fall back. An explicit non-wrapper `AGY_ACP_BIN` still wins over this setting. If `PI_CODING_AGENT_DIR` is set, use its actual path for `config.json`. Other `runtimeSource` values fail provider startup.

With `runtimeUpdates: "automatic"`, a working managed `agy` CLI checks Google's manifest for a newer release in the background at most once per day and installs a SHA-512 verified update; it never waits on the network before a turn. The legacy managed ACP `.par` keeps its signed-manifest update path: recorded payload hashes are verified before it can start, a damaged payload is repaired inline, and a damaged newer-than-approved payload fails readiness without a downgrade. Background update failures are reported in the runtime setup status. `/antigravity-acp update` forces an immediate check and install or repair for the managed channel selected by `runtimeSource`.

### Shared ACP daemon (opt-in)

By default, each OMP process spawns its own supervised ACP server process. When running many concurrent OMP sessions, run `/antigravity-acp shared-daemon on`, set `"sharedDaemon": true` in `config.json`, or set `OMP_ACP_SHARED_DAEMON=1` (`0` to force off) to multiplex compatible clients onto one detached background ACP daemon instead of duplicating the upstream server per process. Toggling `/antigravity-acp shared-daemon on|off` persists to `config.json` and closes local runtimes so subsequent turns pick up the change, while leaving daemons used by other OMP processes running until idle or logout.

- **Transport and auth.** POSIX hosts use a `0600` Unix domain socket. If the state path is too long, the daemon chooses a random socket name in a private `0700` temporary directory. Windows uses loopback TCP (`127.0.0.1`). Both transports check a per-daemon 256-bit random token in constant time before forwarding JSON-RPC frames.
- **Isolation.** Daemons are keyed by state directory, resolved launch command/args, permission auto-approval flag (`OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS`), credential environment (`GEMINI_HOME`, hashed `GEMINI_API_KEY`, `AGY_ACP_FORCE_FILE_STORAGE`), proxy settings, and TLS roots. Incompatible processes never share a daemon, and `session/update` notifications and `session/request_permission` prompts route strictly to the owning client.
- **Lifecycle.** Closing one OMP session disconnects only its socket, cancels its active prompts, and closes its owned ACP sessions without affecting peer clients. When no clients remain, the daemon shuts down after `OMP_ACP_SHARED_DAEMON_IDLE_MS` (default `900000`, `0` disables idle exit). A failed connection falls back to a direct supervised process without stopping a live daemon.
- **Recovery and logout.** If the daemon crashes, the next connection checks for a surviving upstream process and stops its tree before starting a replacement. Logout and fresh `/login` confirm both processes have exited before removing credentials. If the OS cannot verify ownership of a process that needs a forced stop, close it manually and retry.
- **Status.** `/antigravity-acp status` reports active shared daemon PID, client count, and session count when enabled.

Session storage follows the server's own `--app_data_dir`. Generated CLI wrappers and managed `agy` CLI launches pin `antigravity-acp`, so adapter ACP sessions land in the selected profile's `antigravity-acp` tree, where `/antigravity-acp cleanup` and session ownership tracking operate. The primary profile uses `GEMINI_HOME=<stateDir>/profiles/primary`; registered accounts use `<stateDir>/accounts/<id>`. Personal `agy` CLI chats under the real home stay in `~/.gemini/antigravity-cli/` and are never read or deleted by the adapter. Legacy global trees are read only for migration and removed only by `logout --global`. An isolated profile pins `HOME` and `GEMINI_HOME` for `agy login`, so its CLI token stays under `<profileHome>/.gemini/antigravity-cli/` and is copied into that profile's ACP stores. A logout marker blocks later CLI-token sync until a fresh sign-in.

The active channel and its versions are recorded in `~/.omp/agent/antigravity-acp-provider/acp-runtime-source.json` whenever the CLI is chosen.

Permission IDs differ between the channels. The legacy managed ACP 1.4.5 supports `default`, `auto_edit`, and `yolo` directly. CLI ACP 1.5.3 advertises `default`, `accept-edits`, and `plan` instead. The adapter maps `auto-edit` to `accept-edits`. For `yolo`, it selects wire mode `default` and passes the CLI's official `--dangerously-skip-permissions` flag. This preserves auto-approval instead of substituting `accept-edits`. A change to explicit or followed permissions that affects process-level auto-approval prevents a mismatched process from serving requests under the new policy. An explicit `AGY_ACP_BIN` is left unchanged.

CLI ACP 1.5.3 omits `mcpCapabilities` from its initialization response, but it still discovers HTTP MCP servers and calls `tools/list`. The adapter normalizes this capability for that server identity so OMP tools remain available. CLI 1.5.3 reports no audio input, so models stay text + image there. CLI 1.6+ advertises `promptCapabilities.audio` and `embeddedContext`; on OMP 19.8.15+ the adapter enables native audio and video only for Gemini models when those capabilities are reported (partner models remain text + image), and delivers MCP tool-result audio/video via mid-turn ACP steering. Older OMP builds (such as 19.4.11) only accept `["text", "image"]` in dynamic model catalogs.

### Context occupancy and compaction

ACP may report live occupancy with `usage_update`. On a warm session, OMP can use a fresh server measurement to decide when to compact, rather than treating all history saved on disk as active model context. Tool and permission continuations need a new measurement after their results are sent; an earlier measurement is not reused. Without a fresh reading, the adapter estimates occupancy from the OMP context, and OMP uses its normal local compaction checks. Billable `input`, `cacheRead` and `output` counters are left untouched.

Use OMP 19.8.12 or newer for isolated summaries and provider-directed recovery. Requests marked `oneOff` (including `/compact`, branch summaries and titles) use a fresh ACP session even when OMP supplies the current conversation ID. The adapter releases that session after the answer. A structured tool call is an answer too: the adapter returns its arguments without waiting for a tool result. Older builds that omit `oneOff` do not get this isolation.

After a clean server-side ACP compaction completes, OMP instructions are re-applied on the next warm turn (via in-place `resumeSession` when supported, or via an embedded instructions resource fallback) without forcing a cold history rebuild.

The estimate is a heuristic, not a server measurement. To use the managed runtime when exact occupancy matters, set `AGY_ACP_BIN` to the managed binary or set `runtimeSource: "managed"`. `auto` prefers a usable `PATH` CLI even when the managed CLI is newer. In this source checkout, `scripts/with-managed-context.sh` starts OMP with the installed legacy managed ACP binary while preserving an explicit `AGY_ACP_BIN`. Run `/antigravity-acp refresh` afterward to inspect the models that runtime actually advertises.

Keep `compaction.autoContinue` enabled for normal long-running work. The false context rollover was fixed at the occupancy signal, not by disabling automatic continuation.

When ACP has to rebuild a session from OMP history, the adapter limits the number of hidden history replay steps before sending the request. The default is **6**. If the rebuild needs more, OMP can compact the conversation and retry instead of starting a long replay. If recovery stalls or reaches its retry limit, it stops and shows how to proceed. Use `/shake` or `/compact` to shorten the history, or `/new` to start a new conversation. Warm turns and steps needed to send a single large current request aren't subject to this history limit.

Set the limit with `/antigravity-acp context set default maxColdSeedSteps NUMBER`, or replace `default` with a model ID. Valid values are **0–64**; `0` allows history that fits in the final request but no extra history replay steps. `OMP_ACP_MAX_COLD_SEED_STEPS` overrides both saved defaults and model settings. `/antigravity-acp context` shows the effective limit.

### Supplemental per-turn usage

Native usage on the model response takes precedence. When there is none and no supplemental `/usage` query is running, the adapter may read the ACP server's own per-session SQLite store. It prefers `bun:sqlite` under OMP's Bun host and falls back to `node:sqlite`; both open the existing database read-only. Only completed model steps after a per-session cursor are counted, with two short WAL-consistency retries if the newest step has not committed yet.

This fallback never creates a missing database and accepts only a UUID-shaped ACP session ID. It can enrich usage and estimated cost, but is not authoritative server billing. It does not replace `usage_update` context occupancy. `OMP_ACP_USAGE=off` disables both the supplemental `/usage` query and local-store accounting; the command setting `usage off` disables only the supplemental query. No extra model request is sent to collect local-store usage.

Managed quota discovery waits up to 20 seconds for the official `/usage` advertisement. A brief 1.5-second grace before closing a successful or timed-out probe gives the server's background token refresh room to settle; cancellation still follows the bounded abort-safe process cleanup. This is cleanup protection, not a guarantee that a quota value or OAuth refresh will be available.

### History continuity and seed safety

On servers that support Antigravity's system-instruction append channel and session resume, a persistent main conversation can adopt edited instructions (for example, changes to `AGENTS.md`) without replaying its history. The adapter installs the new instructions before the next idle turn, including after an OMP restart. A parked tool or permission call finishes under its original instructions. The first turn after upgrading may rebuild an older saved session once; a changed conversation boundary still requires a rebuild.

When OMP removes the **oldest** image blocks to meet its image budget, the adapter recognizes the proven one-way eviction and can retain the warm ACP session. Checkpoints retain bounded positions and digests, not image bytes. Text edits, image substitutions and changed tool identities prevent reuse of a mismatched history.

When OMP prunes or `/shake`-compacts an old tool result, the main session and a warm `/btw` session can also keep running without replay. The adapter requires a valid rewrite marker (`prunedAt`, `compactedAt`, or `collapsedStub` with `shakeRewriteAt`) and the same tool call ID, name, and error status. It also accepts `/shake` assistant rewrites that strip thinking blocks or collapse a tool exchange when the visible shape and each tool call's shell still match; text block and prose edits still force a rebuild. The rest of the accepted prefix must still match, except that the main session can also accept proven oldest-image eviction and system updates that leave instructions unchanged. These checkpoints are in memory only. If OMP rewrites history while the adapter is stopped or the checkpoint is no longer available, the adapter rebuilds rather than guessing.

Set `OMP_ACP_TRACE=1` to see `[ACP rebuild]` records for session replacements. A prefix mismatch can include the first mismatching message's position and role, the tool name, and whether the rewrite marker was valid. The records omit conversation text, tool arguments and outputs, tool call IDs, paths, and session IDs.

Large history transfers use hidden seed steps on both main and `/btw` turns. Every step must reply with exactly `OK` (surrounding whitespace is allowed). Until a step sends its first update, only the 180-second cap applies, because the official runtime can compact a large context server-side for over a minute without sending updates. After that, a step that goes silent stops after 60 seconds; thought chunks, acknowledgement text, usage updates and retry notices renew that window, but never extend the 180-second cap for the step. Set `OMP_ACP_SEED_IDLE_TIMEOUT_MS` and `OMP_ACP_SEED_MAX_TIMEOUT_MS` in milliseconds (integers from 1,000 to 2,147,483,647; maximum must be at least idle). If only idle is raised above 180 seconds, the cap rises to match.

A non-acknowledgement or a tool or permission attempt stops replay. The adapter does not dispatch bridged work or reuse a partially seeded session, including after a quota failure. It cannot undo a native action the server performed before reporting it. For a stalled replay, check the step number and phase in the error; `OMP_ACP_TRACE=1` adds `[ACP seed]` timing and progress counts without logging conversation text or session IDs. Compact history before retrying a step that repeatedly fails its acknowledgement deadline.

## Commands

Use the `/antigravity-acp ` prefix once, followed by a row below. For example, `status` means `/antigravity-acp status`.

### Common operations

| Subcommand | Purpose |
| --- | --- |
| *(none)* or `status` | Show login readiness, negotiated runtime/native channel when available, permission policy, native tools, non-empty usage records and active sessions. Reports a legacy global login when the isolated profile is not ready. Requested and wire permissions share one row when they differ. Empty process details are omitted; runtime/API warnings remain visible. |
| `account` | Show the signed-in account, ACP authentication, credential storage, non-secret OMP marker and logout scope. Reports a legacy global login with the `/login` and `logout --global` options. Token ownership, logout behavior and account/store inconsistencies are not hidden. |
| `accounts` | List the selector strategy, cooldown, primary profile, legacy login hint, and each registered account with readiness and quota cooldown. |
| `add` `[account-id]` or `login [account-id]` | Start a fresh Google authorization. Pass an account ID to target a registered account. Manual login validates the authorization URL and pasted code or callback URL, and masks the prompt where the host supports secret input. |
| `use` `<account-id>` | Make a registered account active for requests without an account marker. |
| `logout` `[account-id\|--global]` | Local logout clears adapter-owned profiles, accounts, saved sessions and the OMP marker. Pass an account ID to remove one registered account. `--global` also clears legacy global keychain, keyring, CLI token and ACP tree entries. OMP `/logout` runs the same local cleanup. |
| `refresh` | Discover and cache advertised models, then list the refreshed IDs. |
| `update` `[check]` | Check for or install/repair the managed runtime selected by `runtimeSource`. `auto` and `managed` use the managed `agy` CLI and its Google manifest; `managed-acp` uses the legacy signed ACP `.par`. Externally managed `cli` and `env` runtimes are reported and left unchanged; a pinned `cli` source with no usable CLI fails. |
| `doctor` | Read-only diagnostic report covering runtime source/version, auth readiness, legacy login hint, policies, shared daemon, tool omission audit, cleanup, and optional `diagnostics` stats without spawning ACP. |
| `usage` | Show configured → effective supplemental-query mode (`OMP_ACP_USAGE=off` forces `off`) and only populated per-connection context, compaction and accounting details. |
| `usage auto` | Query supplemental usage after each reply. Context occupancy updates remain enabled. |
| `usage off` | Skip supplemental queries without disabling context occupancy updates. |

Quota results use a 60-second cache. When the adapter selects the `PATH` CLI or managed `agy` CLI, the automatic quota query runs the CLI's print-mode `/usage` command with the same `--app_data_dir` as the ACP launch. When it selects the legacy managed ACP `.par`, the query uses a short-lived ACP session. An explicit `AGY_ACP_BIN` remains authoritative. If an ACP runtime does not advertise `usage`, the adapter reports the limitation without sending a model prompt. Usage counters from temporary ACP sessions are excluded.

OMP's built-in `omp usage`, interactive `/usage`, and the statusline `usage` segment read the same quota through the provider's registered usage source. The adapter uses the CLI `/usage` command first and queries an installed legacy managed ACP runtime only when the user is signed in. A usage probe never downloads a runtime. Statusline selects the active model's limit group when that group maps to one model. Multi-model groups remain visible in `/usage`.

### Advanced maintenance

| Subcommand and options | Purpose |
| --- | --- |
| `context` | Show saved shared defaults separately from each cached model's effective limits and model-only overrides. Effective values include the input, output, reserve, transfer, image and cold history replay budgets used by the runtime. |
| `context set default KEY NUMBER` | Change a shared numeric context setting. |
| `context set MODEL KEY NUMBER` | Change one model override. Reselect the model or restart OMP to refresh its displayed limits. |
| `context set default usageMode auto\|off` | Equivalent to `usage auto\|off`. |
| `cleanup` | Collect using the saved policy and show its mode, retention, non-empty session counts, actual removals, warnings and state-loss risk. |
| `cleanup off` | Keep every saved session. |
| `cleanup conservative` | Remove only eligible idle, unmapped sessions while preserving mapped history and live leases. |
| `cleanup timeout [DAYS]` | Apply timeout collection, optionally with a custom idle retention in days. |
| `cleanup balanced [DAYS]` | Apply timeout and soft-budget cleanup with recovery protection, optionally with custom idle days. |
| `cleanup budget MAX_SESSIONS MAX_MIB` | Set soft session/byte limits; `0` disables either limit. Active and recently used sessions can remain above a soft budget. Timeout deletion loses ACP-only state but retains OMP history. |
| `native-tools disabled` | Disable ACP-native built-ins for strict OMP-tool sessions while retaining MCP configuration; this is the default and requires ACP 1.4.1+. The `agy` CLI runtime on 1.5.30+ launches with the generated `omp-acp-bridge` agent so its built-ins stay hidden while session MCP servers remain available; older CLI versions keep their previous launch, so native tools remain visible. Upgrade to agy 1.5.30 or newer to enforce this mode. agy core plumbing tools (`list_resources`, `read_resource`, `manage_task`) remain. Connections are recreated on the next request. |
| `native-tools prefer` | Retain ACP-native built-ins and let OMP tools shadow matching native tools. |
| `native-tools search` | Keep only ACP-native web search (`search_web`); reads, writes, commands and delegation stay on OMP tools, and OMP `web_search` remains available as a fallback. Requires ACP 1.4.1+. |
| `permissions default` | Confirm edits and commands. |
| `permissions follow` | Re-evaluate OMP's approval mode from CLI flags, `--config` overlays, project `.omp` settings, and agent config. This is the default. |
| `permissions auto-edit` | Auto-accept edits. |
| `permissions yolo` | Auto-accept everything; changing modes recreates runtimes to avoid reusing an unsafe process. |
| `shared-daemon on\|off` | Toggle the shared ACP daemon in `config.json` (`OMP_ACP_SHARED_DAEMON` still overrides). Closes local runtimes so subsequent turns pick it up; daemons used by other OMP processes stay running until idle or logout. |

Context `KEY` is one of `contextWindow`, `maxTokens`, `inputTokenBudget`, `reserveTokens`, `maxTransferBytes`, `maxImageBytes` or `maxColdSeedSteps`.

The OMP input autocompletes this command. Type `/antigravity-acp ` to list the subcommands, and keep typing to filter them. Fixed values such as `permissions` modes and `context set` targets (default plus the cached model IDs) complete the same way.

## OMP web search role

In OMP 19.4.11 or newer, open `/model` → **Roles**, select **Web Search** (`@web`), and choose **Antigravity Web Search** (`antigravity-acp-provider/google`). This selects the provider used by `web_search`; it does not switch your chat model. You can also set `modelRoles.web` to `antigravity-acp-provider/google` in OMP's settings.

Sign in to Antigravity first and use official ACP 1.4.1 or newer with system-append support. Each search runs native `search_web` in a fresh ACP session (reusing a pooled warm process when warmup is enabled), with no project working directory or OMP tools attached. It does not change the `native-tools` setting for chat. The adapter sends the query, requested source limit and any domain, date, language and file-type directives to ACP, and reports the queries observed from the tool. The separate OMP recency option is not supported because ACP does not expose a hard recency parameter. Search fails when ACP cannot complete a permitted native call or return matching source URLs; it does not return a model-only answer.

OMP treats the `google` catalog entry as a keyless search engine for routing, even though the ACP hook needs Antigravity credentials. Leave OMP's `providers.webKeyless` setting enabled for role-based routing. OMP may try other entries in your configured `@web` fallback chain after a search failure.

## Steering and queued messages

By default a new user message waits for the active ACP turn to finish (`OMP_ACP_STEER_MODE=queue`) and then continues on the warm session, avoiding a full replay and OMP auto-compaction. Set `OMP_ACP_STEER_MODE=steer` to restore immediate interruption. At tool/permission boundaries the adapter falls back to steer and waits for the ACP terminal response; `OMP_ACP_STEER_GRACE_MS` (default 60000) and `OMP_ACP_STEER_GRACE_MAX_MS` (default 300000) bound that wait. Explicit user cancellation is never held: the adapter aborts the upstream prompt immediately, so the ACP server receives `session/cancel` at once. Queue steering still holds the active turn, and the graceful drain and checkpoint reuse semantics are unchanged.

### Editing a previous request or returning to a branch

Warm recovery is automatic, including after restarting OMP or upgrading `agy`. You can edit a request before any output, during reasoning, after a partial answer, or several turns later. The adapter reuses a saved ACP session when its history matches. Otherwise, it requests `session/fork` at the latest matching completed answer and sends only the missing history and your new request.

A final answer after tool calls can be a fork point once the calls have finished and their results have been delivered. Hiding tool status updates (the default) does not change which answers are eligible.

OMP's menu Retry can undo and rerun the same text when the host supplies navigation evidence. An unchanged `/retry` after a failed request stays on the original session. Rewinding a conversation does not undo changes already made by tools.

The adapter keeps up to four inactive branches per conversation and 32 fork points per branch. The usual 30-day history retention applies. The adapter stores fingerprints and tool-delivery proofs, not copies of prompts, answers or tool results. If a result is still owed to a branch, the adapter keeps it separate and stops rather than guessing when it cannot verify delivery.

OMP can add timing to a thinking block without forcing a replay. The adapter still checks the thought itself, signatures, and complete tool arguments, including any `duration` inside them. If OMP omits thinking from the last answer, the remaining text or tool calls must still match. An older checkpoint may require a one-time rebuild.

If a non-system message contains an unsupported content block or invalid tool arguments, the adapter reports the message and block position instead of sending incomplete history. This can happen after switching providers. Return to a point before the unsupported message or continue with a provider that supports it.

If no safe position is available, the adapter rebuilds from OMP history. Both a missing history suffix and a full replay use the same `maxColdSeedSteps` limit (default 6). A replay over the limit asks OMP to compact before sending any history. A timeout or an unknown fork outcome stops the request rather than risking duplicate execution.

**Optional developer tests:** `bun scripts/verify-warm-rewind-live.ts --live` exercises branch recovery and `bun scripts/verify-warm-fork-live.ts --live` tests cancellation before output. Both run real inference with synthetic conversations, consume quota and can leave session records in your signed-in `agy` profile. Neither changes how the adapter recovers sessions.

The adapter rejects duplicate requests while the original turn is active or while a duplicate is queued behind that turn's checkpoint. Pruning old tool results, evicting the oldest images, or updating tools without changing instructions does not make the queued request a new turn. An explicit `/retry` after the turn has finished can still regenerate on the warm session.

Starting, parking or waking a subagent in the same OMP process does not restart the parent's ACP session or replay its history. Each host keeps its own conversation. Each host's current session stays warm outside the idle cap, so another session on the same host, such as OMP's advisor, keeps its runtime between requests instead of cold-starting `agy` for each one. `OMP_ACP_MAX_IDLE_RUNTIMES` caps the other idle runtimes for one host (default `1`); each additional attached host adds one slot. Least-recently-used idle runtimes beyond the cap are evicted first. `0` disables the cap.

Idle runtimes still expire after 15 minutes by default. Set `OMP_ACP_IDLE_TIMEOUT_MS=0` to disable time-based expiry, or lower it to reclaim memory sooner. An explicit logout closes all runtimes sharing the same adapter state directory.

An ACP turn that ends at the model's output limit is continued on the same session up to three times. `OMP_ACP_MAX_CONTINUATIONS=0` disables the loop; if agy already reported its own output-cap continuation, the adapter does not add another.

Inference and `/antigravity-acp refresh` refuse to start ACP when no local Google login is available; run `/login` (or `/antigravity-acp login`) first instead of waiting for an interactive consent flow inside `session/new`.

## Long tools and relay

A tool call that outlives `OMP_ACP_TOOL_RELAY_MS` (default 85000, `0` disables, otherwise 5000 through 165000) returns a relay notice instead of holding the MCP request open. The model calls `omp_await_result` with the notice's `call_id`; the adapter returns the same original result, not a second execution. The control tool is a separate MCP server and is not added to OMP's tool list. If the ACP turn ends before the result arrives, the adapter retries the same result in a fresh ACP turn; it never delivers a stale result to a new writer. If the model never calls the control tool, the next OMP turn carries the completed result as history or a bounded `<tool_result>` envelope; the adapter never re-executes the tool.

Permission requests are correlated by session, turn and `toolCallId` with structured `mcpServerName`/`mcpToolName` metadata. A conflicting update, a previous-turn id, or a permission-before-update that claims MCP identity is rejected with `reject_once` when available, otherwise `cancelled`. Normal requests still go through OMP's human review.

The bridge advertises `tools.listChanged` and sends `notifications/tools/list_changed` to authenticated SSE clients on `GET /mcp`. When OMP's tool list changes, the adapter uses `session/resume` to refresh resume-capable warm sessions; instruction-policy changes use hot replacement on warm sessions that support replaceable prompts. The offline wire test covers adding, removing, and restoring tools on one warm ACP session. Whether the live agent re-lists tools still depends on the official agy runtime.

A `refusal` stop reason is reported as an explicit provider refusal. An empty `end_turn` remains tolerated to preserve OMP's warm `/retry` path.


## Limitations vs direct OAuth

- No direct model API endpoint or reverse-proxy mode.
- Credentials come from adapter-owned isolated profile files (Google browser consent and legacy file-token migration), gcloud Application Default Credentials, `GEMINI_API_KEY`, or a Gemini API key saved in OMP's auth store. Raw OAuth tokens supplied by hand and service accounts are not accepted. Legacy platform keychain, Secret Service and Credential Manager entries are inspected only for legacy detection and `logout --global` cleanup; see [Supported platforms](#supported-platforms).
- Usage and quota through a key saved in OMP's auth store can be incomplete, because the host usage provider is not passed that credential.
- Only models advertised by the ACP server are available.
- Only thinking levels confirmed by the ACP server are selectable.
- No arbitrary generation controls: temperature, top_p, seed, stop sequences, tool_choice, response format, or output-token limit.
- No exact API billing or complete subagent usage; cost and quota figures are estimates.
- No guaranteed prompt-cache hits, cache discounts, or identical tokenization.
- No full native history or hidden reasoning across a cold rebuild; server-side compaction is outside adapter control.
- No configurable per-tool native allowlist; `native-tools` supports `prefer`, `disabled`, and a fixed `search` allowlist for native web search, and global MCP servers remain.
- No standalone client; a usable ACP server, either the `agy` CLI (from `PATH` or the managed CLI) or the legacy managed ACP runtime, is required.

Detailed behavior, advanced settings and limitations: [CHANGELOG.md](CHANGELOG.md).

## Release tooling

For a prepared release, first update `CHANGELOG.md`, then run `npm run release:bump -- X.Y.Z`. The helper updates all six supported version declarations and runs the version consistency checker; it does not commit, tag, push or publish. `npm run check:versions` verifies the current metadata, and `node scripts/check-release-versions.mjs --release --tag vX.Y.Z` additionally checks the tag and changelog heading.

The `Release` workflow runs only for pushed `v*` tags. It reruns the offline check and validates the packed tarball against the tag and commit, then uses npm trusted publishing with provenance before creating or reusing the GitHub release, and runs `verify-marketplace` afterward. The tag run is the only publishing path; do not publish from a local checkout. A separate `Release dry run` workflow can verify an existing tag without publishing.

## Contributors

The Linux Secret Service credential handling and model metadata/fallback adaptations come from [Maddock (@notmaddock)](https://github.com/notmaddock)'s work, including [PR #2](https://github.com/SenCha930511/omp-antigravity-acp-provider/pull/2). Image-eviction continuity and hidden-seed guards are adapted from `ldfhhc/omp-antigravity-acp-provider`. Auth/discovery, Bun SQLite usage, CLI stat caching, quota timing, warmup and release-helper adaptations use work from `00lllooolll00/omp-antigravity-acp-provider`, with additional integration and lifecycle fixes in this repository.

See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for links to the fork projects and the separation between their adaptations and the upstream project attribution.

GitHub counts a contributor when a commit that credits them, as author or through a `Co-authored-by:` trailer, reaches the default branch ([contributor list](https://docs.github.com/en/repositories/viewing-activity-and-data-for-your-repository/viewing-a-projects-contributors), [co-authored commits](https://docs.github.com/en/pull-requests/how-tos/commit-changes/creating-a-commit-with-multiple-authors)). Until commits carrying that credit are on the default branch of the public repository, its contributors page will not list the addition.

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Upstream 0.1.15 code is incorporated into the owned runtime sources under `extension/runtime/` (MIT) and kept with attribution. Official Google executables and their licenses are separate.
