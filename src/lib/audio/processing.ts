import type { AudioClip } from './types';

/** Micro-fade duration (8 ms, within 5–10 ms spec) to avoid boundary clicks. */
export const MICRO_FADE_SECONDS = 0.008;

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

/**
 * Resamples (if needed) and normalizes any AudioBuffer to 2 channels (stereo)
 * at targetSampleRate.
 */
export async function normalizeBufferToStereo(
  buffer: AudioBuffer,
  targetSampleRate: number,
  ctx: BaseAudioContext
): Promise<AudioBuffer> {
  if (buffer.sampleRate === targetSampleRate && buffer.numberOfChannels === 2) {
    return buffer;
  }

  // Fast path: same sampleRate, just channel conversion (mono -> stereo or >2ch -> stereo)
  if (buffer.sampleRate === targetSampleRate) {
    const out = ctx.createBuffer(2, buffer.length, targetSampleRate);
    const outL = out.getChannelData(0);
    const outR = out.getChannelData(1);

    if (buffer.numberOfChannels === 1) {
      const mono = buffer.getChannelData(0);
      outL.set(mono);
      outR.set(mono);
    } else {
      // > 2 channels: copy first two channels (standard L/R)
      outL.set(buffer.getChannelData(0));
      outR.set(buffer.getChannelData(1));
    }
    return out;
  }

  // Different sample rate: use OfflineAudioContext for high-quality resampling + stereo mixdown
  const targetLength = Math.max(1, Math.ceil(buffer.duration * targetSampleRate));
  const OfflineCtx = getOfflineAudioContextCtor();
  const offline = new OfflineCtx(2, targetLength, targetSampleRate);
  const src = offline.createBufferSource();
  src.buffer = buffer;
  src.connect(offline.destination);
  src.start(0);
  return offline.startRendering();
}

/**
 * Applies a short linear micro-fade at both ends of a channel array in place.
 */
function applyMicroFadeInPlace(
  channelData: Float32Array,
  sampleRate: number,
  fadeSeconds: number = MICRO_FADE_SECONDS
): void {
  const len = channelData.length;
  if (len <= 2) return;

  const fadeSamples = Math.min(Math.floor(sampleRate * fadeSeconds), Math.floor(len / 2));
  if (fadeSamples <= 0) return;

  for (let i = 0; i < fadeSamples; i++) {
    const gain = i / fadeSamples;
    channelData[i] *= gain;
    channelData[len - 1 - i] *= gain;
  }
}

/**
 * Normalizes all clips to stereo at targetSampleRate and concatenates them sequentially
 * with 8 ms micro-fades on splice boundaries to prevent clicks.
 */
export async function concatClips(
  clips: AudioClip[],
  targetSampleRate: number,
  ctx: BaseAudioContext
): Promise<AudioBuffer> {
  if (clips.length === 0) {
    throw new Error('No audio files loaded.');
  }

  const normalized: AudioBuffer[] = [];
  let totalLength = 0;

  for (const clip of clips) {
    const norm = await normalizeBufferToStereo(clip.buffer, targetSampleRate, ctx);
    normalized.push(norm);
    totalLength += norm.length;
  }

  const output = ctx.createBuffer(2, Math.max(1, totalLength), targetSampleRate);
  const outL = output.getChannelData(0);
  const outR = output.getChannelData(1);

  const fadeSamples = Math.floor(targetSampleRate * MICRO_FADE_SECONDS);
  let writeOffset = 0;

  for (let c = 0; c < normalized.length; c++) {
    const buf = normalized[c];
    const len = buf.length;
    const srcL = buf.getChannelData(0);
    const srcR = buf.getChannelData(1);

    outL.set(srcL, writeOffset);
    outR.set(srcR, writeOffset);

    // Apply micro-fade at splice points between consecutive clips
    const localFade = Math.min(fadeSamples, Math.floor(len / 2));
    if (localFade > 0) {
      if (c > 0) {
        // Fade-in at start of joined clip
        for (let i = 0; i < localFade; i++) {
          const g = i / localFade;
          outL[writeOffset + i] *= g;
          outR[writeOffset + i] *= g;
        }
      }
      if (c < normalized.length - 1) {
        // Fade-out at end of clip before next splice
        for (let i = 0; i < localFade; i++) {
          const g = i / localFade;
          const idx = writeOffset + len - 1 - i;
          outL[idx] *= g;
          outR[idx] *= g;
        }
      }
    }

    writeOffset += len;
  }

  return output;
}

/**
 * Extracts [startSec, endSec] from a stereo AudioBuffer and applies
 * 8 ms micro-fades on both trim boundaries.
 */
export function trimAudioBuffer(
  source: AudioBuffer,
  startSec: number,
  endSec: number,
  ctx: BaseAudioContext
): AudioBuffer {
  const sr = source.sampleRate;
  const maxDuration = source.duration;

  const clampedStart = Math.max(0, Math.min(startSec, maxDuration));
  const clampedEnd = Math.max(clampedStart, Math.min(endSec, maxDuration));

  const startSample = Math.floor(clampedStart * sr);
  const endSample = Math.max(startSample + 1, Math.min(source.length, Math.floor(clampedEnd * sr)));
  const frameCount = endSample - startSample;

  const numChannels = source.numberOfChannels;
  const trimmed = ctx.createBuffer(numChannels, frameCount, sr);

  for (let ch = 0; ch < numChannels; ch++) {
    const srcData = source.getChannelData(ch);
    const dstData = trimmed.getChannelData(ch);
    dstData.set(srcData.subarray(startSample, endSample));
    applyMicroFadeInPlace(dstData, sr, MICRO_FADE_SECONDS);
  }

  return trimmed;
}
