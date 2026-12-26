import { buildEffectGraph, type EffectGraph } from './effects';
import {
  cloneEffectParams,
  DEFAULT_EFFECT_PARAMS,
  type AudioClip,
  type EffectParams,
  type PlaybackSnapshot,
} from './types';

function getAudioContextCtor(): typeof AudioContext {
  const win = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  const Ctor = win.AudioContext || win.webkitAudioContext;
  if (!Ctor) {
    throw new Error('Web Audio API is not supported in this browser.');
  }
  return Ctor;
}

function getOfflineAudioContextCtor(): typeof OfflineAudioContext {
  const win = window as unknown as {
    OfflineAudioContext?: typeof OfflineAudioContext;
    webkitOfflineAudioContext?: typeof OfflineAudioContext;
  };
  const Ctor = win.OfflineAudioContext || win.webkitOfflineAudioContext;
  if (!Ctor) {
    throw new Error('OfflineAudioContext is not supported in this browser.');
  }
  return Ctor;
}

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private trimmedBuffer: AudioBuffer | null = null;
  private effects: EffectParams = cloneEffectParams(DEFAULT_EFFECT_PARAMS);

  private sourceNode: AudioBufferSourceNode | null = null;
  private graph: EffectGraph | null = null;

  private isPlaying = false;
  private sourcePosAtStart = 0; // seconds inside trimmedBuffer
  private ctxTimeAtStart = 0;
  private activeRate = 1.0;
  private rafId: number | null = null;
  private playbackToken = 0;

  private onPlaybackUpdate?: (snapshot: PlaybackSnapshot) => void;

  constructor(onPlaybackUpdate?: (snapshot: PlaybackSnapshot) => void) {
    this.onPlaybackUpdate = onPlaybackUpdate;
  }

  /**
   * Must be called inside a user gesture handler (click/tap/change) for Safari/iOS.
   */
  async ensureContext(): Promise<AudioContext> {
    if (!this.ctx) {
      const Ctor = getAudioContextCtor();
      this.ctx = new Ctor();
    }
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }
    return this.ctx;
  }

  getSampleRate(): number {
    return this.ctx?.sampleRate ?? 44100;
  }

  /**
   * Decodes an uploaded File into an AudioClip using Safari-safe decodeAudioData.
   */
  async decodeFile(file: File): Promise<AudioClip> {
    const ctx = await this.ensureContext();
    let arrayBuffer: ArrayBuffer;
    try {
      arrayBuffer = await file.arrayBuffer();
    } catch {
      throw new Error(`Failed to read "${file.name}".`);
    }

    if (arrayBuffer.byteLength === 0) {
      throw new Error(`File "${file.name}" is empty.`);
    }

    const decoded = await new Promise<AudioBuffer>((resolve, reject) => {
      // Slice/copy so Safari never complains about detached buffers
      const copy = arrayBuffer.slice(0);
      const promise = ctx.decodeAudioData(
        copy,
        (buf) => resolve(buf),
        (err) => reject(err ?? new Error('Decode failed'))
      );
      if (promise && typeof promise.then === 'function') {
        promise.catch(reject);
      }
    }).catch(() => {
      throw new Error(
        `Unable to decode "${file.name}". Unsupported format or corrupted file.`
      );
    });

    if (!decoded || decoded.length === 0 || decoded.duration <= 0) {
      throw new Error(`File "${file.name}" contains no audio data.`);
    }

    const id =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

    return {
      id,
      name: file.name,
      buffer: decoded,
      duration: decoded.duration,
      sampleRate: decoded.sampleRate,
      numberOfChannels: decoded.numberOfChannels,
      fileSize: file.size,
    };
  }

  setTrimmedBuffer(buffer: AudioBuffer | null): void {
    const wasPlaying = this.isPlaying;
    this.stop(true);
    this.trimmedBuffer = buffer;
    this.emitSnapshot();
    if (wasPlaying && buffer) {
      void this.play(0);
    }
  }

  getTrimmedBuffer(): AudioBuffer | null {
    return this.trimmedBuffer;
  }

  getOutputDuration(): number {
    if (!this.trimmedBuffer) return 0;
    return this.trimmedBuffer.duration / this.effects.playbackRate;
  }

  getCurrentSourcePosition(): number {
    if (!this.trimmedBuffer) return 0;
    if (!this.isPlaying || !this.ctx) {
      return Math.max(0, Math.min(this.sourcePosAtStart, this.trimmedBuffer.duration));
    }
    const elapsed = Math.max(0, this.ctx.currentTime - this.ctxTimeAtStart);
    return Math.max(
      0,
      Math.min(this.sourcePosAtStart + elapsed * this.activeRate, this.trimmedBuffer.duration)
    );
  }

  getCurrentOutputTime(): number {
    return this.getCurrentSourcePosition() / this.effects.playbackRate;
  }

  getIsPlaying(): boolean {
    return this.isPlaying;
  }

  /**
   * Starts or resumes preview playback from an optional output-timeline position (in seconds).
   */
  async play(fromOutputSeconds?: number): Promise<void> {
    if (!this.trimmedBuffer) return;

    const ctx = await this.ensureContext();

    const targetSourcePos =
      fromOutputSeconds !== undefined
        ? Math.max(
            0,
            Math.min(fromOutputSeconds * this.effects.playbackRate, this.trimmedBuffer.duration)
          )
        : this.getCurrentSourcePosition();

    // If at the very end, restart from 0
    const startSourcePos =
      targetSourcePos >= this.trimmedBuffer.duration - 0.02 ? 0 : targetSourcePos;

    this.teardownPlaybackNodes();

    const token = ++this.playbackToken;
    const source = ctx.createBufferSource();
    source.buffer = this.trimmedBuffer;
    source.playbackRate.setValueAtTime(this.effects.playbackRate, ctx.currentTime);

    const graph = buildEffectGraph(ctx, this.effects);
    source.connect(graph.input);
    graph.output.connect(ctx.destination);

    const now = ctx.currentTime;
    graph.startModulators(now);
    source.start(now, startSourcePos);

    this.sourceNode = source;
    this.graph = graph;
    this.sourcePosAtStart = startSourcePos;
    this.ctxTimeAtStart = now;
    this.activeRate = this.effects.playbackRate;
    this.isPlaying = true;

    source.onended = () => {
      if (this.playbackToken !== token) return;
      this.stop(true);
    };

    this.startProgressLoop();
    this.emitSnapshot();
  }

  /**
   * Stops playback. If resetToStart is true, rewinds playhead to 0.
   */
  stop(resetToStart: boolean = true): void {
    if (!resetToStart && this.isPlaying) {
      this.sourcePosAtStart = this.getCurrentSourcePosition();
    } else if (resetToStart) {
      this.sourcePosAtStart = 0;
    }

    this.playbackToken++;
    this.teardownPlaybackNodes();
    this.isPlaying = false;
    this.stopProgressLoop();
    this.emitSnapshot();
  }

  /**
   * Seeks to a position in output-timeline seconds.
   */
  async seek(outputSeconds: number): Promise<void> {
    if (!this.trimmedBuffer) return;
    const clampedOut = Math.max(0, Math.min(outputSeconds, this.getOutputDuration()));
    if (this.isPlaying) {
      await this.play(clampedOut);
    } else {
      this.sourcePosAtStart = clampedOut * this.effects.playbackRate;
      this.emitSnapshot();
    }
  }

  /**
   * Updates effect parameters live.
   * When rebuildConvolver is true (decay changed while playing), rebuilds the graph cleanly at current position.
   */
  updateEffects(nextEffects: EffectParams, rebuildConvolver: boolean = false): void {
    const prevRate = this.effects.playbackRate;
    this.effects = cloneEffectParams(nextEffects);

    if (this.isPlaying && this.ctx && this.sourceNode && this.graph) {
      // Smoothly update playbackRate while keeping playhead tracking exact
      if (Math.abs(prevRate - this.effects.playbackRate) > 1e-6) {
        const currentSrcPos = this.getCurrentSourcePosition();
        const now = this.ctx.currentTime;
        this.sourceNode.playbackRate.setValueAtTime(this.effects.playbackRate, now);
        this.sourcePosAtStart = currentSrcPos;
        this.ctxTimeAtStart = now;
        this.activeRate = this.effects.playbackRate;
      }

      if (rebuildConvolver && this.effects.reverb.enabled) {
        const currentOutTime = this.getCurrentOutputTime();
        void this.play(currentOutTime);
        return;
      }

      this.graph.updateParams(this.effects);
    }

    this.emitSnapshot();
  }

  /**
   * Renders the trimmed AudioBuffer through OfflineAudioContext using the exact
   * same buildEffectGraph() chain as live preview.
   */
  async renderOffline(buffer: AudioBuffer, effects: EffectParams): Promise<AudioBuffer> {
    const sampleRate = buffer.sampleRate;
    const sourceDuration = buffer.duration / effects.playbackRate;
    const reverbTail =
      effects.reverb.enabled && effects.reverb.mix > 0
        ? Math.min(5.0, Math.max(0.5, effects.reverb.decay))
        : 0;
    const totalDuration = sourceDuration + reverbTail;
    const totalFrames = Math.max(1, Math.ceil(totalDuration * sampleRate));

    const OfflineCtx = getOfflineAudioContextCtor();
    let offlineCtx: OfflineAudioContext;
    try {
      offlineCtx = new OfflineCtx(2, totalFrames, sampleRate);
    } catch {
      throw new Error(
        'Insufficient memory to render audio of this length. Try a shorter trim range.'
      );
    }

    const source = offlineCtx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.setValueAtTime(effects.playbackRate, 0);

    const graph = buildEffectGraph(offlineCtx, effects);
    source.connect(graph.input);
    graph.output.connect(offlineCtx.destination);

    source.start(0);
    graph.startModulators(0);

    // Fade out vinyl crackle gracefully near the end of the track/reverb tail
    if (effects.vinyl.enabled && effects.vinyl.noiseLevel > 0) {
      const fadeEnd = totalDuration;
      const fadeStart = reverbTail > 0 ? sourceDuration : Math.max(0, totalDuration - 0.12);
      graph.scheduleCrackleFadeOut(fadeStart, fadeEnd);
    }

    try {
      const rendered = await offlineCtx.startRendering();
      return rendered;
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'unknown error';
      throw new Error(`Render failed: ${detail}`);
    }
  }

  private teardownPlaybackNodes(): void {
    if (this.sourceNode) {
      this.sourceNode.onended = null;
      try {
        this.sourceNode.stop();
      } catch {
        // already stopped
      }
      this.sourceNode.disconnect();
      this.sourceNode = null;
    }

    if (this.graph) {
      this.graph.dispose();
      this.graph = null;
    }
  }

  private startProgressLoop(): void {
    this.stopProgressLoop();
    const tick = () => {
      if (!this.isPlaying) return;
      this.emitSnapshot();
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private stopProgressLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private emitSnapshot(): void {
    if (!this.onPlaybackUpdate) return;
    this.onPlaybackUpdate({
      isPlaying: this.isPlaying,
      currentTime: this.getCurrentOutputTime(),
      duration: this.getOutputDuration(),
    });
  }
}
