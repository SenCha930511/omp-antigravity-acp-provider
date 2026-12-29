import fs from "node:fs";
import { writeJsonAtomic } from "./fs-atomic.ts";
import { resolveContextOptions, type ContextSettings, type ResolvedContextOptions } from "./context-settings.ts";
import { EFFORTS, projectCatalog, readModels, readPromptCapabilities, type AdvertisedModel, type AdvertisedPromptCapabilities, type PublicCatalogModel } from "./model-catalog.ts";
import { officialApiCost } from "./pricing.ts";
import { advertisedRecord, choices, selector } from "./selectors.ts";
import { TierConnection, authenticateForCredential, sharedDaemonCredentialFingerprint } from "./runtime.mjs";
import type { SessionCleanup } from "./session-cleanup.ts";

export interface ConfiguredCatalogModel extends PublicCatalogModel {
  ompContextPolicy: ResolvedContextOptions;
}

export interface DiscoveredCatalog {
  models: AdvertisedModel[];
  promptCapabilities?: AdvertisedPromptCapabilities;
}

export interface CatalogCredentialRouting {
  /** Stable identity for the account or API key a request uses. */
  scope(apiKey?: string): string;
  /** Isolated GEMINI_HOME for the account a request uses, if any. */
  accountHome(apiKey?: string): string | undefined;
}

export class CatalogStore {
  readonly upstreamModels = new Map<string, ConfiguredCatalogModel>();
  currentModels: ConfiguredCatalogModel[] = [];
  private sourceModels: PublicCatalogModel[] = [];
  // False while only the adapter's offline fallback is loaded. A real cache or
  // successful discovery flips this so inference does not keep re-discovering.
  private upstreamKnown = false;
  private dynamicCache?: { stamp?: string; settings: string; models: ConfiguredCatalogModel[] };
  private readonly discoveries = new Map<string, Promise<AdvertisedModel[]>>();
  private readonly capabilitiesByScope = new Map<string, AdvertisedPromptCapabilities>();
  private readonly refreshes = new Map<string, Promise<ConfiguredCatalogModel[]>>();
  private latestSettings?: ContextSettings;
  // Bumped on account changes so an in-flight discovery from the previous
  // account cannot repopulate the catalog or overwrite the fresh cache.
  private generation = 0;
  // Set when account invalidation could not remove the cache file. A readable
  // stale cache must not resurrect the previous account's models; only a
  // successful discovery write proves the file belongs to the new account.
  private cacheQuarantined = false;
  private activeScope: string | undefined;
  private legacyCacheScope: string | undefined;

  constructor(
    private readonly cachePath: string,
    private readonly cleanup: SessionCleanup,
    private readonly prepareRuntime: () => Promise<void>,
    private readonly fallbackModels: () => PublicCatalogModel[],
    private readonly requireAuth: (apiKey?: string) => Promise<void> = async () => {},
    private readonly createConnection: (options: ConstructorParameters<typeof TierConnection>[0]) => TierConnection =
      options => new TierConnection(options),
    private readonly credentialRouting?: CatalogCredentialRouting,
  ) {}

  get hasUpstreamCatalog(): boolean {
    return this.upstreamKnown;
  }

  private scopeFor(apiKey?: string): string {
    return this.credentialRouting?.scope(apiKey) ?? sharedDaemonCredentialFingerprint(apiKey);
  }

  private activateScope(apiKey?: string): string {
    const scope = this.scopeFor(apiKey);
    if (this.activeScope === scope) return scope;
    const hadScope = this.activeScope !== undefined;
    this.activeScope = scope;
    if (hadScope && this.credentialRouting) {
      this.generation++;
      this.upstreamKnown = false;
      this.upstreamModels.clear();
      this.currentModels = [];
      this.sourceModels = [];
      this.dynamicCache = undefined;
      this.discoveries.clear();
      this.refreshes.clear();
    }
    return scope;
  }

  /** Switch the in-memory catalog to the credential the request selected. */
  useCredential(apiKey?: string): boolean {
    const previous = this.activeScope;
    this.activateScope(apiKey);
    return this.activeScope !== previous;
  }

  /** Drop every account-scoped catalog artifact. Credentials may have changed
   * even when the new login is cancelled, so the old account's models must not
   * remain selectable or suppress first-use discovery. */
  invalidate(): void {
    this.generation++;
    this.cacheQuarantined = true;
    this.legacyCacheScope = undefined;
    this.upstreamKnown = false;
    this.upstreamModels.clear();
    this.currentModels = [];
    this.sourceModels = [];
    this.dynamicCache = undefined;
    this.discoveries.clear();
    this.refreshes.clear();
    try {
      fs.rmSync(this.cachePath, { force: true });
    } catch {
      // The stale file may remain readable, so also try to replace it with an
      // empty catalog for the next process. This instance stays quarantined
      // until a successful discovery write regardless of which step worked.
      try { writeJsonAtomic(this.cachePath, { schemaVersion: 2, models: [] }); } catch { /* cache cleanup is best effort */ }
    }
  }

  projectWithSettings(models: PublicCatalogModel[], settings: ContextSettings, upstreamKnown = true): ConfiguredCatalogModel[] {
    const projected = this.project(models, settings);
    this.install(projected, models, settings, upstreamKnown);
    return projected;
  }

  private project(models: PublicCatalogModel[], settings: ContextSettings): ConfiguredCatalogModel[] {
    return models.map(source => {
      const limits = resolveContextOptions(source, settings);
      const model: ConfiguredCatalogModel = {
        ...source,
        contextWindow: limits.contextWindow,
        maxTokens: limits.maxTokens,
        ompContextPolicy: limits,
        cost: officialApiCost(source.id) ?? source.cost,
      };
      const efforts = EFFORTS.filter(effort => model.thinkingLevelMap?.[effort]);
      if (efforts.length && !model.thinking) {
        model.thinking = { mode: "effort", efforts, defaultLevel: efforts.includes("high") ? "high" : efforts[0]! };
      }
      return model;
    });
  }

  private install(
    models: ConfiguredCatalogModel[],
    sources: PublicCatalogModel[],
    settings: ContextSettings,
    upstreamKnown = true,
  ) {
    // Publish only after every model validates. Preserve source limits so a
    // removed override does not inherit the previous projected values.
    this.sourceModels = sources;
    this.latestSettings = settings;
    this.currentModels = models;
    this.dynamicCache = undefined;
    this.upstreamKnown = upstreamKnown;
    this.upstreamModels.clear();
    // Offline fallbacks stay selectable but are not proof that the server
    // advertises them; the first inference must still discover the real catalog.
    if (upstreamKnown) for (const model of models) this.upstreamModels.set(model.id, model);
  }

  readCachedCatalog(): AdvertisedModel[] {
    return readModels(this.readCacheFile()?.models);
  }

  private readCachedCatalogEntry(): DiscoveredCatalog {
    const cache = this.readCacheFile();
    return { models: readModels(cache?.models), promptCapabilities: readPromptCapabilities(cache?.promptCapabilities) };
  }

  /** True when a successful discovery wrote the cache within maxAgeMs. */
  cachedCatalogIsFresh(maxAgeMs: number): boolean {
    const cache = this.readCacheFile();
    return cache !== undefined && Array.isArray(cache.models) && cache.models.length > 0
      && readPromptCapabilities(cache.promptCapabilities) !== undefined
      && cache.discoveredAt !== undefined && Date.now() - cache.discoveredAt < maxAgeMs;
  }

  private readCacheFile(): { models: unknown; promptCapabilities?: unknown; discoveredAt?: number; account?: string } | undefined {
    if (this.credentialRouting && this.activeScope === undefined) this.activateScope();
    if (this.cacheQuarantined) return undefined;
    try {
      const cache = JSON.parse(fs.readFileSync(this.cachePath, "utf8")) as {
        schemaVersion?: unknown;
        models?: unknown;
        promptCapabilities?: unknown;
        discoveredAt?: unknown;
        account?: unknown;
      };
      if (cache.schemaVersion !== 1 && cache.schemaVersion !== 2) return undefined;
      if (this.credentialRouting) {
        if (cache.account === undefined) {
          this.legacyCacheScope ??= this.activeScope;
          if (this.legacyCacheScope !== this.activeScope) return undefined;
        } else if (cache.account !== this.activeScope) {
          return undefined;
        }
      }
      const discoveredAt = typeof cache.discoveredAt === "string" ? Date.parse(cache.discoveredAt) : Number.NaN;
      return {
        models: cache.models,
        promptCapabilities: cache.promptCapabilities,
        ...(Number.isFinite(discoveredAt) ? { discoveredAt } : {}),
        ...(typeof cache.account === "string" ? { account: cache.account } : {}),
      };
    } catch { return undefined; }
  }

  loadInitialOrCached(settings: ContextSettings): ConfiguredCatalogModel[] {
    this.activateScope();
    const cached = this.readCachedCatalogEntry();
    const base = cached.models.length ? projectCatalog(cached.models, cached.promptCapabilities) : this.fallbackModels();
    this.currentModels = this.projectWithSettings(base, settings, cached.models.length > 0);
    return this.currentModels;
  }

  // OMP's host may call fetchDynamicModels on every startup pass; stat-based
  // reuse avoids re-reading and re-projecting an unchanged cache file.
  getDynamicModels(settings: ContextSettings): ConfiguredCatalogModel[] {
    let stamp: string | undefined;
    try {
      const stat = fs.statSync(this.cachePath);
      stamp = `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
    } catch { /* Missing or unreadable cache: fall through to a fresh read. */ }
    const settingsKey = JSON.stringify(settings);
    if (this.dynamicCache && this.dynamicCache.stamp === stamp && this.dynamicCache.settings === settingsKey) {
      return this.dynamicCache.models;
    }
    const cached = this.readCachedCatalogEntry();
    const base = cached.models.length ? projectCatalog(cached.models, cached.promptCapabilities) : this.fallbackModels();
    const models = this.projectWithSettings(base, settings, cached.models.length > 0);
    this.dynamicCache = { stamp, settings: settingsKey, models };
    return models;
  }

  reconfigure(settings: ContextSettings): ConfiguredCatalogModel[] {
    return this.projectWithSettings(this.sourceModels, settings, this.upstreamKnown);
  }

  async discoverModels(apiKey?: string): Promise<AdvertisedModel[]> {
    const scope = this.activateScope(apiKey);
    const existing = this.discoveries.get(scope);
    if (existing) return existing;
    const pending = this.discoverOnce(scope, apiKey);
    this.discoveries.set(scope, pending);
    try { return await pending; }
    finally { if (this.discoveries.get(scope) === pending) this.discoveries.delete(scope); }
  }
  private async discoverOnce(scope: string, apiKey?: string): Promise<AdvertisedModel[]> {
    await this.requireAuth(apiKey);
    await this.prepareRuntime();
    const accountGeminiHome = this.credentialRouting?.accountHome(apiKey);
    const connection = this.createConnection({
      cwd: process.cwd(),
      ompCleanup: this.cleanup,
      sharedDaemonCredential: sharedDaemonCredentialFingerprint(apiKey),
      ...(accountGeminiHome ? { accountGeminiHome } : {}),
    });
    let discoveredSession: string | undefined;
    try {
      const initialize = await connection.initialize();
      // Key by scope so concurrent account refreshes never overwrite each other;
      // persist an explicit negative set when initialize omits capabilities.
      const promptCapabilities = readPromptCapabilities(initialize?.agentCapabilities?.promptCapabilities)
        ?? { audio: false, embeddedContext: false };
      this.capabilitiesByScope.set(scope, promptCapabilities);
      // An OMP-stored key is validated by the server's own API-key method; the
      // managed marker and absent keys keep the local-login fallback.
      await authenticateForCredential(connection, initialize, apiKey);
      const session = await connection.newSession(process.cwd());
      discoveredSession = session.sessionId;
      const modern = choices(selector(session, "model"));
      if (modern.length) {
        const usageMap = connection.contextUsage instanceof Map ? connection.contextUsage : undefined;
        const sessionId = session.sessionId;
        const waitForUsageSize = async (timeoutMs: number): Promise<void> => {
          if (!usageMap || usageMap.get(sessionId)?.size) return;
          const deadline = Date.now() + timeoutMs;
          while (!usageMap.get(sessionId)?.size && Date.now() < deadline) {
            await new Promise<void>(resolve => setTimeout(resolve, 25));
          }
        };
        // agy acp emits usage_update.size asynchronously after session/new and
        // whenever switching to a model with a different context window.
        await waitForUsageSize(500);
        const currentModel = selector(session, "model")?.currentValue;
        const models: AdvertisedModel[] = [];
        for (const option of modern) {
          // Model changes can alter reasoning choices; inspect each model's
          // confirmed configuration rather than sharing one global tier list.
          try {
            // A stale size from the previous model must not be attributed to
            // the next model when the server emits no new usage_update. Keep
            // the initial size only for the first option when it is current.
            const keepInitialUsage = option.value === currentModel && models.length === 0;
            if (usageMap && !keepInitialUsage) usageMap.delete(sessionId);
            await connection.setModel(sessionId, option.value);
            await waitForUsageSize(500);
            const contextWindow = usageMap?.get(sessionId)?.size;
            models.push(advertisedRecord(
              connection.getSessionState(sessionId),
              option.value,
              option.name,
              contextWindow !== undefined ? { contextWindow } : undefined,
            ));
          } catch {
            // An advertised preview/retired model can reject selection without
            // making the remaining models unusable.
          }
        }
        if (!models.length) throw new Error("Antigravity advertised models but none could be selected");
        return models;
      }
      const models = readModels(session.models?.availableModels);
      if (!models.length) throw new Error("Antigravity did not advertise any models");
      return models;
    } finally {
      try {
        if (discoveredSession) {
          if (typeof connection.closeSession === "function") {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                Promise.resolve(connection.closeSession(discoveredSession)).catch(() => false),
                new Promise<void>((resolve) => {
                  timer = setTimeout(resolve, 500);
                  timer.unref?.();
                }),
              ]);
            } finally {
              if (timer) clearTimeout(timer);
            }
          }
          await connection.discardSession(discoveredSession);
        }
      } finally { await connection.close(); }
    }
  }

  async refresh(settings: ContextSettings, apiKey?: string): Promise<ConfiguredCatalogModel[]> {
    this.latestSettings = settings;
    const scope = this.activateScope(apiKey);
    const existing = this.refreshes.get(scope);
    if (existing) return existing;
    const pending = this.refreshOnce(apiKey);
    this.refreshes.set(scope, pending);
    try { return await pending; }
    finally { if (this.refreshes.get(scope) === pending) this.refreshes.delete(scope); }
  }
  private async refreshOnce(apiKey?: string): Promise<ConfiguredCatalogModel[]> {
    const generation = this.generation;
    const scope = this.activateScope(apiKey);
    const models = await this.discoverModels(apiKey);
    if (generation !== this.generation) return this.currentModels;
    const effectiveCapabilities = this.capabilitiesByScope.get(scope) ?? { audio: false, embeddedContext: false };
    this.capabilitiesByScope.delete(scope);
    const sources = projectCatalog(models, effectiveCapabilities);
    const settings = this.latestSettings ?? { defaults: {}, models: {} };
    const registered = this.project(sources, settings);
    writeJsonAtomic(this.cachePath, {
      schemaVersion: 2,
      discoveredAt: new Date().toISOString(),
      ...(this.credentialRouting && this.activeScope ? { account: this.activeScope } : {}),
      models,
      promptCapabilities: effectiveCapabilities,
    });
    // The cache now belongs to the current account, so a later read may use it.
    this.cacheQuarantined = false;
    this.legacyCacheScope = undefined;
    // Discovery succeeded, so this catalog is now upstream-verified even when
    // the cache write above is the only persistence step.
    this.install(registered, sources, settings, true);
    return registered;
  }
}
