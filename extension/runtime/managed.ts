import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import type { File as ZipFile } from "unzipper";
import { z } from "zod";

import { loadConfig, type RuntimeUpdateMode } from "./config.ts";
import { usableApiKey } from "./constants.ts";
import {
	inspectAntigravityAuth,
	isAntigravityLoggedOut,
	resolveAntigravityAcpDirectory,
	resolveAntigravityAcpLaunch,
	type AntigravityLaunch,
} from "./acp/antigravity.ts";
import { AntigravityAcpConnection } from "./acp/connection.ts";
import { AcpOperationTimeoutError, AntigravityAcpError, errorMessage } from "./acp/errors.ts";
import { resolveManagedAcpCommand, type DirectCommand, type RuntimeLaunchPlan } from "./launch.ts";
import {
	compareRuntimeVersions,
	latestManifestRelease,
	parseTrustedRuntimeManifest,
	readBundledRuntimeManifest,
	RUNTIME_MANIFEST_URL,
	type RuntimeRelease,
	type RuntimeReleaseAsset,
	type TrustedRuntimeManifest,
} from "./acp/runtime-manifest.ts";

const execFileAsync = promisify(execFile);
const REGISTRY_URL =
	"https://raw.githubusercontent.com/agentclientprotocol/registry/main/antigravity-acp/agent.json";
const INSTALL_TIMEOUT_MS = 45 * 60_000;
const VALIDATION_TIMEOUT_MS = 90_000;
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60_000;
const LOCK_POLL_MS = 250;
const LOCK_STALE_MS = INSTALL_TIMEOUT_MS + 5 * 60_000;
let inFlight: Promise<void> | undefined;
let managedInFlight: Promise<void> | undefined;
let nextUpdateCheckAt = 0;
let backgroundUpdate: Promise<void> | undefined;
let backgroundUpdateError: string | undefined;

interface RegistryEntry {
	archive: string;
	cmd?: string;
	args?: string[];
}

interface OfficialRegistryRelease {
	version: string;
	entry: RegistryEntry;
}

export interface ResolvedRuntimeRelease extends RuntimeReleaseAsset {
	version: string;
	platform: string;
}

interface CachedManifest {
	checkedAt: number;
	manifest: TrustedRuntimeManifest;
}

interface CachedOfficialRelease {
	checkedAt: number;
	release: OfficialRegistryRelease;
}

const runtimeInstallRecordSchema = z.object({
	version: z.string(),
	platform: z.string(),
	archiveSha256: z.string(),
	binaryName: z.string().refine(isPlainBasename, "must be a plain basename"),
	binarySha256: z.string().regex(/^[0-9a-f]{64}$/i, "must be a SHA-256 hex digest"),
	harnessName: z.string().refine(isPlainBasename, "must be a plain basename"),
	harnessSha256: z.string().regex(/^[0-9a-f]{64}$/i, "must be a SHA-256 hex digest"),
	// Older records omitted these fields; downstream release checks still
	// require the archive identity and payload sizes before trusting them.
	archive: z.string().optional(),
	archiveBytes: z.number().optional(),
	binaryBytes: z.number().optional(),
	harnessBytes: z.number().optional(),
	installedAt: z.string().optional(),
});

type RuntimeInstallRecord = z.infer<typeof runtimeInstallRecordSchema>;

function isPlainBasename(value: string): boolean {
	return value.length > 0 && value !== "." && value !== ".." &&
		!value.includes("\0") && !value.includes(":") &&
		path.posix.basename(value) === value && path.win32.basename(value) === value;
}

export interface RuntimeSetupStatus {
	installed: boolean;
	launch?: AntigravityLaunch;
	installedVersion?: string;
	approvedVersion: string;
	updateAvailable: boolean;
	updateMode: RuntimeUpdateMode;
	platform: string;
	musl: boolean;
	backgroundError?: string;
}

export interface RuntimeUpdateStatus {
	installedVersion?: string;
	latestVersion: string;
	approvedVersion: string;
	updateAvailable: boolean;
	approvalPending: boolean;
	managed: boolean;
	launch?: AntigravityLaunch;
}

export interface ManagedConfigOptions {
	/** Explicit adapter config.json path (e.g. OMP's stateDir/config.json). */
	configPath?: string;
	/** "managed" ignores ambient AGY_ACP_BIN / PATH / ~/.local/bin overrides. */
	mode?: ManagedEnsureMode;
}

function resolveManagedLaunch(): AntigravityLaunch | undefined {
	const managed = resolveManagedAcpCommand();
	if (!managed) return undefined;
	return { command: managed.command, args: [...managed.args], source: "managed" };
}

function resolveLaunchForMode(mode: ManagedEnsureMode = "auto"): AntigravityLaunch | undefined {
	if (mode === "managed") return resolveManagedLaunch();
	try {
		return resolveAntigravityAcpLaunch();
	} catch {
		return undefined;
	}
}

function managedInstalledVersion(launch: AntigravityLaunch | undefined, mode: ManagedEnsureMode = "auto"): string | undefined {
	if (launch?.source === "managed") return readInstallRecord(path.dirname(launch.command))?.version;
	if (mode === "managed" && !launch) {
		return readInstallRecord(path.join(runtimeRoot(), "current"))?.version;
	}
	return undefined;
}

export function inspectRuntimeSetup(options: ManagedConfigOptions = {}): RuntimeSetupStatus {
	const mode = options.mode ?? "auto";
	const launch = resolveLaunchForMode(mode);
	const key = platformKey();
	const installedVersion = managedInstalledVersion(launch, mode);
	const approvedVersion = latestManifestRelease(readCachedManifest()?.manifest ?? readBundledRuntimeManifest()).version;
	return {
		installed: launch !== undefined,
		...(launch ? { launch } : {}),
		...(installedVersion ? { installedVersion } : {}),
		approvedVersion,
		updateAvailable: installedVersion !== undefined && compareRuntimeVersions(installedVersion, approvedVersion) < 0,
		updateMode: loadConfig(options.configPath).runtimeUpdates,
		platform: key,
		musl: isMuslLinux(),
		...(backgroundUpdateError ? { backgroundError: backgroundUpdateError } : {}),
	};
}

/** "auto" preserves the historical entry point: an externally selected
 * runtime is left alone. "managed" is the launch plan's explicit request and
 * must never be vetoed by whatever AGY_ACP_BIN happens to name. */
export type ManagedEnsureMode = "auto" | "managed";

/** Offline seams for the managed-install regression tests. Production callers
 * pass none and reach the signed manifest plus the real installer. */
export interface ManagedInstallSeams extends ManagedConfigOptions {
	resolveLatestRelease?: (
		key: string,
		force: boolean,
	) => Promise<{ release: ResolvedRuntimeRelease; officialVersion: string }>;
	installRuntime?: (
		release: ResolvedRuntimeRelease,
		onProgress?: (message: string) => void,
	) => Promise<{ version: string; changed: boolean; binary: string }>;
	/** Deterministic clock for the background update-check interval. */
	now?: () => number;
	/** Observes the scheduled background update check in tests. */
	onBackgroundUpdate?: (promise: Promise<void>) => void;
}

export function ensureAntigravityAcpReady(onProgress?: (message: string) => void): Promise<void> {
	inFlight ??= ensureOnce(onProgress, "auto").finally(() => {
		inFlight = undefined;
	});
	return inFlight;
}

/** Install or repair the managed runtime without consulting AGY_ACP_BIN. The
 * launch plan owns the decision to install; environment discovery must never
 * suppress it, and nothing here mutates the process environment. */
export function ensureManagedRuntime(
	onProgress?: (message: string) => void,
	seams: ManagedInstallSeams = {},
): Promise<void> {
	managedInFlight ??= ensureOnce(onProgress, "managed", seams).finally(() => {
		managedInFlight = undefined;
	});
	return managedInFlight;
}

export interface PrepareManagedRuntimeOptions extends ManagedConfigOptions {
	home?: string;
	platform?: NodeJS.Platform;
	/** Defaults to the real installer; tests inject an offline stub. */
	install?: (onProgress?: (message: string) => void) => Promise<void>;
	/** Defaults to the managed command for `home`/`platform`. */
	resolveManaged?: () => DirectCommand | undefined;
	onProgress?: (message: string) => void;
}

/**
 * Turn a launch plan into a spawnable one. Only a plan whose own resolution
 * selected the managed channel may install, and that install is explicit: a
 * stale adapter wrapper in AGY_ACP_BIN is an environment artifact, never a
 * reason to skip it. The environment is read-only here.
 */
export async function prepareManagedRuntime(
	plan: RuntimeLaunchPlan,
	options: PrepareManagedRuntimeOptions = {},
): Promise<RuntimeLaunchPlan> {
	if (!plan.installManaged) return plan;
	// A target may already exist, but the managed channel still owns update and
	// integrity checks. ensureManagedRuntime decides whether work is needed.
	const install = options.install ?? ((onProgress?: (message: string) => void) => ensureManagedRuntime(onProgress, { configPath: options.configPath }));
	await install(options.onProgress);
	const managed = (options.resolveManaged
		?? (() => resolveManagedAcpCommand(options.home, options.platform)))();
	if (!managed) {
		throw new Error("The managed ACP runtime is still missing after installation. Install it, set runtimeSource to \"cli\", or unset AGY_ACP_BIN if it names the adapter's generated wrapper.");
	}
	return {
		...plan,
		target: { kind: "direct", value: managed },
		quota: { kind: "acp", value: managed },
	};
}

export async function checkAntigravityAcpUpdate(
	force = false,
	options: ManagedConfigOptions = {},
): Promise<RuntimeUpdateStatus> {
	const mode = options.mode ?? "auto";
	const key = platformKey();
	const { release, officialVersion } = await resolveLatestRelease(key, force);
	const launch = resolveLaunchForMode(mode);
	const installedVersion = managedInstalledVersion(launch, mode);
	return {
		...(installedVersion ? { installedVersion } : {}),
		latestVersion: officialVersion,
		approvedVersion: release.version,
		updateAvailable: installedVersion === undefined || compareRuntimeVersions(installedVersion, release.version) < 0,
		approvalPending: compareRuntimeVersions(release.version, officialVersion) < 0,
		managed: mode === "managed" || launch === undefined || launch.source === "managed",
		...(launch ? { launch } : {}),
	};
}

export interface ManagedUpdateOptions extends ManagedConfigOptions {
	resolveLatestRelease?: ManagedInstallSeams["resolveLatestRelease"];
	installRuntime?: ManagedInstallSeams["installRuntime"];
}

export async function updateAntigravityAcpRuntime(
	onProgress?: (message: string) => void,
	options: ManagedUpdateOptions = {},
): Promise<{ version: string; changed: boolean; binary: string }> {
	configureDefaultAuth();
	const mode = options.mode ?? "auto";
	const selected = mode === "managed" ? undefined : inspectRuntimeSetup(options).launch;
	if (selected && selected.source !== "managed") {
		throw new AntigravityAcpError(
			"spawn",
			"The selected Antigravity ACP runtime is externally managed. Update it with its own installer; no managed runtime was installed.",
		);
	}
	const latestRelease = options.resolveLatestRelease ?? resolveLatestRelease;
	const install = options.installRuntime ?? installRuntime;
	const { release, officialVersion } = await latestRelease(platformKey(), true);
	onProgress?.(compareRuntimeVersions(release.version, officialVersion) < 0
		? `Signed runtime manifest approves Antigravity ACP ${release.version}; the official registry lists ${officialVersion} without a signed manifest yet.`
		: `Verified signed runtime manifest for Antigravity ACP ${release.version}.`);
	return install(release, onProgress);
}

async function ensureOnce(
	onProgress: ((message: string) => void) | undefined,
	mode: ManagedEnsureMode,
	seams: ManagedInstallSeams = {},
): Promise<void> {
	configureDefaultAuth();
	const updateMode = loadConfig(seams.configPath).runtimeUpdates;
	const currentDir = path.join(runtimeRoot(), "current");
	const envOverride = process.env.AGY_ACP_BIN?.trim();
	let hasEnvOverride = false;
	if (envOverride) {
		const expanded = envOverride === "~" || envOverride.startsWith("~/") || envOverride.startsWith("~\\")
			? path.join(os.homedir(), envOverride.slice(2))
			: envOverride;
		try {
			fs.accessSync(expanded, fs.constants.X_OK);
			hasEnvOverride = fs.statSync(expanded).isFile();
		} catch {
			hasEnvOverride = false;
		}
	}
	let repairedDir: string | undefined;
	if ((mode === "managed" || !hasEnvOverride) && fs.existsSync(currentDir)) {
		repairedDir = currentDir;
		try {
			repairRuntimeExecutablePermissions(currentDir);
		} catch (error) {
			// Automatic mode can reinstall a damaged payload; manual/notify keep
			// the existing fail-closed behavior rather than silently updating.
			if (updateMode !== "automatic") throw error;
		}
	}
	let managedLaunch: AntigravityLaunch | undefined;
	if (mode === "managed") {
		managedLaunch = resolveManagedLaunch();
	} else {
		let launch: AntigravityLaunch | undefined;
		try {
			launch = resolveAntigravityAcpLaunch();
		} catch {
		}
		if (launch && launch.source !== "managed") return;
		managedLaunch = launch;
	}
	const managedDirectory = managedLaunch ? path.dirname(managedLaunch.command) : undefined;
	if (managedDirectory && managedDirectory !== repairedDir) {
		try {
			repairRuntimeExecutablePermissions(managedDirectory);
		} catch (error) {
			if (updateMode !== "automatic") throw error;
		}
	}
	let damaged = false;
	if (managedLaunch) {
		const record = managedDirectory ? readInstallRecord(managedDirectory) : undefined;
		if (updateMode !== "automatic") {
			if (!managedDirectory || !record || !(await verifyRuntimeRecordPayload(managedDirectory, record))) {
				throw new Error("The managed Antigravity ACP runtime is damaged. Run /antigravity-acp update to repair it.");
			}
			return;
		}
		if (record && managedDirectory) {
			// Verify the payload before it can run. The network check stays in
			// the background, but a modified executable must never start.
			if (await verifyRuntimeRecordPayload(managedDirectory, record)) {
				scheduleBackgroundUpdate(managedLaunch, seams);
				return;
			}
			damaged = true;
		}
	}

	const latestRelease = seams.resolveLatestRelease ?? resolveLatestRelease;
	const install = seams.installRuntime ?? installRuntime;
	let resolved: Awaited<ReturnType<typeof resolveLatestRelease>>;
	try {
		resolved = await latestRelease(platformKey(), false);
	} catch (error) {
		// Registry or manifest outages must not disable a working managed runtime.
		if (managedLaunch && !damaged) return;
		throw error;
	}
	const { release } = resolved;
	const installedRecord = managedDirectory ? readInstallRecord(managedDirectory) : undefined;
	const installedVersion = installedRecord?.version;
	if (installedVersion && managedDirectory && installedRecord) {
		const comparison = compareRuntimeVersions(installedVersion, release.version);
		const intact = await verifyRuntimeRecordPayload(managedDirectory, installedRecord);
		if (comparison > 0) {
			// Never downgrade a newer valid payload just because the signed
			// manifest currently approves an older release.
			if (intact) return;
			throw new Error(`Managed Antigravity ACP ${installedVersion} is damaged and newer than the approved ${release.version}. Reinstall it manually.`);
		}
		if (comparison === 0 && intact && isInstalledRelease(managedDirectory, release)) return;
	}
	await install(release, onProgress);
}

// The inline check already proved the installed payload intact, so a failed
// update only delays the next release; it never blocks the current runtime.
function scheduleBackgroundUpdate(managedLaunch: AntigravityLaunch, seams: ManagedInstallSeams): void {
	const now = seams.now ?? Date.now;
	if (backgroundUpdate || now() < nextUpdateCheckAt) return;
	nextUpdateCheckAt = now() + UPDATE_CHECK_INTERVAL_MS;
	const latestRelease = seams.resolveLatestRelease ?? resolveLatestRelease;
	const install = seams.installRuntime ?? installRuntime;
	const directory = path.dirname(managedLaunch.command);
	const update = (async () => {
		backgroundUpdateError = undefined;
		const { release } = await latestRelease(platformKey(), false);
		const record = readInstallRecord(directory);
		if (record) {
			const comparison = compareRuntimeVersions(record.version, release.version);
			if (comparison > 0) {
				if (await verifyRuntimeRecordPayload(directory, record)) return;
				throw new Error(`Managed Antigravity ACP ${record.version} is damaged and newer than the approved ${release.version}. Reinstall it manually.`);
			}
			if (comparison === 0 && await verifyRuntimeRecordPayload(directory, record) && isInstalledRelease(directory, release)) return;
		}
		await install(release);
	})().catch((error: unknown) => {
		backgroundUpdateError = error instanceof Error ? error.message : String(error);
	}).finally(() => { backgroundUpdate = undefined; });
	backgroundUpdate = update;
	seams.onBackgroundUpdate?.(update);
}

async function resolveLatestRelease(
	key: string,
	force: boolean,
): Promise<{ release: ResolvedRuntimeRelease; officialVersion: string }> {
	const [manifest, official] = await Promise.all([
		loadRuntimeManifest(force),
		fetchOfficialRelease(key, force),
	]);
	const approved = latestManifestRelease(manifest);
	const selected = selectApprovedRelease(manifest, official.version) ?? approved;
	const asset = selected.platforms[key];
	if (!asset) throw new Error(`No signed Antigravity ACP ${selected.version} build for ${key}`);
	if (selected.version === official.version && asset.archive !== official.entry.archive) {
		throw new Error("Signed runtime manifest differs from the official ACP registry archive");
	}
	return {
		release: { version: selected.version, platform: key, ...asset },
		officialVersion: official.version,
	};
}

export function selectApprovedRelease(
	manifest: TrustedRuntimeManifest,
	officialVersion: string,
): RuntimeRelease | undefined {
	return manifest.releases.find((release) => release.version === officialVersion);
}

async function loadRuntimeManifest(force: boolean): Promise<TrustedRuntimeManifest> {
	if (!force) {
		const cached = readCachedManifest();
		if (cached && Date.now() - cached.checkedAt < UPDATE_CHECK_INTERVAL_MS) return cached.manifest;
	}
	try {
		const response = await fetch(RUNTIME_MANIFEST_URL, { signal: AbortSignal.timeout(15_000) });
		if (!response.ok) throw new Error(`Runtime manifest returned HTTP ${response.status}`);
		const manifest = parseTrustedRuntimeManifest(await readBoundedText(response, 256 * 1024));
		writeCachedManifest(manifest);
		return manifest;
	} catch {
		// The package always carries a signed bootstrap catalog. A forced check
		// still refreshes the official registry below, so a newer unapproved
		// release is reported rather than silently installed.
		return readCachedManifest()?.manifest ?? readBundledRuntimeManifest();
	}
}

async function fetchOfficialRelease(key: string, force: boolean): Promise<OfficialRegistryRelease> {
	if (!force) {
		const cached = readCachedOfficialRelease(key);
		if (cached && Date.now() - cached.checkedAt < UPDATE_CHECK_INTERVAL_MS) return cached.release;
	}
	try {
		const response = await fetch(REGISTRY_URL, { signal: AbortSignal.timeout(15_000) });
		if (!response.ok) throw new Error(`ACP registry returned HTTP ${response.status}`);
		const document = JSON.parse(await readBoundedText(response, 256 * 1024)) as {
			version?: unknown;
			distribution?: { binary?: Record<string, RegistryEntry> };
		};
		if (typeof document.version !== "string") throw new Error("ACP registry version is missing");
		compareRuntimeVersions(document.version, document.version);
		const entry = document.distribution?.binary?.[key];
		if (!entry?.archive) throw new Error(`ACP registry has no ${key} artifact`);
		const release = { version: document.version, entry };
		writeCachedOfficialRelease(key, release);
		return release;
	} catch (error) {
		if (!force) {
			const cached = readCachedOfficialRelease(key);
			if (cached) return cached.release;
		}
		throw error;
	}
}

export function runtimeSetupError(
	cause: unknown,
	release: Pick<ResolvedRuntimeRelease, "platform" | "version">,
): AntigravityAcpError {
	const intelInitializeHang =
		release.platform === "darwin-x86_64" &&
		cause instanceof AcpOperationTimeoutError &&
		cause.phase === "initialize";
	const guidance = intelInitializeHang
		? `The standalone managed runtime (${release.version}) timed out during initialize on Intel macOS. ` +
			"This matches the known Hardened Runtime/libffi hang in standalone Intel macOS builds (https://github.com/google-gemini/antigravity-cli/issues/1393). " +
			"Longer timeouts or repeated downloads will not repair an affected binary. " +
			"Install and use the official `agy` CLI instead (auto selection prefers it), or set AGY_ACP_BIN to a trusted installation. " +
			"This provider does not remove or replace code signatures."
		: "Set AGY_ACP_BIN to a trusted manual installation if needed.";
	return new AntigravityAcpError(
		"spawn",
		`Google Antigravity ACP setup failed: ${errorMessage(cause)}. ${guidance}`,
		{ cause },
	);
}

async function installRuntime(
	release: ResolvedRuntimeRelease,
	onProgress?: (message: string) => void,
): Promise<{ version: string; changed: boolean; binary: string }> {
	try {
		if (isMuslLinux()) {
			throw new Error(
				"Google publishes a glibc Linux binary; Alpine/musl is not supported. Use a glibc container or AGY_ACP_BIN override.",
			);
		}
		onProgress?.(`Preparing Antigravity ACP ${release.version}…`);
		const root = runtimeRoot();
		return await withInstallLock(root, async () => {
			const current = await currentManagedRecord(root);
			if (
				current?.record.archiveSha256 === release.archiveSha256 &&
				isInstalledRelease(path.dirname(current.binary), release)
			) {
				return { version: current.record.version, changed: false, binary: current.binary };
			}
			if (current && compareRuntimeVersions(current.record.version, release.version) > 0) {
				return { version: current.record.version, changed: false, binary: current.binary };
			}

			const destination = path.join(root, "versions", release.archiveSha256);
			const binary = path.join(destination, release.binaryName);
			const destinationValid = await isInstalledReleasePayload(destination, release);
			const changed = current?.record.archiveSha256 !== release.archiveSha256 || !destinationValid;
			if (!destinationValid) await installRelease(destination, release, onProgress);
			pointCurrentAt(root, destination);
			onProgress?.(`Antigravity ACP ${release.version} is ready.`);
			return { version: release.version, changed, binary };
		});
	} catch (cause) {
		throw runtimeSetupError(cause, release);
	}
}

async function installRelease(
	destination: string,
	release: ResolvedRuntimeRelease,
	onProgress?: (message: string) => void,
): Promise<void> {
	const versions = path.dirname(destination);
	fs.mkdirSync(versions, { recursive: true, mode: 0o700 });
	const staging = fs.mkdtempSync(path.join(versions, ".install-"));
	const archive = path.join(staging, "download.zip");
	const runtime = path.join(staging, "runtime");
	fs.mkdirSync(runtime, { mode: 0o700 });
	try {
		onProgress?.("Downloading the Antigravity ACP server (this is a large download)…");
		const archiveSha256 = await download(release, archive, onProgress);
		if (archiveSha256 !== release.archiveSha256) throw new Error("Antigravity ACP archive SHA-256 mismatch");
		onProgress?.("Extracting the verified Antigravity ACP runtime…");
		await extractRuntimeArchive(archive, runtime, release);
		fs.rmSync(archive, { force: true });
		if (process.platform !== "win32") {
			fs.chmodSync(path.join(runtime, release.binaryName), 0o755);
			fs.chmodSync(path.join(runtime, release.harnessName), 0o755);
		}
		if (process.platform === "darwin") {
			await Promise.all(
				[release.binaryName, release.harnessName].map((name) =>
					execFileAsync("xattr", ["-d", "com.apple.quarantine", path.join(runtime, name)]).catch(() => undefined),
				),
			);
		}
		onProgress?.("Starting the downloaded runtime for ACP validation…");
		await validateRuntime(runtime, release);
		const [binarySha256, harnessSha256] = await Promise.all([
			fileSha256(path.join(runtime, release.binaryName)),
			fileSha256(path.join(runtime, release.harnessName)),
		]);
		const record: RuntimeInstallRecord = {
			version: release.version,
			platform: release.platform,
			archive: release.archive,
			archiveSha256: release.archiveSha256,
			archiveBytes: release.archiveBytes,
			binaryName: release.binaryName,
			binaryBytes: release.binaryBytes,
			binarySha256,
			harnessName: release.harnessName,
			harnessBytes: release.harnessBytes,
			harnessSha256,
			installedAt: new Date().toISOString(),
		};
		fs.writeFileSync(path.join(runtime, "install-integrity.json"), `${JSON.stringify(record, null, 2)}\n`, {
			mode: 0o600,
		});
		try {
			fs.renameSync(runtime, destination);
		} catch (error) {
			if (await isInstalledReleasePayload(destination, release)) {
				// Another installer completed the same verified release.
			} else if (fs.existsSync(destination)) {
				// A same-size corrupt payload must not satisfy the old size-only
				// check and suppress the repair we just downloaded.
				fs.rmSync(destination, { recursive: true, force: true });
				fs.renameSync(runtime, destination);
			} else {
				throw error;
			}
		}
	} finally {
		fs.rmSync(staging, { recursive: true, force: true });
	}
}

async function extractRuntimeArchive(
	archivePath: string,
	destination: string,
	release: ResolvedRuntimeRelease,
): Promise<void> {
	const { Open } = await import("./zip-archive.ts");
	const archive = await Open.file(archivePath);
	validateRuntimeArchiveEntries(archive.files, release);
	const expected = new Map<string, number>([
		[release.binaryName, release.binaryBytes],
		[release.harnessName, release.harnessBytes],
	]);
	for (const entry of archive.files) {
		const size = expected.get(entry.path)!;
		await pipeline(entry.stream(), fs.createWriteStream(path.join(destination, entry.path), { flags: "wx", mode: 0o600 }));
		if (fs.statSync(path.join(destination, entry.path)).size !== size) {
			throw new Error(`ACP archive file was truncated: ${entry.path}`);
		}
	}
}

export function validateRuntimeArchiveEntries(
	entries: Array<Pick<ZipFile, "type" | "path" | "compressionMethod" | "uncompressedSize">>,
	release: RuntimeReleaseAsset,
): void {
	const expected = new Map<string, number>([
		[release.binaryName, release.binaryBytes],
		[release.harnessName, release.harnessBytes],
	]);
	if (entries.length !== expected.size) throw new Error("ACP archive contains an unexpected number of files");
	for (const entry of entries) {
		const size = expected.get(entry.path);
		if (
			size === undefined ||
			entry.type !== "File" ||
			entry.path.includes("/") ||
			entry.path.includes("\\") ||
			(entry.compressionMethod !== 0 && entry.compressionMethod !== 8) ||
			entry.uncompressedSize !== size
		) {
			throw new Error("ACP archive contains an unexpected, unsafe, or incorrectly sized file");
		}
		expected.delete(entry.path);
	}
	if (expected.size !== 0) throw new Error("ACP archive is missing a required runtime file");
}

export function isExpectedRuntimeIdentity(
	initialized: {
		protocolVersion: number;
		agentInfo?: { name: string; version: string } | null;
	},
	releaseVersion: string,
): boolean {
	// Google reports the release as "agy_acp_server_<semver>" even though the
	// registry and signed manifest use bare semver. Accept both representations,
	// but keep the agent name and complete version match strict.
	const reportedVersion = initialized.agentInfo?.version;
	return (
		initialized.protocolVersion === 1 &&
		initialized.agentInfo?.name === "antigravity-acp" &&
		(reportedVersion === releaseVersion || reportedVersion === `agy_acp_server_${releaseVersion}`)
	);
}

async function validateRuntime(directory: string, release: ResolvedRuntimeRelease): Promise<void> {
	const connection = new AntigravityAcpConnection({
		cwd: directory,
		command: path.join(directory, release.binaryName),
		args: release.args,
		initializeTimeoutMs: VALIDATION_TIMEOUT_MS,
		operationTimeoutMs: VALIDATION_TIMEOUT_MS,
	});
	try {
		const initialized = await connection.initialize();
		if (!isExpectedRuntimeIdentity(initialized, release.version)) {
			throw new Error("Downloaded runtime did not identify as the expected Antigravity ACP release");
		}
	} finally {
		await connection.close();
	}
}

async function download(
	release: ResolvedRuntimeRelease,
	destination: string,
	onProgress?: (message: string) => void,
): Promise<string> {
	const response = await fetch(release.archive, { signal: AbortSignal.timeout(INSTALL_TIMEOUT_MS) });
	if (!response.ok || !response.body) throw new Error(`ACP server download returned HTTP ${response.status}`);
	const hash = createHash("sha256");
	let received = 0;
	let lastReported = 0;
	const progress = new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			received += chunk.byteLength;
			if (received > release.archiveBytes) throw new Error("ACP server download exceeded its signed size");
			hash.update(chunk);
			const percent = Math.floor((received / release.archiveBytes) * 100);
			if (percent >= lastReported + 10) {
				lastReported = percent;
				onProgress?.(`Downloading Antigravity ACP: ${percent}%`);
			}
			controller.enqueue(chunk);
		},
	});
	await pipeline(response.body.pipeThrough(progress), fs.createWriteStream(destination, { mode: 0o600 }));
	if (received !== release.archiveBytes) throw new Error("ACP server download size did not match its signed manifest");
	return hash.digest("hex");
}

function isInstalledRelease(directory: string, release: ResolvedRuntimeRelease): boolean {
	const record = readInstallRecord(directory);
	return (
		record?.version === release.version &&
		record.platform === release.platform &&
		record.archive === release.archive &&
		record.archiveSha256 === release.archiveSha256 &&
		record.archiveBytes === release.archiveBytes &&
		record.binaryName === release.binaryName &&
		record.binaryBytes === release.binaryBytes &&
		record.harnessName === release.harnessName &&
		record.harnessBytes === release.harnessBytes &&
		validRuntimeFile(path.join(directory, release.binaryName), release.binaryBytes) &&
		validRuntimeFile(path.join(directory, release.harnessName), release.harnessBytes)
	);
}

function readInstallRecord(directory: string): RuntimeInstallRecord | undefined {
	try {
		const file = path.join(directory, "install-integrity.json");
		if (fs.statSync(file).size > 8 * 1024) return undefined;
		const parsed = runtimeInstallRecordSchema.safeParse(JSON.parse(fs.readFileSync(file, "utf8")));
		if (!parsed.success) return undefined;
		compareRuntimeVersions(parsed.data.version, parsed.data.version);
		return parsed.data;
	} catch {
		return undefined;
	}
}

function validRuntimeRecordPayload(directory: string, record: RuntimeInstallRecord): boolean {
	return (
		typeof record.binaryBytes === "number" &&
		typeof record.harnessBytes === "number" &&
		validRuntimeFile(path.join(directory, record.binaryName), record.binaryBytes) &&
		validRuntimeFile(path.join(directory, record.harnessName), record.harnessBytes)
	);
}

async function verifyRuntimeRecordPayload(directory: string, record: RuntimeInstallRecord): Promise<boolean> {
	if (!validRuntimeRecordPayload(directory, record)) return false;
	const [binarySha256, harnessSha256] = await Promise.all([
		fileSha256(path.join(directory, record.binaryName)),
		fileSha256(path.join(directory, record.harnessName)),
	]);
	return binarySha256 === record.binarySha256 && harnessSha256 === record.harnessSha256;
}

async function isInstalledReleasePayload(directory: string, release: ResolvedRuntimeRelease): Promise<boolean> {
	const record = readInstallRecord(directory);
	return record !== undefined && isInstalledRelease(directory, release) && await verifyRuntimeRecordPayload(directory, record);
}

async function currentManagedRecord(root: string): Promise<{ record: RuntimeInstallRecord; binary: string } | undefined> {
	const current = path.join(root, "current");
	const record = readInstallRecord(current);
	if (!record || !(await verifyRuntimeRecordPayload(current, record))) return undefined;
	return { record, binary: path.join(current, record.binaryName) };
}

function readCachedManifest(): CachedManifest | undefined {
	try {
		const file = manifestCachePath();
		if (fs.statSync(file).size > 512 * 1024) return undefined;
		const value = JSON.parse(fs.readFileSync(file, "utf8")) as {
			checkedAt?: unknown;
			manifest?: unknown;
		};
		if (typeof value.checkedAt !== "number" || typeof value.manifest !== "string") return undefined;
		return { checkedAt: value.checkedAt, manifest: parseTrustedRuntimeManifest(value.manifest) };
	} catch {
		return undefined;
	}
}

function writeTextAtomic(file: string, content: string): void {
	const temporary = `${file}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temporary, content, { mode: 0o600 });
		fs.renameSync(temporary, file);
	} finally {
		fs.rmSync(temporary, { force: true });
	}
}

function writeCachedManifest(manifest: TrustedRuntimeManifest): void {
	const file = manifestCachePath();
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	writeTextAtomic(
		file,
		`${JSON.stringify({ checkedAt: Date.now(), manifest: JSON.stringify(manifest) }, null, 2)}\n`,
	);
}

function manifestCachePath(): string {
	return path.join(runtimeRoot(), "runtime-manifest-cache.json");
}

function readCachedOfficialRelease(key: string): CachedOfficialRelease | undefined {
	try {
		const file = officialCachePath(key);
		if (fs.statSync(file).size > 256 * 1024) return undefined;
		const value = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<CachedOfficialRelease>;
		if (
			typeof value.checkedAt !== "number" ||
			typeof value.release?.version !== "string" ||
			typeof value.release.entry?.archive !== "string"
		) {
			return undefined;
		}
		compareRuntimeVersions(value.release.version, value.release.version);
		return value as CachedOfficialRelease;
	} catch {
		return undefined;
	}
}

function writeCachedOfficialRelease(key: string, release: OfficialRegistryRelease): void {
	const file = officialCachePath(key);
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	writeTextAtomic(file, `${JSON.stringify({ checkedAt: Date.now(), release }, null, 2)}\n`);
}

function officialCachePath(key: string): string {
	return path.join(runtimeRoot(), `official-registry-${key}.json`);
}

function runtimeRoot(): string {
	return path.join(os.homedir(), ".local", "opt", "agy-acp");
}

const LOCK_OWNER_FILE = "owner.json";
const LOCK_TAKEOVER_CLAIM = ".stale-takeover";
const LOCK_CLAIM_STALE_MS = 1_000;

interface LockOwner {
	pid: number;
	createdAt: number;
	token: string;
}

interface LockRecord {
	pid?: unknown;
	createdAt?: unknown;
	token?: unknown;
}

function readLockRecord(file: string): LockRecord | undefined {
	try {
		const value = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
		if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
		return value as LockRecord;
	} catch {
		return undefined;
	}
}

function validLockOwner(record: LockRecord | undefined): record is LockOwner {
	return (
		typeof record?.pid === "number" && Number.isInteger(record.pid) && record.pid > 0 &&
		typeof record.createdAt === "number" && typeof record.token === "string"
	);
}

function processIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM means the process exists but belongs to another user. Only
		// ESRCH proves it is gone; unknown errors must not steal a live lock.
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

export function isStaleLock(lock: string): boolean {
	const record = readLockRecord(path.join(lock, LOCK_OWNER_FILE));
	if (record) {
		if (typeof record.pid === "number" && Number.isInteger(record.pid) && record.pid > 0) {
			// A live PID never expires by age, even if its timestamp is old.
			return !processIsAlive(record.pid);
		}
		if (typeof record.createdAt !== "number") return true;
		return Date.now() - record.createdAt > LOCK_STALE_MS;
	}
	try {
		return Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS;
	} catch {
		return true;
	}
}

function readTakeoverClaim(claim: string): LockOwner | undefined {
	const record = readLockRecord(claim);
	return validLockOwner(record) ? record : undefined;
}

function ownsTakeoverClaim(lock: string, ownerToken: string): boolean {
	return readTakeoverClaim(path.join(lock, LOCK_TAKEOVER_CLAIM))?.token === ownerToken;
}

function releaseTakeoverClaim(lock: string, ownerToken: string): void {
	if (!ownsTakeoverClaim(lock, ownerToken)) return;
	try {
		fs.rmSync(path.join(lock, LOCK_TAKEOVER_CLAIM), { force: true });
	} catch {
		// The lock or claim is already gone.
	}
}

function sameFile(left: fs.Stats, right: fs.Stats): boolean {
	if (left.dev !== right.dev || left.ino !== right.ino) return false;
	if (left.ino !== 0) return true;
	return left.size === right.size && left.mtimeMs === right.mtimeMs;
}

// A claim left by a crashed taker must not block recovery forever. Rename the
// observed claim to a unique quarantine path, then verify that the moved file
// is the same one we inspected. If another taker won the race, put its claim
// back instead of deleting it.
function recoverStaleTakeoverClaim(lock: string): boolean {
	const claim = path.join(lock, LOCK_TAKEOVER_CLAIM);
	let observed: fs.Stats;
	try {
		observed = fs.lstatSync(claim);
	} catch {
		return true;
	}
	const record = observed.isFile() ? readLockRecord(claim) : undefined;
	if (record && typeof record.pid === "number" && Number.isInteger(record.pid) && record.pid > 0) {
		if (processIsAlive(record.pid)) return false;
	} else if (Date.now() - observed.mtimeMs <= LOCK_CLAIM_STALE_MS) {
		// A concurrent taker may still be writing its claim.
		return false;
	}
	const quarantine = path.join(lock, `.stale-takeover-${process.pid}-${randomUUID()}`);
	try {
		fs.renameSync(claim, quarantine);
	} catch {
		return false;
	}
	let moved: fs.Stats;
	try {
		moved = fs.lstatSync(quarantine);
	} catch {
		return true;
	}
	if (!sameFile(observed, moved)) {
		try {
			fs.linkSync(quarantine, claim);
			fs.rmSync(quarantine, { force: true });
		} catch {
			// Leave the quarantined claim; its owner will fail closed.
		}
		return false;
	}
	fs.rmSync(quarantine, { recursive: true, force: true });
	return true;
}

export function tryClaimStaleLock(lock: string, ownerToken: string): boolean {
	const claim = path.join(lock, LOCK_TAKEOVER_CLAIM);
	const record: LockOwner = { pid: process.pid, createdAt: Date.now(), token: ownerToken };
	for (;;) {
		try {
			fs.writeFileSync(claim, JSON.stringify(record), { flag: "wx", mode: 0o600 });
			return true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return false;
			if (code !== "EEXIST") throw error;
		}
		const existing = readLockRecord(claim);
		if (existing?.token === ownerToken && existing.pid === process.pid) return true;
		if (!recoverStaleTakeoverClaim(lock)) return false;
	}
}

export async function withInstallLock<T>(root: string, operation: () => Promise<T>): Promise<T> {
	fs.mkdirSync(root, { recursive: true, mode: 0o700 });
	const lock = path.join(root, ".update-lock");
	const ownerToken = randomUUID();
	const deadline = Date.now() + INSTALL_TIMEOUT_MS;
	for (;;) {
		try {
			fs.mkdirSync(lock, { mode: 0o700 });
			fs.writeFileSync(path.join(lock, LOCK_OWNER_FILE), JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: ownerToken }), {
				mode: 0o600,
			});
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			if (isStaleLock(lock) && tryClaimStaleLock(lock, ownerToken)) {
				if (ownsTakeoverClaim(lock, ownerToken) && isStaleLock(lock)) {
					try {
						fs.rmSync(lock, { recursive: true, force: true });
					} catch (error) {
						releaseTakeoverClaim(lock, ownerToken);
						throw error;
					}
					continue;
				}
				releaseTakeoverClaim(lock, ownerToken);
			}
			if (Date.now() >= deadline) throw new Error("Timed out waiting for another ACP runtime update");
			await delay(LOCK_POLL_MS);
		}
	}
	try {
		return await operation();
	} finally {
		// A stale-lock takeover may have replaced this directory while the
		// operation was running. Never remove the new owner's lock.
		try {
			if (readLockRecord(path.join(lock, LOCK_OWNER_FILE))?.token === ownerToken) {
				fs.rmSync(lock, { recursive: true, force: true });
			}
		} catch {
			// The lock is already gone or owned by someone else.
		}
	}
}

export function repairRuntimeExecutablePermissions(
	directory: string,
	platform: NodeJS.Platform = process.platform,
): string[] {
	if (platform === "win32") return [];
	const repaired: string[] = [];
	for (const name of ["agy_acp_server.par", "localharness_external"] as const) {
		const file = path.join(directory, name);
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				throw new Error(`Managed ACP runtime payload is missing: ${name}`);
			}
			throw error;
		}
		if (!stat.isFile()) throw new Error(`Managed ACP runtime payload is not a regular file: ${name}`);
		const permissions = stat.mode & 0o777;
		const executablePermissions = permissions | ((permissions & 0o444) >> 2);
		if (permissions !== executablePermissions) {
			fs.chmodSync(file, executablePermissions);
			repaired.push(name);
		}
	}
	return repaired;
}

function pointCurrentAt(root: string, destination: string): void {
	const current = path.join(root, "current");
	const temporary = path.join(root, `.current-${process.pid}-${randomUUID()}`);
	fs.symlinkSync(
		process.platform === "win32" ? destination : path.relative(root, destination),
		temporary,
		process.platform === "win32" ? "junction" : "dir",
	);
	let replaceDirectly = process.platform !== "win32";
	if (replaceDirectly) {
		try {
			// A legacy `current` may be a real directory, which POSIX rename
			// cannot replace with a symlink. Use the backup path for it.
			if (!fs.lstatSync(current).isSymbolicLink()) replaceDirectly = false;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				fs.rmSync(temporary, { recursive: true, force: true });
				throw error;
			}
		}
	}
	if (replaceDirectly) {
		// POSIX rename replaces the old symlink atomically, so there is no
		// window in which the managed runtime has no `current` entry.
		fs.renameSync(temporary, current);
		return;
	}
	// Windows cannot rename over an existing junction, and legacy installs may
	// have a real directory. Move the old entry aside, install the new one, and
	// roll back if the second rename fails.
	const backup = path.join(root, `.current-old-${process.pid}-${randomUUID()}`);
	let moved = false;
	try {
		fs.renameSync(current, backup);
		moved = true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			fs.rmSync(temporary, { recursive: true, force: true });
			throw error;
		}
	}
	try {
		fs.renameSync(temporary, current);
	} catch (error) {
		try { fs.rmSync(temporary, { recursive: true, force: true }); } catch {}
		if (moved) fs.renameSync(backup, current);
		throw error;
	}
	if (moved) fs.rmSync(backup, { recursive: true, force: true });
}

function readWritableAuthSettings(settingsFile: string): Record<string, unknown> | undefined {
	if (!fs.existsSync(settingsFile)) return {};
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		return parsed as Record<string, unknown>;
	} catch {
		return undefined;
	}
}

function configureDefaultAuth(): void {
	const directory = resolveAntigravityAcpDirectory();
	if (isAntigravityLoggedOut(directory)) return;
	const settingsFile = path.join(directory, "settings.json");
	const tokenFile = path.join(directory, "acp_token.json");
	const cliTokenFile = path.join(directory, "antigravity-oauth-token");
	if (fs.existsSync(tokenFile) || fs.existsSync(cliTokenFile)) return;
	const settings = readWritableAuthSettings(settingsFile);
	if (settings === undefined) return;
	if (settings.auth && typeof settings.auth === "object") return;
	if (inspectAntigravityAuth(directory).status === "gcp-adc") return;
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	const type = usableApiKey(process.env.GEMINI_API_KEY) ? "gemini-api-key" : "oauth-personal";
	const temporary = `${settingsFile}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temporary, `${JSON.stringify({ ...settings, auth: { type } }, null, 2)}\n`, { mode: 0o600 });
		fs.renameSync(temporary, settingsFile);
	} finally {
		try { fs.rmSync(temporary, { force: true }); } catch {}
	}
}

export function platformKey(): string {
	if (!(process.platform === "linux" || process.platform === "darwin" || process.platform === "win32")) {
		throw new Error(`Unsupported Antigravity ACP platform: ${process.platform}`);
	}
	if (process.arch !== "x64" && process.arch !== "arm64") {
		throw new Error(`Unsupported Antigravity ACP architecture: ${process.arch}`);
	}
	const platform = process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux";
	const architecture = process.arch === "arm64" ? "aarch64" : "x86_64";
	return `${platform}-${architecture}`;
}

export function isMuslLinux(): boolean {
	if (process.platform !== "linux") return false;
	if (fs.existsSync("/etc/alpine-release")) return true;
	const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
	return !report?.header?.glibcVersionRuntime;
}

async function fileSha256(file: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
	return hash.digest("hex");
}

function validRuntimeFile(file: string, bytes: number): boolean {
	try {
		const stat = fs.statSync(file);
		return stat.isFile() && stat.size === bytes && (process.platform === "win32" || (stat.mode & 0o111) !== 0);
	} catch {
		return false;
	}
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
	if (!response.body) throw new Error("Response body is missing");
	const reader = response.body.getReader();
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let text = "";
	let bytes = 0;
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			if (!value) continue;
			bytes += value.byteLength;
			if (bytes > maxBytes) {
				await reader.cancel().catch(() => undefined);
				throw new Error(`Response exceeds ${maxBytes} bytes`);
			}
			text += decoder.decode(value, { stream: true });
		}
		text += decoder.decode();
		return text;
	} finally {
		reader.releaseLock();
	}
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}
