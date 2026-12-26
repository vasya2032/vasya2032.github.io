export const MIN_TRIM_GAP_SECONDS = 0.1;

export interface WaveformCallbacks {
  onTrimChange: (startSec: number, endSec: number, isFinal: boolean) => void;
  onSeek: (sourceSec: number) => void;
}

type DragTarget = 'start' | 'end' | null;

const PEAK_BUCKETS = 1200;
const PIN_HIT_HALF_WIDTH = 22; // 44px horizontal hit zone across full 120px height (>= 44x44px)
const PIN_TAB_WIDTH = 16;
const PIN_TAB_HEIGHT = 20;

/**
 * Pure HTML5 Canvas waveform renderer with Pointer Events trim handles (Start/End)
 * and tap-to-seek playback indicator.
 */
export class WaveformView {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private callbacks: WaveformCallbacks;

  private peaks: Float32Array | null = null;
  private duration = 0;
  private trimStart = 0;
  private trimEnd = 0;
  private playheadSec: number | null = null;

  private cssWidth = 0;
  private cssHeight = 120;
  private activeDrag: DragTarget = null;
  private activePointerId: number | null = null;

  private resizeObserver: ResizeObserver | null = null;

  constructor(canvas: HTMLCanvasElement, callbacks: WaveformCallbacks) {
    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('Canvas 2D context is not available.');
    }
    this.canvas = canvas;
    this.ctx = context;
    this.callbacks = callbacks;

    this.bindEvents();
    this.measureAndResize();
    this.draw();
  }

  setBuffer(buffer: AudioBuffer | null, trimStart: number, trimEnd: number): void {
    if (!buffer || buffer.length === 0 || buffer.duration <= 0) {
      this.peaks = null;
      this.duration = 0;
      this.trimStart = 0;
      this.trimEnd = 0;
      this.playheadSec = null;
      this.draw();
      return;
    }

    this.duration = buffer.duration;
    this.trimStart = Math.max(0, Math.min(trimStart, this.duration));
    this.trimEnd = Math.max(this.trimStart, Math.min(trimEnd, this.duration));
    this.peaks = computePeaks(buffer, PEAK_BUCKETS);
    this.measureAndResize();
    this.draw();
  }

  setTrim(startSec: number, endSec: number): void {
    if (this.duration <= 0) return;
    this.trimStart = Math.max(0, Math.min(startSec, this.duration));
    this.trimEnd = Math.max(this.trimStart, Math.min(endSec, this.duration));
    this.draw();
  }

  setPlayhead(sourceSec: number | null): void {
    this.playheadSec = sourceSec;
    this.draw();
  }

  refreshSize(): void {
    this.measureAndResize();
    this.draw();
  }

  dispose(): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.canvas.removeEventListener('pointerdown', this.handlePointerDown);
    this.canvas.removeEventListener('pointermove', this.handlePointerMove);
    this.canvas.removeEventListener('pointerup', this.handlePointerUp);
    this.canvas.removeEventListener('pointercancel', this.handlePointerUp);
  }

  private getMinGap(): number {
    if (this.duration <= 0) return 0;
    return Math.min(MIN_TRIM_GAP_SECONDS, this.duration * 0.5);
  }

  private timeToX(sec: number): number {
    if (this.duration <= 0 || this.cssWidth <= 0) return 0;
    return Math.max(0, Math.min(this.cssWidth, (sec / this.duration) * this.cssWidth));
  }

  private xToTime(x: number): number {
    if (this.duration <= 0 || this.cssWidth <= 0) return 0;
    const ratio = Math.max(0, Math.min(1, x / this.cssWidth));
    return ratio * this.duration;
  }

  private hitTestPin(localX: number): DragTarget {
    if (this.duration <= 0 || this.cssWidth <= 0) return null;

    const startX = this.timeToX(this.trimStart);
    const endX = this.timeToX(this.trimEnd);

    // Center the 44px hit box slightly toward each tab when at canvas edges
    const startCenter = Math.max(PIN_TAB_WIDTH * 0.5, startX);
    const endCenter = Math.min(this.cssWidth - PIN_TAB_WIDTH * 0.5, endX);

    const distStart = Math.abs(localX - startCenter);
    const distEnd = Math.abs(localX - endCenter);

    const hitStart = distStart <= PIN_HIT_HALF_WIDTH;
    const hitEnd = distEnd <= PIN_HIT_HALF_WIDTH;

    if (hitStart && hitEnd) {
      return distStart <= distEnd ? 'start' : 'end';
    }
    if (hitStart) return 'start';
    if (hitEnd) return 'end';
    return null;
  }

  private getLocalX(e: PointerEvent): number {
    const rect = this.canvas.getBoundingClientRect();
    return Math.max(0, Math.min(rect.width, e.clientX - rect.left));
  }

  private handlePointerDown = (e: PointerEvent): void => {
    if (this.duration <= 0 || this.cssWidth <= 0) return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;

    const x = this.getLocalX(e);
    const hit = this.hitTestPin(x);

    if (hit) {
      e.preventDefault();
      this.activeDrag = hit;
      this.activePointerId = e.pointerId;
      try {
        this.canvas.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if pointer capture is unavailable
      }
      this.canvas.style.cursor = 'ew-resize';
      this.applyDragAtX(x, false);
      return;
    }

    // Tap/click on empty waveform area -> seek
    e.preventDefault();
    const targetSec = this.xToTime(x);
    this.callbacks.onSeek(targetSec);
  };

  private handlePointerMove = (e: PointerEvent): void => {
    if (this.duration <= 0 || this.cssWidth <= 0) return;
    const x = this.getLocalX(e);

    if (this.activeDrag && this.activePointerId === e.pointerId) {
      e.preventDefault();
      this.applyDragAtX(x, false);
      return;
    }

    if (e.pointerType === 'mouse') {
      const hit = this.hitTestPin(x);
      this.canvas.style.cursor = hit ? 'ew-resize' : 'pointer';
    }
  };

  private handlePointerUp = (e: PointerEvent): void => {
    if (!this.activeDrag || this.activePointerId !== e.pointerId) return;
    const x = this.getLocalX(e);
    this.applyDragAtX(x, true);

    try {
      if (this.canvas.hasPointerCapture(e.pointerId)) {
        this.canvas.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore release errors
    }

    this.activeDrag = null;
    this.activePointerId = null;
    this.canvas.style.cursor = 'pointer';
  };

  private applyDragAtX(x: number, isFinal: boolean): void {
    const t = this.xToTime(x);
    const minGap = this.getMinGap();

    if (this.activeDrag === 'start') {
      const nextStart = Math.max(0, Math.min(t, this.trimEnd - minGap));
      this.trimStart = Math.round(nextStart * 100) / 100;
    } else if (this.activeDrag === 'end') {
      const nextEnd = Math.min(this.duration, Math.max(t, this.trimStart + minGap));
      this.trimEnd = Math.round(nextEnd * 100) / 100;
    }

    this.draw();
    this.callbacks.onTrimChange(this.trimStart, this.trimEnd, isFinal);
  }

  private bindEvents(): void {
    this.canvas.addEventListener('pointerdown', this.handlePointerDown);
    this.canvas.addEventListener('pointermove', this.handlePointerMove);
    this.canvas.addEventListener('pointerup', this.handlePointerUp);
    this.canvas.addEventListener('pointercancel', this.handlePointerUp);

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        this.measureAndResize();
        this.draw();
      });
      this.resizeObserver.observe(this.canvas);
    }
  }

  private measureAndResize(): void {
    const rect = this.canvas.getBoundingClientRect();
    const width = Math.floor(rect.width);
    const height = Math.floor(rect.height) || 120;
    if (width <= 0) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const targetW = Math.round(width * dpr);
    const targetH = Math.round(height * dpr);

    this.cssWidth = width;
    this.cssHeight = height;

    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  private draw(): void {
    const w = this.cssWidth;
    const h = this.cssHeight;
    if (w <= 0 || h <= 0) return;

    const ctx = this.ctx;
    ctx.clearRect(0, 0, w, h);

    // Base background
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);

    // Center axis hairline
    const midY = Math.round(h / 2) + 0.5;

    if (!this.peaks || this.duration <= 0) {
      ctx.strokeStyle = '#e5e5e5';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, midY);
      ctx.lineTo(w, midY);
      ctx.stroke();

      ctx.fillStyle = '#888888';
      ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('No audio loaded', w / 2, h / 2);
      return;
    }

    const startX = this.timeToX(this.trimStart);
    const endX = this.timeToX(this.trimEnd);

    // Active trim region fill (#e8f0fe)
    ctx.fillStyle = '#e8f0fe';
    ctx.fillRect(startX, 0, Math.max(0, endX - startX), h);

    // Subtle center baseline
    ctx.strokeStyle = '#d9e2ec';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(w, midY);
    ctx.stroke();

    // Waveform bars (2px bar + 1px gap = 3px step)
    const barWidth = 2;
    const step = 3;
    const maxAmpHeight = Math.max(10, h - 28);
    const bucketCount = this.peaks.length;

    for (let x = 0; x < w; x += step) {
      const centerX = x + barWidth * 0.5;
      const ratio = centerX / w;
      const bucketIdx = Math.min(bucketCount - 1, Math.floor(ratio * bucketCount));
      const peak = this.peaks[bucketIdx];
      const barH = Math.max(2, Math.round(peak * maxAmpHeight));
      const y = Math.round((h - barH) / 2);

      const inSelection = centerX >= startX && centerX <= endX;
      ctx.fillStyle = inSelection ? '#111111' : '#cccccc';
      ctx.fillRect(x, y, barWidth, barH);
    }

    // Playhead indicator (#cc0000)
    if (this.playheadSec !== null && Number.isFinite(this.playheadSec)) {
      const playX = Math.round(this.timeToX(this.playheadSec)) + 0.5;
      ctx.strokeStyle = '#cc0000';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(playX, 0);
      ctx.lineTo(playX, h);
      ctx.stroke();
    }

    // Start trim vertical line + top-right-facing pin handle
    const clampedStartX = Math.max(1, Math.min(w - 1, startX));
    ctx.fillStyle = this.activeDrag === 'start' ? '#0044aa' : '#0055cc';
    ctx.fillRect(Math.round(clampedStartX) - 1, 0, 2, h);

    const startTabX = Math.min(w - PIN_TAB_WIDTH, Math.max(0, Math.round(clampedStartX) - 1));
    ctx.fillRect(startTabX, 0, PIN_TAB_WIDTH, PIN_TAB_HEIGHT);
    // Crisp white grip mark inside Start pin
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(startTabX + 5, 5, 1.5, 10);
    ctx.fillRect(startTabX + 9, 5, 1.5, 10);

    // End trim vertical line + bottom-left-facing pin handle (keeps pins distinct even when close)
    const clampedEndX = Math.max(1, Math.min(w - 1, endX));
    ctx.fillStyle = this.activeDrag === 'end' ? '#0044aa' : '#0055cc';
    ctx.fillRect(Math.round(clampedEndX) - 1, 0, 2, h);

    const endTabX = Math.max(0, Math.min(w - PIN_TAB_WIDTH, Math.round(clampedEndX) - PIN_TAB_WIDTH + 1));
    const endTabY = h - PIN_TAB_HEIGHT;
    ctx.fillRect(endTabX, endTabY, PIN_TAB_WIDTH, PIN_TAB_HEIGHT);
    // Crisp white grip mark inside End pin
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(endTabX + 5, endTabY + 5, 1.5, 10);
    ctx.fillRect(endTabX + 9, endTabY + 5, 1.5, 10);
  }
}

function computePeaks(buffer: AudioBuffer, bucketCount: number): Float32Array {
  const peaks = new Float32Array(bucketCount);
  const length = buffer.length;
  const numChannels = buffer.numberOfChannels;
  const channels: Float32Array[] = [];
  for (let ch = 0; ch < numChannels; ch++) {
    channels.push(buffer.getChannelData(ch));
  }

  const samplesPerBucket = length / bucketCount;
  // Stride sampling for very long buffers keeps peak computation < 5ms
  const innerStep = Math.max(1, Math.floor(samplesPerBucket / 256));
  let globalMax = 0;

  for (let b = 0; b < bucketCount; b++) {
    const start = Math.floor(b * samplesPerBucket);
    const end = Math.min(length, Math.max(start + 1, Math.floor((b + 1) * samplesPerBucket)));
    let peak = 0;
    for (let i = start; i < end; i += innerStep) {
      let val = 0;
      for (let ch = 0; ch < numChannels; ch++) {
        val += Math.abs(channels[ch][i]);
      }
      val /= numChannels;
      if (val > peak) peak = val;
    }
    peaks[b] = peak;
    if (peak > globalMax) globalMax = peak;
  }

  // Normalize softly if quiet track, while keeping digital silence at 0
  if (globalMax > 0.001 && globalMax < 0.95) {
    const scale = 0.95 / globalMax;
    for (let b = 0; b < bucketCount; b++) {
      peaks[b] = Math.min(1, peaks[b] * scale);
    }
  }

  return peaks;
}
