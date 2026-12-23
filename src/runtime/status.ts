export type TranspilePhase = 'loading' | 'active' | 'idle';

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
  private nextActivity = 0;
  private stats: TranspileStats = { ...EMPTY_STATS };

  constructor(private readonly onUpdate?: (snapshot: TranspileSnapshot) => void) {}

  private emit() {
    this.onUpdate?.(this.snapshot());
  }

  setLoading(message = 'Loading...') {
    this.phase = 'loading';
    this.message = message;
    this.emit();
  }

  setIdle(message?: string) {
    if (message !== undefined) this.message = message;
    if (this.activities.size === 0) this.phase = 'idle';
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
    if (this.activities.size === 0) this.phase = 'idle';
    this.emit();
  }

  finish(message?: string) {
    this.activities.clear();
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
    const message = this.phase === 'active' ? messages[messages.length - 1] ?? '' : this.message;
    return { phase: this.phase, message, stats: { ...this.stats } };
  }
}
