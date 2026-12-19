import fs from "node:fs";
import { writeJsonAtomic, isMissingFileError } from "./fs-atomic.ts";
import { projectRebuildDiagnosticEvent, type RebuildDiagnosticEvent } from "./runtime/rebuild-diagnostic.ts";

export const MAX_REBUILD_DIAGNOSTICS = 32;

export interface RebuildDiagnosticsStatus {
  readonly count: number;
  readonly capacity: number;
  readonly byReason: Readonly<Record<string, number>>;
  readonly recent: readonly RebuildDiagnosticEvent[];
}

export interface DiagnosticsStatus {
  readonly enabled: boolean;
  readonly samples: number;
  readonly capacity: number;
  readonly stages: Record<string, { count: number; medianMs: number; maxMs: number }>;
  readonly rebuilds: RebuildDiagnosticsStatus;
}

export class Diagnostics {
  private enabled = false;
  private readonly samples: Array<{ stage: string; ms: number }> = [];
  private readonly rebuilds: RebuildDiagnosticEvent[] = [];
  private nextRebuild = 0;
  constructor(private readonly file: string, enabled?: boolean) {
    if (enabled !== undefined) {
      this.enabled = enabled;
      return;
    }
    try { this.enabled = JSON.parse(fs.readFileSync(file, "utf8")).enabled === true; } catch (e) { if (!isMissingFileError(e)) this.enabled = false; }
  }
  configure(enabled: boolean) {
    writeJsonAtomic(this.file, { enabled }, false);
    this.enabled = enabled;
    if (!enabled) this.reset();
  }
  reset() {
    this.samples.length = 0;
    this.rebuilds.length = 0;
    this.nextRebuild = 0;
  }
  record(stage: string, ms: number) {
    if (!this.enabled || !Number.isFinite(ms) || ms < 0) return;
    this.samples.push({ stage, ms }); if (this.samples.length > 128) this.samples.shift();
  }
  recordRebuild(event: RebuildDiagnosticEvent) {
    if (!this.enabled) return;
    const rebuild = projectRebuildDiagnosticEvent(event);
    if (!rebuild) return;
    this.rebuilds[this.nextRebuild] = rebuild;
    this.nextRebuild = (this.nextRebuild + 1) % MAX_REBUILD_DIAGNOSTICS;
  }
  sync<T>(stage: string, work: () => T): T { if (!this.enabled) return work(); const t = performance.now(); try { return work(); } finally { this.record(stage, performance.now() - t); } }
  async measure<T>(stage: string, work: () => Promise<T>): Promise<T> { if (!this.enabled) return work(); const t = performance.now(); try { return await work(); } finally { this.record(stage, performance.now() - t); } }
  status(): DiagnosticsStatus {
    const groups = new Map<string, number[]>();
    for (const sample of this.samples) {
      let values = groups.get(sample.stage);
      if (!values) {
        values = [];
        groups.set(sample.stage, values);
      }
      values.push(sample.ms);
    }
    const stages: DiagnosticsStatus["stages"] = {};
    for (const [name, values] of groups) {
      values.sort((a, b) => a - b);
      stages[name] = { count: values.length, medianMs: +values[Math.floor(values.length / 2)].toFixed(3), maxMs: +values.at(-1)!.toFixed(3) };
    }
    const count = this.rebuilds.length;
    const start = count === MAX_REBUILD_DIAGNOSTICS ? this.nextRebuild : 0;
    const byReason: Record<string, number> = {};
    const recent: RebuildDiagnosticEvent[] = [];
    for (let i = 0; i < count; i++) {
      const event = this.rebuilds[(start + i) % MAX_REBUILD_DIAGNOSTICS];
      const key = `${event.routeKind}:${event.reason}`;
      byReason[key] = (byReason[key] ?? 0) + 1;
      recent.push(event.firstMismatch ? { ...event, firstMismatch: { ...event.firstMismatch } } : { ...event });
    }
    return {
      enabled: this.enabled, samples: this.samples.length, capacity: 128, stages,
      rebuilds: { count, capacity: MAX_REBUILD_DIAGNOSTICS, byReason, recent },
    };
  }
}

// Instrument only adapter-controlled methods. No request content, model output,
// account identifiers or session IDs are collected or persisted.
export function instrumentRuntime(runtime: object, diagnostics: Diagnostics) {
  for (const [method, stage] of [["ompMessagesFingerprint", "history.compare"], ["ompToolsFingerprint", "tools.compare"]]) {
    const original = Reflect.get(runtime, method) as (...args: unknown[]) => unknown;
    Reflect.set(runtime, method, (...args: unknown[]) => diagnostics.sync(stage, () => original.apply(runtime, args)));
  }
  for (const [method, stage] of [
    ["getBinding", "session.binding"],
    ["createBinding", "session.initialize-or-restore"],
    ["persistBinding", "checkpoint.write"],
    ["ompTryAdoptFork", "session.fork"],
    ["promptSeedStep", "history.seed.step"],
  ]) {
    const original = Reflect.get(runtime, method) as (...args: unknown[]) => Promise<unknown>;
    Reflect.set(runtime, method, (...args: unknown[]) => diagnostics.measure(stage, () => original.apply(runtime, args)));
  }
  const drop = Reflect.get(runtime, "dropBinding") as (...args: unknown[]) => Promise<unknown>;
  Reflect.set(runtime, "dropBinding", (...args: unknown[]) => diagnostics.measure(args[2] ? "session.rebuild" : "session.close", () => drop.apply(runtime, args)));
  const rebuild = Reflect.get(runtime, "recordRebuild") as ((event: RebuildDiagnosticEvent) => void) | undefined;
  if (typeof rebuild === "function") {
    Reflect.set(runtime, "recordRebuild", (event: RebuildDiagnosticEvent) => {
      diagnostics.recordRebuild(event);
      rebuild.call(runtime, event);
    });
  }
}
