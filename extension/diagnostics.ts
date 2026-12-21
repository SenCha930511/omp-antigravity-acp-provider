import fs from "node:fs";
import { writeJsonAtomic, isMissingFileError } from "./fs-atomic.ts";
import {
  projectRebuildDiagnosticEvent, projectRecoveryObservation,
  type RebuildDiagnosticEvent, type RecoveryObservation,
} from "./runtime/rebuild-diagnostic.ts";

export const MAX_REBUILD_DIAGNOSTICS = 32;

export interface RebuildDiagnosticsStatus {
  readonly count: number;
  readonly capacity: number;
  readonly byReason: Readonly<Record<string, number>>;
  readonly recent: readonly RebuildDiagnosticEvent[];
}

export interface RecoveryDiagnosticsStatus {
  readonly count: number;
  readonly capacity: number;
  readonly byRoute: Readonly<Record<string, number>>;
  readonly byFallback: Readonly<Record<string, number>>;
  readonly recent: readonly RecoveryObservation[];
}

export interface DiagnosticsStatus {
  readonly enabled: boolean;
  readonly samples: number;
  readonly capacity: number;
  readonly stages: Record<string, { count: number; medianMs: number; maxMs: number }>;
  readonly rebuilds: RebuildDiagnosticsStatus;
  readonly recoveries: RecoveryDiagnosticsStatus;
}

// Keep ordinary appends from evicting the much rarer rebuild explanations.
class EventWindow<T> {
  private readonly events: T[] = [];
  private next = 0;

  reset() {
    this.events.length = 0;
    this.next = 0;
  }

  push(event: T) {
    this.events[this.next] = event;
    this.next = (this.next + 1) % MAX_REBUILD_DIAGNOSTICS;
  }

  snapshot(copy: (event: T) => T): T[] {
    const recent: T[] = [];
    const start = this.events.length === MAX_REBUILD_DIAGNOSTICS ? this.next : 0;
    for (let i = 0; i < this.events.length; i++) {
      recent.push(copy(this.events[(start + i) % MAX_REBUILD_DIAGNOSTICS]));
    }
    return recent;
  }
}

export class Diagnostics {
  private enabled = false;
  private readonly samples: Array<{ stage: string; ms: number }> = [];
  private readonly rebuilds = new EventWindow<RebuildDiagnosticEvent>();
  private readonly recoveries = new EventWindow<RecoveryObservation>();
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
    this.rebuilds.reset();
    this.recoveries.reset();
  }
  record(stage: string, ms: number) {
    if (!this.enabled || !Number.isFinite(ms) || ms < 0) return;
    this.samples.push({ stage, ms }); if (this.samples.length > 128) this.samples.shift();
  }
  recordRebuild(event: RebuildDiagnosticEvent) {
    if (!this.enabled) return;
    const rebuild = projectRebuildDiagnosticEvent(event);
    if (rebuild) this.rebuilds.push(rebuild);
  }
  recordRecovery(value: RecoveryObservation) {
    if (!this.enabled) return;
    const observation = projectRecoveryObservation(value);
    if (observation) this.recoveries.push(observation);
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
    const byReason: Record<string, number> = {};
    const rebuilds = this.rebuilds.snapshot(event => {
      const key = `${event.routeKind}:${event.reason}`;
      byReason[key] = (byReason[key] ?? 0) + 1;
      return event.firstMismatch ? { ...event, firstMismatch: { ...event.firstMismatch } } : { ...event };
    });
    const byRoute: Record<string, number> = {};
    const byFallback: Record<string, number> = {};
    const recoveries = this.recoveries.snapshot(event => {
      const { route, fallback } = event;
      byRoute[route] = (byRoute[route] ?? 0) + 1;
      if (fallback) byFallback[fallback] = (byFallback[fallback] ?? 0) + 1;
      return { ...event };
    });
    return {
      enabled: this.enabled, samples: this.samples.length, capacity: 128, stages,
      rebuilds: { count: rebuilds.length, capacity: MAX_REBUILD_DIAGNOSTICS, byReason, recent: rebuilds },
      recoveries: { count: recoveries.length, capacity: MAX_REBUILD_DIAGNOSTICS, byRoute, byFallback, recent: recoveries },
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
    ["ompResumeBranch", "session.resume"],
    ["ompPublishBranch", "session.publish"],
    ["ompReadDirectory", "history.restore"],
    ["promptSeedStep", "history.seed.step"],
  ]) {
    const original = Reflect.get(runtime, method) as (...args: unknown[]) => Promise<unknown>;
    Reflect.set(runtime, method, (...args: unknown[]) => diagnostics.measure(stage, () => original.apply(runtime, args)));
  }
  const drop = Reflect.get(runtime, "dropBinding") as (...args: unknown[]) => Promise<unknown>;
  Reflect.set(runtime, "dropBinding", (...args: unknown[]) => diagnostics.measure(args[2] ? "session.rebuild" : "session.close", () => drop.apply(runtime, args)));
  Reflect.set(runtime, "recordRecovery", (value: RecoveryObservation) => diagnostics.recordRecovery(value));
  const rebuild = Reflect.get(runtime, "recordRebuild") as ((event: RebuildDiagnosticEvent) => void) | undefined;
  if (typeof rebuild === "function") {
    Reflect.set(runtime, "recordRebuild", (event: RebuildDiagnosticEvent) => {
      diagnostics.recordRebuild(event);
      rebuild.call(runtime, event);
    });
  }
}
