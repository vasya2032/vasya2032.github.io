import { analyze, guess } from 'web-audio-beat-detector';

/**
 * Automatically detects BPM from an AudioBuffer using web-audio-beat-detector.
 * Falls back to guess() if analyze() fails on sparse/ambient tracks.
 */
export async function detectBpm(buffer: AudioBuffer): Promise<number> {
  try {
    const tempo = await analyze(buffer);
    if (Number.isFinite(tempo) && tempo > 0) {
      return Math.round(tempo * 10) / 10;
    }
  } catch {
    // Fallback to guess() below
  }

  try {
    const result = await guess(buffer);
    if (result && Number.isFinite(result.bpm) && result.bpm > 0) {
      return Math.round(result.bpm * 10) / 10;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'unable to detect beat';
    throw new Error(`BPM detection failed (${msg})`);
  }

  throw new Error('BPM detection failed: rhythm unclear.');
}

/**
 * Manual Tap Tempo tracker:
 * Computes average BPM from the last 4–8 taps (shows estimate starting from tap 2),
 * and resets automatically after a pause > 2 seconds.
 */
export class TapTempo {
  private timestamps: number[] = [];
  private readonly maxTaps = 8;
  private readonly resetMs = 2000;

  tap(nowMs: number = performance.now()): { bpm: number | null; count: number } {
    const prev = this.timestamps[this.timestamps.length - 1];
    if (prev !== undefined && nowMs - prev > this.resetMs) {
      this.timestamps = [];
    }

    this.timestamps.push(nowMs);
    if (this.timestamps.length > this.maxTaps) {
      this.timestamps.shift();
    }

    const count = this.timestamps.length;
    if (count < 2) {
      return { bpm: null, count };
    }

    let totalInterval = 0;
    for (let i = 1; i < count; i++) {
      totalInterval += this.timestamps[i] - this.timestamps[i - 1];
    }

    const avgMs = totalInterval / (count - 1);
    if (avgMs <= 0) {
      return { bpm: null, count };
    }

    const bpm = Math.round((60000 / avgMs) * 10) / 10;
    return { bpm, count };
  }

  reset(): void {
    this.timestamps = [];
  }
}

export function scaleBpm(baseBpm: number | null, playbackRate: number): number | null {
  if (baseBpm === null || !Number.isFinite(baseBpm)) return null;
  return Math.round(baseBpm * playbackRate * 10) / 10;
}
