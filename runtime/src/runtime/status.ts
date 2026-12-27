export type TranspilePhase = 'loading' | 'active' | 'executing' | 'idle';

export type TranspileStats = {
  precompiledAvailable: number;
  precompiledHits: number;
  cacheHits: number;
  onDemandCompiled: number;
  compileMs: number;
  translations: number;
  processes: number;
};

export type TranspileSnapshot = {
  phase: TranspilePhase;
  message: string;
  stats: TranspileStats;
};

const EMPTY_STATS: TranspileStats = {
  precompiledAvailable: 0,
  precompiledHits: 0,
  cacheHits: 0,
  onDemandCompiled: 0,
  compileMs: 0,
  translations: 0,
  processes: 0,
};

export class TranspileStatus {
  private phase: TranspilePhase = 'loading';
  private message = 'Loading...';
  private activities = new Map<number, string>();
  private executions = new Map<object, string>();
  private nextActivity = 0;
  private stats: TranspileStats = { ...EMPTY_STATS };

  private readonly onUpdate?: (snapshot: TranspileSnapshot) => void;

  constructor(onUpdate?: (snapshot: TranspileSnapshot) => void) {
    this.onUpdate = onUpdate;
  }

  private emit() {
    this.onUpdate?.(this.snapshot());
  }

  private settlePhase() {
    if (this.activities.size > 0) this.phase = 'active';
    else if (this.executions.size > 0) this.phase = 'executing';
    else this.phase = 'idle';
  }

  setLoading(message = 'Loading...') {
    this.phase = 'loading';
    this.message = message;
    this.emit();
  }

  setIdle(message?: string) {
    if (message !== undefined) this.message = message;
    if (this.activities.size === 0)
      this.phase = this.executions.size > 0 ? 'executing' : 'idle';
    this.emit();
  }

  begin(message: string) {
    const id = ++this.nextActivity;
    this.activities.set(id, message);
    this.phase = 'active';
    this.emit();
    return id;
  }

  update(id: number, message: string) {
    if (!this.activities.has(id) || this.activities.get(id) === message) return;
    this.activities.set(id, message);
    this.emit();
  }

  end(id: number, message?: string) {
    if (!this.activities.delete(id)) return;
    if (message) this.message = message;
    this.settlePhase();
    this.emit();
  }

  setExecuting(key: object, application: string) {
    if (!application) return;
    if (this.executions.get(key) === application) return;
    this.executions.delete(key);
    this.executions.set(key, application);
    if (this.activities.size === 0) this.phase = 'executing';
    this.emit();
  }

  stopExecuting(key: object) {
    if (!this.executions.delete(key)) return;
    this.settlePhase();
    this.emit();
  }

  finish(message?: string) {
    this.activities.clear();
    this.executions.clear();
    if (message) this.message = message;
    this.phase = 'idle';
    this.emit();
  }

  setStats(patch: Partial<TranspileStats>) {
    Object.assign(this.stats, patch);
    this.emit();
  }

  snapshot(): TranspileSnapshot {
    const messages = [...this.activities.values()];
    const applications = [...this.executions.values()];
    const message = this.phase === 'active'
      ? messages[messages.length - 1] ?? ''
      : this.phase === 'executing'
        ? applications[applications.length - 1] ?? ''
        : this.message;
    return { phase: this.phase, message, stats: { ...this.stats } };
  }
}
