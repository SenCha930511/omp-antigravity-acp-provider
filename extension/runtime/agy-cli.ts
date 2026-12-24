import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createGunzip } from "node:zlib";

import { writeJsonAtomic } from "../fs-atomic.ts";
import { compareRuntimeVersions } from "./acp/runtime-manifest.ts";
import { loadConfig } from "./config.ts";
import { withInstallLock } from "./install-lock.ts";

const execFileAsync = promisify(execFile);

export const AGY_CLI_MANIFEST_BASE_URL =
	"https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60_000;
const MANIFEST_TIMEOUT_MS = 15_000;
const DOWNLOAD_STALL_TIMEOUT_MS = 60_000;
const MANIFEST_MAX_BYTES = 64 * 1024;
const INSTALL_RECORD_MAX_BYTES = 16 * 1024;
const ARCHIVE_EXECUTABLE_NAME = "antigravity";

export interface ManagedAgyCliManifest {
	version: string;
	url: string;
	sha512: string;
}

export interface ManagedAgyCliInstallRecord {
	version: string;
	platform: string;
	url: string;
	sha512: string;
	binaryBytes: number;
	binarySha512: string;
	payloadDir?: string;
	installedAt: string;
	checkedAt: string;
}

export interface ResolvedManagedAgyCli {
	version: string;
	binary: string;
	record: ManagedAgyCliInstallRecord;
}

export interface ManagedAgyCliUpdateStatus {
	channel: "managed";
	installedVersion?: string;
	latestVersion: string;
	approvedVersion: string;
	updateAvailable: boolean;
	approvalPending: boolean;
	managed: boolean;
}

export interface ManagedAgyCliSetupStatus {
	installed: boolean;
	installedVersion?: string;
	approvedVersion?: string;
	updateAvailable: boolean;
	backgroundError?: string;
	binary?: string;
}

export interface ManagedAgyCliOptions {
	home?: string;
	platform?: NodeJS.Platform;
	arch?: string;
	musl?: boolean;
	now?: () => number;
	configPath?: string;
	fetch?: typeof fetch;
	stallTimeoutMs?: number;
	onBackgroundUpdate?: (promise: Promise<void>) => void;
}

let nextUpdateCheckAt = 0;
let backgroundUpdate: Promise<void> | undefined;
let backgroundUpdateError: string | undefined;
const latestManifest = new Map<string, { manifest: ManagedAgyCliManifest; checkedAt: number }>();
let cachedHostMuslLinux: boolean | undefined;

export function isMuslLinux(platform: NodeJS.Platform = process.platform): boolean {
	if (platform !== "linux" || process.platform !== "linux") return false;
	if (cachedHostMuslLinux !== undefined) return cachedHostMuslLinux;
	const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
	cachedHostMuslLinux = fs.existsSync("/etc/alpine-release") || !report?.header?.glibcVersionRuntime;
	return cachedHostMuslLinux;
}

export function managedAgyCliPlatformKey(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
	musl: boolean = isMuslLinux(platform),
): string {
	const architecture = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : undefined;
	if (!architecture) throw new Error(`Unsupported Antigravity CLI architecture: ${arch}`);
	switch (platform) {
		case "darwin":
			return `darwin_${architecture}`;
		case "linux":
			return `linux_${architecture}${musl ? "_musl" : ""}`;
		case "win32":
			return `windows_${architecture}`;
		case "android":
			return `android_${architecture}`;
		default:
			throw new Error(`Unsupported Antigravity CLI platform: ${platform}`);
	}
}

export function managedAgyCliRoot(home = os.homedir()): string {
	return path.join(home, ".local", "opt", "agy-cli");
}

function binaryName(platform: NodeJS.Platform): string {
	return platform === "win32" ? "agy.exe" : "agy";
}

function optionsHome(options: ManagedAgyCliOptions): string {
	return options.home ?? os.homedir();
}

function optionsPlatform(options: ManagedAgyCliOptions): NodeJS.Platform {
	return options.platform ?? process.platform;
}

function optionsNow(options: ManagedAgyCliOptions): number {
	return (options.now ?? Date.now)();
}

function optionsKey(options: ManagedAgyCliOptions): string {
	const platform = optionsPlatform(options);
	return managedAgyCliPlatformKey(platform, options.arch, options.musl ?? isMuslLinux(platform));
}

function isValidVersion(value: unknown): value is string {
	return typeof value === "string" && /^\d+\.\d+\.\d+$/u.test(value);
}

function isSha512Hex(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{128}$/u.test(value);
}

function validateStorageUrl(value: string, platformKey: string): string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error("Antigravity CLI manifest URL is invalid");
	}
	if (
		url.protocol !== "https:" ||
		url.hostname !== "storage.googleapis.com" ||
		url.username ||
		url.password ||
		url.port ||
		url.hash
	) {
		throw new Error("Antigravity CLI manifest URL is not a trusted storage.googleapis.com HTTPS URL");
	}
	const expectedSuffix = platformKey.startsWith("windows_") ? ".exe" : ".tar.gz";
	if (!url.pathname.endsWith(expectedSuffix)) {
		throw new Error(`Antigravity CLI manifest URL does not match the ${platformKey} artifact type`);
	}
	return value;
}

function parseManifest(text: string, platformKey: string): ManagedAgyCliManifest {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (cause) {
		throw new Error("Antigravity CLI manifest is malformed JSON", { cause });
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Antigravity CLI manifest is invalid");
	}
	const record = value as Record<string, unknown>;
	if (!isValidVersion(record.version)) throw new Error("Antigravity CLI manifest version is invalid");
	if (typeof record.url !== "string") throw new Error("Antigravity CLI manifest URL is invalid");
	const url = validateStorageUrl(record.url, platformKey);
	if (!isSha512Hex(record.sha512)) throw new Error("Antigravity CLI manifest SHA-512 is invalid");
	return { version: record.version, url, sha512: record.sha512 };
}

function isSafePayloadDir(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value !== "." && value !== ".." &&
		!value.startsWith(".") && !value.includes("\0") && !value.includes("/") && !value.includes("\\") &&
		path.posix.basename(value) === value && path.win32.basename(value) === value;
}

function parseInstallRecord(value: unknown): ManagedAgyCliInstallRecord | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	const { version, platform, url, sha512, binaryBytes, binarySha512, payloadDir, installedAt, checkedAt } = record;
	if (!isValidVersion(version)) return undefined;
	if (typeof platform !== "string" || !/^[a-z0-9_]+$/u.test(platform)) return undefined;
	if (typeof url !== "string") return undefined;
	try {
		validateStorageUrl(url, platform);
	} catch {
		return undefined;
	}
	if (!isSha512Hex(sha512) || !isSha512Hex(binarySha512)) return undefined;
	if (typeof binaryBytes !== "number" || !Number.isSafeInteger(binaryBytes) || binaryBytes <= 0) return undefined;
	if (payloadDir !== undefined && !isSafePayloadDir(payloadDir)) return undefined;
	if (typeof installedAt !== "string" || Number.isNaN(Date.parse(installedAt))) return undefined;
	if (typeof checkedAt !== "string" || Number.isNaN(Date.parse(checkedAt))) return undefined;
	return {
		version, platform, url, sha512, binaryBytes, binarySha512,
		...(payloadDir !== undefined ? { payloadDir } : {}),
		installedAt, checkedAt,
	};
}

function readInstallRecord(root: string): ManagedAgyCliInstallRecord | undefined {
	try {
		const file = path.join(root, "install.json");
		if (fs.statSync(file).size > INSTALL_RECORD_MAX_BYTES) return undefined;
		return parseInstallRecord(JSON.parse(fs.readFileSync(file, "utf8")));
	} catch {
		return undefined;
	}
}

function writeInstallRecord(root: string, record: ManagedAgyCliInstallRecord): void {
	writeJsonAtomic(path.join(root, "install.json"), record);
}

function validBinaryFile(file: string, expectedBytes: number): boolean {
	try {
		const stat = fs.statSync(file);
		return (
			stat.isFile() &&
			stat.size === expectedBytes &&
			(process.platform === "win32" || (stat.mode & 0o111) !== 0)
		);
	} catch {
		return false;
	}
}

async function fileSha512(file: string): Promise<string> {
	const hash = createHash("sha512");
	for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
	return hash.digest("hex");
}

let verifiedBinaryCache: { binary: string; stamp: string; binarySha512: string } | undefined;

function binaryIdentity(file: string): string | undefined {
	try {
		const stat = fs.statSync(file);
		if (!stat.isFile()) return undefined;
		return `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
	} catch {
		return undefined;
	}
}

function rememberVerifiedBinary(resolved: ResolvedManagedAgyCli): void {
	const stamp = binaryIdentity(resolved.binary);
	if (stamp) {
		verifiedBinaryCache = { binary: resolved.binary, stamp, binarySha512: resolved.record.binarySha512 };
	}
}

async function verifyInstallIntegrity(resolved: ResolvedManagedAgyCli): Promise<boolean> {
	if (!validBinaryFile(resolved.binary, resolved.record.binaryBytes)) return false;
	if ((await fileSha512(resolved.binary)) !== resolved.record.binarySha512) return false;
	rememberVerifiedBinary(resolved);
	return true;
}

export async function verifyManagedAgyCli(resolved: ResolvedManagedAgyCli): Promise<boolean> {
	return verifyInstallIntegrity(resolved);
}

/** Synchronous check for legacy sync launch resolution. Uses the identity cache
 * populated by async readiness, and hashes once when no cache entry exists. */
export function verifyManagedAgyCliSync(resolved: ResolvedManagedAgyCli): boolean {
	if (!validBinaryFile(resolved.binary, resolved.record.binaryBytes)) return false;
	const stamp = binaryIdentity(resolved.binary);
	if (!stamp) return false;
	if (
		verifiedBinaryCache?.binary === resolved.binary &&
		verifiedBinaryCache.stamp === stamp &&
		verifiedBinaryCache.binarySha512 === resolved.record.binarySha512
	) return true;
	try {
		if (createHash("sha512").update(fs.readFileSync(resolved.binary)).digest("hex") !== resolved.record.binarySha512) {
			return false;
		}
		verifiedBinaryCache = { binary: resolved.binary, stamp, binarySha512: resolved.record.binarySha512 };
		return true;
	} catch {
		return false;
	}
}

export async function resolveVerifiedManagedAgyCli(options: ManagedAgyCliOptions = {}): Promise<ResolvedManagedAgyCli | undefined> {
	const resolved = resolveManagedAgyCli(options);
	return resolved && await verifyInstallIntegrity(resolved) ? resolved : undefined;
}

export function resolveManagedAgyCli(options: ManagedAgyCliOptions = {}): ResolvedManagedAgyCli | undefined {
	const root = managedAgyCliRoot(optionsHome(options));
	const record = readInstallRecord(root);
	if (!record) return undefined;
	const platform = optionsPlatform(options);
	let key: string;
	try {
		key = optionsKey(options);
	} catch {
		return undefined;
	}
	if (record.platform !== key) return undefined;
	const binary = path.join(root, "versions", record.payloadDir ?? record.version, binaryName(platform));
	if (!validBinaryFile(binary, record.binaryBytes)) return undefined;
	return { version: record.version, binary, record };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
	if (!response.body) throw new Error("Antigravity CLI manifest response body is missing");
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
				throw new Error(`Antigravity CLI manifest exceeds ${maxBytes} bytes`);
			}
			text += decoder.decode(value, { stream: true });
		}
		text += decoder.decode();
		return text;
	} finally {
		reader.releaseLock();
	}
}

async function fetchManifest(options: ManagedAgyCliOptions, force: boolean): Promise<ManagedAgyCliManifest> {
	const key = optionsKey(options);
	const now = optionsNow(options);
	const cached = latestManifest.get(key);
	if (!force && cached && now - cached.checkedAt < UPDATE_CHECK_INTERVAL_MS) {
		return cached.manifest;
	}
	const url = `${AGY_CLI_MANIFEST_BASE_URL}/${key}.json`;
	const fetchImpl = options.fetch ?? globalThis.fetch;
	const response = await fetchImpl(url, { signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS) });
	if (!response.ok) throw new Error(`Antigravity CLI manifest for ${key} returned HTTP ${response.status}`);
	const manifest = parseManifest(await readBoundedText(response, MANIFEST_MAX_BYTES), key);
	latestManifest.set(key, { manifest, checkedAt: now });
	return manifest;
}

async function downloadArchive(
	manifest: ManagedAgyCliManifest,
	destination: string,
	options: ManagedAgyCliOptions,
	onProgress?: (message: string) => void,
): Promise<{ sha512: string; bytes: number }> {
	const stallTimeoutMs = options.stallTimeoutMs ?? DOWNLOAD_STALL_TIMEOUT_MS;
	const controller = new AbortController();
	let stalled = false;
	let timer: NodeJS.Timeout | undefined;
	const armStall = () => {
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => {
			stalled = true;
			controller.abort();
		}, stallTimeoutMs);
	};
	armStall();
	try {
		const fetchImpl = options.fetch ?? globalThis.fetch;
		const response = await fetchImpl(manifest.url, { signal: controller.signal });
		if (!response.ok || !response.body) throw new Error(`Antigravity CLI download returned HTTP ${response.status}`);
		armStall();
		const hash = createHash("sha512");
		let received = 0;
		let lastReported = -1;
		const contentLength = Number(response.headers.get("content-length"));
		const total = Number.isSafeInteger(contentLength) && contentLength > 0 ? contentLength : 0;
		const progress = new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, stream) {
				armStall();
				received += chunk.byteLength;
				hash.update(chunk);
				if (total > 0) {
					const percent = Math.min(100, Math.floor((received / total) * 100));
					if (percent >= lastReported + 10) {
						lastReported = percent;
						onProgress?.(`Downloading Antigravity CLI: ${percent}%`);
					}
				}
				stream.enqueue(chunk);
			},
		});
		await pipeline(response.body.pipeThrough(progress), fs.createWriteStream(destination, { mode: 0o600 }));
		if (timer) clearTimeout(timer);
		if (stalled) throw new Error(`Antigravity CLI download stalled for ${stallTimeoutMs} ms`);
		return { sha512: hash.digest("hex"), bytes: received };
	} catch (error) {
		if (stalled) throw new Error(`Antigravity CLI download stalled for ${stallTimeoutMs} ms`);
		throw error;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function padding(length: number): number {
	return (512 - (length % 512)) % 512;
}

function readCString(buffer: Buffer): string {
	const end = buffer.indexOf(0);
	return buffer.subarray(0, end === -1 ? buffer.length : end).toString("utf8");
}

function parseOctal(buffer: Buffer): number {
	const text = readCString(buffer).trim();
	if (!text) return 0;
	if (!/^[0-7]+$/u.test(text)) throw new Error("Antigravity CLI archive has an invalid tar number");
	const value = Number.parseInt(text, 8);
	if (!Number.isSafeInteger(value) || value < 0) throw new Error("Antigravity CLI archive has an invalid tar size");
	return value;
}

function tarHeaderPath(header: Buffer): string {
	const name = readCString(header.subarray(0, 100));
	const magic = header.subarray(257, 263).toString("utf8");
	if (!magic.startsWith("ustar")) return name;
	const prefix = readCString(header.subarray(345, 500));
	return prefix ? `${prefix}/${name}` : name;
}

function parsePaxRecords(data: Buffer): Map<string, string> {
	const records = new Map<string, string>();
	let offset = 0;
	while (offset < data.length) {
		const space = data.indexOf(0x20, offset);
		if (space === -1) break;
		const length = Number.parseInt(data.subarray(offset, space).toString("utf8"), 10);
		if (!Number.isSafeInteger(length) || length <= 0 || offset + length > data.length) break;
		const line = data.subarray(space + 1, offset + length).toString("utf8").replace(/\n$/u, "");
		const equals = line.indexOf("=");
		if (equals > 0) records.set(line.slice(0, equals), line.slice(equals + 1));
		offset += length;
	}
	return records;
}

function safeArchivePath(name: string): string {
	const normalized = name.replace(/^\.\//u, "");
	if (
		!normalized ||
		normalized.startsWith("/") ||
		normalized.includes("\\") ||
		normalized.includes("\0")
	) {
		throw new Error("Antigravity CLI archive contains an unsafe path");
	}
	const segments = normalized.split("/");
	if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
		throw new Error("Antigravity CLI archive contains an unsafe path");
	}
	return normalized;
}

function parsePaxSize(value: string | undefined, fallback: number): number {
	if (value === undefined) return fallback;
	if (!/^\d+$/u.test(value)) throw new Error("Antigravity CLI archive has an invalid file size");
	const parsed = Number.parseInt(value, 10);
	if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("Antigravity CLI archive has an invalid file size");
	return parsed;
}

class TarByteReader {
	private readonly iterator: AsyncIterator<Buffer>;
	private buffer: Buffer = Buffer.alloc(0);

	constructor(stream: Readable) {
		this.iterator = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
	}

	private async fill(): Promise<void> {
		const next = await this.iterator.next();
		if (next.done) throw new Error("Antigravity CLI archive is truncated");
		const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value as Uint8Array);
		this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
	}

	async readExact(length: number): Promise<Buffer> {
		if (length === 0) return Buffer.alloc(0);
		while (this.buffer.length < length) await this.fill();
		const result = this.buffer.subarray(0, length);
		this.buffer = this.buffer.subarray(length);
		return result;
	}

	async *streamExact(length: number): AsyncGenerator<Buffer> {
		let remaining = length;
		while (remaining > 0) {
			if (this.buffer.length === 0) await this.fill();
			const take = Math.min(remaining, this.buffer.length);
			const chunk = this.buffer.subarray(0, take);
			this.buffer = this.buffer.subarray(take);
			remaining -= take;
			yield chunk;
		}
	}

	async skip(length: number): Promise<void> {
		for await (const _chunk of this.streamExact(length)) {
			// Discard bytes that are not the extracted executable.
		}
	}

	async close(): Promise<void> {
		await this.iterator.return?.();
	}
}

async function extractTarGzBinary(
	archivePath: string,
	destination: string,
): Promise<{ bytes: number; sha512: string }> {
	const source = fs.createReadStream(archivePath);
	const gunzip = createGunzip();
	const completed = pipeline(source, gunzip);
	void completed.catch(() => undefined);
	const reader = new TarByteReader(gunzip);
	let found = false;
	let bytes = 0;
	let hash: ReturnType<typeof createHash> | undefined;
	let pendingLongName: string | undefined;
	let pendingPax = new Map<string, string>();
	const globalPax = new Map<string, string>();
	try {
		for (;;) {
			const header = await reader.readExact(512);
			if (header.every((byte) => byte === 0)) break;
			const rawSize = parseOctal(header.subarray(124, 136));
			const typeByte = header[156] ?? 0;
			const type = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
			if (type === "x" || type === "g") {
				const data = await reader.readExact(rawSize);
				await reader.skip(padding(rawSize));
				const records = parsePaxRecords(data);
				if (type === "g") {
					for (const [key, value] of records) globalPax.set(key, value);
				} else {
					for (const [key, value] of records) pendingPax.set(key, value);
				}
				continue;
			}
			if (type === "L" || type === "K") {
				const data = await reader.readExact(rawSize);
				await reader.skip(padding(rawSize));
				if (type === "L") pendingLongName = data.toString("utf8").replace(/\0+$/u, "");
				continue;
			}
			const name = pendingLongName ?? pendingPax.get("path") ?? globalPax.get("path") ?? tarHeaderPath(header);
			const entrySize = parsePaxSize(pendingPax.get("size") ?? globalPax.get("size"), rawSize);
			pendingLongName = undefined;
			pendingPax = new Map();
			const regular = type === "0" || type === "7";
			if (!regular) {
				await reader.skip(entrySize + padding(entrySize));
				continue;
			}
			const normalized = safeArchivePath(name);
			const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
			if (!found && basename === ARCHIVE_EXECUTABLE_NAME) {
				const fileHash = createHash("sha512");
				let fileBytes = 0;
				const chunks = (async function* () {
					for await (const chunk of reader.streamExact(entrySize)) {
						fileBytes += chunk.byteLength;
						fileHash.update(chunk);
						yield chunk;
					}
				})();
				await pipeline(Readable.from(chunks), fs.createWriteStream(destination, { flags: "wx", mode: 0o600 }));
				if (fileBytes !== entrySize) throw new Error("Antigravity CLI archive entry was truncated");
				found = true;
				bytes = fileBytes;
				hash = fileHash;
				await reader.skip(padding(entrySize));
				continue;
			}
			await reader.skip(entrySize + padding(entrySize));
		}
		if (!found || !hash) throw new Error("Antigravity CLI archive does not contain an antigravity executable");
		return { bytes, sha512: hash.digest("hex") };
	} finally {
		try {
			await reader.close();
		} catch {
			// The stream may already be closed or errored.
		}
		source.destroy();
		gunzip.destroy();
	}
}

async function removeQuarantine(file: string): Promise<void> {
	if (process.platform !== "darwin") return;
	await execFileAsync("xattr", ["-d", "com.apple.quarantine", file]).catch(() => undefined);
}

function pruneVersions(root: string, current: ManagedAgyCliInstallRecord, previous: ManagedAgyCliInstallRecord | undefined): void {
	const versionsDir = path.join(root, "versions");
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(versionsDir, { withFileTypes: true });
	} catch {
		return;
	}
	const directories = entries
		.filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
		.map((entry) => entry.name);
	const currentDir = current.payloadDir ?? current.version;
	const keep = new Set<string>([currentDir]);
	if (previous) {
		const previousDir = previous.payloadDir ?? previous.version;
		if (previousDir !== currentDir && previous.version !== current.version) keep.add(previousDir);
	}
	const versionOf = (name: string): string | undefined => /^(\d+\.\d+\.\d+)(?:-|$)/u.exec(name)?.[1];
	if (keep.size < 2) {
		const previousDir = directories
			.filter((name) => {
				const version = versionOf(name);
				return !keep.has(name) && version !== undefined && version !== current.version;
			})
			.sort((left, right) => compareRuntimeVersions(versionOf(right)!, versionOf(left)!))[0];
		if (previousDir) keep.add(previousDir);
	}
	for (const name of directories) {
		if (keep.has(name)) continue;
		try {
			fs.rmSync(path.join(versionsDir, name), { recursive: true, force: true });
		} catch {
			// Old versions are best-effort cleanup.
		}
	}
}

async function updateCheckedAt(root: string, record: ManagedAgyCliInstallRecord, options: ManagedAgyCliOptions): Promise<void> {
	const checkedAt = new Date(optionsNow(options)).toISOString();
	if (record.checkedAt === checkedAt) return;
	await withInstallLock(root, async () => {
		const fresh = readInstallRecord(root);
		if (
			!fresh ||
			fresh.version !== record.version ||
			fresh.url !== record.url ||
			fresh.sha512 !== record.sha512 ||
			fresh.payloadDir !== record.payloadDir
		) {
			return;
		}
		writeInstallRecord(root, { ...fresh, checkedAt });
	});
}

async function installManifestVersion(
	manifest: ManagedAgyCliManifest,
	options: ManagedAgyCliOptions,
	onProgress?: (message: string) => void,
): Promise<{ version: string; changed: boolean; binary: string; record: ManagedAgyCliInstallRecord }> {
	const root = managedAgyCliRoot(optionsHome(options));
	const platform = optionsPlatform(options);
	const key = optionsKey(options);
	return withInstallLock(root, async () => {
		const nowIso = new Date(optionsNow(options)).toISOString();
		const previousRecord = readInstallRecord(root);
		const current = resolveManagedAgyCli(options);
		if (current) {
			const comparison = compareRuntimeVersions(current.record.version, manifest.version);
			const sameArtifact =
				current.record.version === manifest.version &&
				current.record.url === manifest.url &&
				current.record.sha512 === manifest.sha512 &&
				current.record.platform === key;
			if (sameArtifact && await verifyInstallIntegrity(current)) {
				const updatedRecord = { ...current.record, checkedAt: nowIso };
				writeInstallRecord(root, updatedRecord);
				pruneVersions(root, updatedRecord, previousRecord);
				return { version: manifest.version, changed: false, binary: current.binary, record: updatedRecord };
			}
			if (comparison > 0) {
				if (await verifyInstallIntegrity(current)) {
					const updatedRecord = { ...current.record, checkedAt: nowIso };
					writeInstallRecord(root, updatedRecord);
					pruneVersions(root, updatedRecord, previousRecord);
					return { version: current.record.version, changed: false, binary: current.binary, record: updatedRecord };
				}
				throw new Error(
					`Managed agy CLI ${current.record.version} is damaged and newer than the manifest version ${manifest.version}. ` +
					"Run /antigravity-acp update to repair it.",
				);
			}
		}
		if (previousRecord && compareRuntimeVersions(previousRecord.version, manifest.version) > 0) {
			throw new Error(
				`Managed agy CLI ${previousRecord.version} is damaged and newer than the manifest version ${manifest.version}. ` +
				"Run /antigravity-acp update to repair it.",
			);
		}

		onProgress?.(`Installing Antigravity CLI ${manifest.version}…`);
		const versionsDir = path.join(root, "versions");
		fs.mkdirSync(versionsDir, { recursive: true, mode: 0o700 });
		const staging = fs.mkdtempSync(path.join(versionsDir, ".install-"));
		const archive = path.join(staging, "download");
		const executableName = binaryName(platform);
		const stagedBinary = path.join(staging, executableName);
		try {
			onProgress?.("Downloading the Antigravity CLI (this is a large download)…");
			const archiveInfo = await downloadArchive(manifest, archive, options, onProgress);
			if (archiveInfo.sha512 !== manifest.sha512) {
				throw new Error("Antigravity CLI archive SHA-512 mismatch");
			}
			let binaryBytes: number;
			let binarySha512: string;
			if (platform === "win32") {
				fs.renameSync(archive, stagedBinary);
				if (process.platform !== "win32") fs.chmodSync(stagedBinary, 0o755);
				binaryBytes = archiveInfo.bytes;
				binarySha512 = archiveInfo.sha512;
			} else {
				onProgress?.("Extracting the verified Antigravity CLI…");
				const extracted = await extractTarGzBinary(archive, stagedBinary);
				fs.rmSync(archive, { force: true });
				if (extracted.bytes <= 0) throw new Error("Antigravity CLI archive extracted an empty executable");
				binaryBytes = extracted.bytes;
				binarySha512 = extracted.sha512;
				if (process.platform !== "win32") fs.chmodSync(stagedBinary, 0o755);
				if (platform === "darwin") await removeQuarantine(stagedBinary);
			}
			// A unique payload directory keeps the previous install intact until
			// the new install record is committed atomically. A crash or record
			// write failure cannot point the old record at the new payload.
			const payloadDir = `${manifest.version}-${binarySha512.slice(0, 16)}-${randomUUID().slice(0, 8)}`;
			const destination = path.join(versionsDir, payloadDir);
			fs.renameSync(staging, destination);
			const binary = path.join(destination, executableName);
			const record: ManagedAgyCliInstallRecord = {
				version: manifest.version,
				platform: key,
				url: manifest.url,
				sha512: manifest.sha512,
				binaryBytes,
				binarySha512,
				payloadDir,
				installedAt: nowIso,
				checkedAt: nowIso,
			};
			try {
				writeInstallRecord(root, record);
			} catch (error) {
				try { fs.rmSync(destination, { recursive: true, force: true }); } catch { /* Best effort. */ }
				throw error;
			}
			pruneVersions(root, record, previousRecord);
			return { version: manifest.version, changed: true, binary, record };
		} finally {
			fs.rmSync(staging, { recursive: true, force: true });
		}
	});
}

function scheduleBackgroundUpdate(root: string, options: ManagedAgyCliOptions): void {
	const now = optionsNow(options);
	if (backgroundUpdate || now < nextUpdateCheckAt) return;
	const update = (async () => {
		backgroundUpdateError = undefined;
		const manifest = await fetchManifest(options, true);
		const current = resolveManagedAgyCli(options);
		if (current) {
			const comparison = compareRuntimeVersions(current.record.version, manifest.version);
			if (comparison > 0) {
				if (await verifyInstallIntegrity(current)) {
					await updateCheckedAt(root, current.record, options);
					nextUpdateCheckAt = optionsNow(options) + UPDATE_CHECK_INTERVAL_MS;
					return;
				}
				throw new Error(
					`Managed agy CLI ${current.record.version} is damaged and newer than the manifest version ${manifest.version}. ` +
					"Run /antigravity-acp update to repair it.",
				);
			}
			if (
				comparison === 0 &&
				current.record.url === manifest.url &&
				current.record.sha512 === manifest.sha512 &&
				await verifyInstallIntegrity(current)
			) {
				await updateCheckedAt(root, current.record, options);
				nextUpdateCheckAt = optionsNow(options) + UPDATE_CHECK_INTERVAL_MS;
				return;
			}
		}
		await installManifestVersion(manifest, options);
		nextUpdateCheckAt = optionsNow(options) + UPDATE_CHECK_INTERVAL_MS;
	})().catch((error: unknown) => {
		backgroundUpdateError = error instanceof Error ? error.message : String(error);
	}).finally(() => {
		backgroundUpdate = undefined;
	});
	backgroundUpdate = update;
	options.onBackgroundUpdate?.(update);
}

export async function ensureManagedAgyCli(
	onProgress?: (message: string) => void,
	options: ManagedAgyCliOptions = {},
): Promise<ResolvedManagedAgyCli> {
	const root = managedAgyCliRoot(optionsHome(options));
	const updateMode = loadConfig(options.configPath).runtimeUpdates;
	const resolved = resolveManagedAgyCli(options);
	if (resolved && await verifyInstallIntegrity(resolved)) {
		if (updateMode === "automatic") scheduleBackgroundUpdate(root, options);
		return resolved;
	}
	const manifest = await fetchManifest(options, true);
	const installed = await installManifestVersion(manifest, options, onProgress);
	const verified: ResolvedManagedAgyCli = {
		version: installed.version,
		binary: installed.binary,
		record: installed.record,
	};
	onProgress?.(`Antigravity CLI ${verified.version} is ready.`);
	return verified;
}

export async function checkManagedAgyCliUpdate(
	force = false,
	options: ManagedAgyCliOptions = {},
): Promise<ManagedAgyCliUpdateStatus> {
	const manifest = await fetchManifest(options, force);
	const resolved = resolveManagedAgyCli(options);
	const intact = resolved !== undefined && await verifyInstallIntegrity(resolved);
	const installedVersion = intact ? resolved.version : undefined;
	return {
		channel: "managed",
		...(installedVersion ? { installedVersion } : {}),
		latestVersion: manifest.version,
		approvedVersion: manifest.version,
		updateAvailable: installedVersion === undefined || compareRuntimeVersions(installedVersion, manifest.version) < 0,
		approvalPending: false,
		managed: true,
	};
}

export async function updateManagedAgyCli(
	onProgress?: (message: string) => void,
	options: ManagedAgyCliOptions = {},
): Promise<{ version: string; changed: boolean; binary: string }> {
	const manifest = await fetchManifest(options, true);
	onProgress?.(`Verified Antigravity CLI manifest for ${manifest.version}.`);
	const { version, changed, binary } = await installManifestVersion(manifest, options, onProgress);
	return { version, changed, binary };
}

export function inspectManagedAgyCli(options: ManagedAgyCliOptions = {}): ManagedAgyCliSetupStatus {
	const resolved = resolveManagedAgyCli(options);
	let key: string | undefined;
	try {
		key = optionsKey(options);
	} catch {
		key = undefined;
	}
	const cached = key !== undefined ? latestManifest.get(key)?.manifest : undefined;
	const installedVersion = resolved?.version;
	const approvedVersion = cached?.version;
	return {
		installed: resolved !== undefined,
		...(installedVersion ? { installedVersion } : {}),
		...(approvedVersion ? { approvedVersion } : {}),
		updateAvailable: installedVersion !== undefined && approvedVersion !== undefined &&
			compareRuntimeVersions(installedVersion, approvedVersion) < 0,
		...(backgroundUpdateError ? { backgroundError: backgroundUpdateError } : {}),
		...(resolved ? { binary: resolved.binary } : {}),
	};
}
