import type { EffectParams } from './types';

export interface EffectGraph {
  input: GainNode;
  output: AudioNode;
  updateParams: (params: EffectParams, time?: number) => void;
  startModulators: (when: number) => void;
  stopModulators: (when?: number) => void;
  scheduleCrackleFadeOut: (fadeStart: number, fadeEnd: number) => void;
  dispose: () => void;
}

// Lightweight deterministic PRNG (Mulberry32) so procedural buffers are consistent and fast
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Cache procedural impulse responses & vinyl noise buffers by parameters to keep slider updates snappy
let cachedIrKey = '';
let cachedIrBuffer: AudioBuffer | null = null;
let cachedVinylNoiseRate = 0;
let cachedVinylNoiseBuffer: AudioBuffer | null = null;

/**
 * Generates a procedural stereo Impulse Response for ConvolverNode:
 * exponentially decaying stereo noise with subtle high-frequency damping.
 */
export function createReverbImpulseResponse(
  ctx: BaseAudioContext,
  decaySeconds: number
): AudioBuffer {
  const clampedDecay = Math.max(0.5, Math.min(5.0, decaySeconds));
  const roundedDecay = Math.round(clampedDecay * 100) / 100;
  const key = `${ctx.sampleRate}:${roundedDecay}`;

  if (cachedIrBuffer && cachedIrKey === key) {
    return cachedIrBuffer;
  }

  const sampleRate = ctx.sampleRate;
  const length = Math.max(1, Math.floor(sampleRate * roundedDecay));
  const buffer = ctx.createBuffer(2, length, sampleRate);
  const fadeInSamples = Math.min(Math.floor(sampleRate * 0.008), Math.floor(length / 4));

  // Normalization factor keeps perceived reverb loudness stable across decay lengths
  const normGain = 0.65 / Math.sqrt(Math.max(0.6, roundedDecay));

  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    const rand = createRng(ch === 0 ? 0x1337c0de : 0x51a7b3ef);
    let lpState = 0;
    const lpAlpha = 0.35; // gentle high-frequency damping in the tail

    for (let i = 0; i < length; i++) {
      const progress = i / length;
      // Exponential RT60-like decay (-60 dB at end of buffer)
      const env = Math.exp(-6.9 * progress);
      const attack = i < fadeInSamples ? i / fadeInSamples : 1;

      const white = rand() * 2 - 1;
      lpState = lpState + lpAlpha * (white - lpState);
      // Blend fresh white early reflections with damped late tail
      const sample = white * (1 - progress * 0.65) + lpState * (progress * 0.65);

      data[i] = sample * env * attack * normGain;
    }
  }

  cachedIrKey = key;
  cachedIrBuffer = buffer;
  return buffer;
}

/**
 * Generates a seamless 6-second procedural stereo vinyl noise & crackle buffer:
 * warm pink surface hiss + micro-crackles + rare distinct vinyl dust pops.
 */
export function createVinylNoiseBuffer(ctx: BaseAudioContext): AudioBuffer {
  if (cachedVinylNoiseBuffer && cachedVinylNoiseRate === ctx.sampleRate) {
    return cachedVinylNoiseBuffer;
  }

  const sampleRate = ctx.sampleRate;
  const durationSec = 6;
  const length = sampleRate * durationSec;
  const buffer = ctx.createBuffer(2, length, sampleRate);

  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    const rand = createRng(ch === 0 ? 0x9e3779b9 : 0x7f4a7c15);

    // Paul Kellet's pink noise filter state
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let b3 = 0;
    let b4 = 0;
    let b5 = 0;
    let b6 = 0;
    let hpPrevIn = 0;
    let hpPrevOut = 0;

    for (let i = 0; i < length; i++) {
      const white = rand() * 2 - 1;
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.96900 * b2 + white * 0.1538520;
      b3 = 0.86650 * b3 + white * 0.3104856;
      b4 = 0.55000 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.0168980;
      const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.028;
      b6 = white * 0.115926;

      // Light DC/rumble high-pass on surface noise
      const hpOut = 0.985 * (hpPrevOut + pink - hpPrevIn);
      hpPrevIn = pink;
      hpPrevOut = hpOut;

      data[i] = hpOut + white * 0.004;
    }

    // Add fine micro-crackles (~28 per second)
    const microCount = durationSec * 28;
    for (let k = 0; k < microCount; k++) {
      const pos = Math.floor(rand() * (length - 32));
      const amp = (0.04 + rand() * 0.12) * (rand() < 0.5 ? -1 : 1);
      const decaySamples = 4 + Math.floor(rand() * 14);
      for (let j = 0; j < decaySamples; j++) {
        data[pos + j] += amp * Math.exp(-j / (decaySamples * 0.35));
      }
    }

    // Add rare prominent vinyl pops/ticks (~3 per second)
    const popCount = durationSec * 3;
    for (let k = 0; k < popCount; k++) {
      const pos = Math.floor(rand() * (length - 64));
      const amp = (0.28 + rand() * 0.42) * (rand() < 0.5 ? -1 : 1);
      const decaySamples = 8 + Math.floor(rand() * 24);
      for (let j = 0; j < decaySamples; j++) {
        const ring = Math.cos(j * 0.8);
        data[pos + j] += amp * Math.exp(-j / (decaySamples * 0.25)) * ring;
      }
    }

    // Crossfade loop ends (last 20ms into first 20ms) for click-free looping
    const xfade = Math.min(Math.floor(sampleRate * 0.02), Math.floor(length / 8));
    for (let i = 0; i < xfade; i++) {
      const t = i / xfade;
      const tailIdx = length - xfade + i;
      data[i] = data[i] * t + data[tailIdx] * (1 - t);
      data[tailIdx] *= 1 - t;
    }

    // Hard safety clamp
    for (let i = 0; i < length; i++) {
      if (data[i] > 0.95) data[i] = 0.95;
      else if (data[i] < -0.95) data[i] = -0.95;
    }
  }

  cachedVinylNoiseRate = sampleRate;
  cachedVinylNoiseBuffer = buffer;
  return buffer;
}

/**
 * Builds the shared Web Audio effect graph used by BOTH live preview (AudioContext)
 * and offline WAV export (OfflineAudioContext).
 *
 * Topology:
 *   input -> [Reverb Dry/Wet (ConvolverNode)] -> reverbSum
 *     reverbSum -> [Vinyl Bypass Gain] -> masterBus
 *     reverbSum -> [HPF -> LPF -> Wow/Flutter DelayNode] -> [Vinyl Active Gain] -> masterBus
 *   [Looping Vinyl Noise Buffer] -> [Crackle Gain] -> masterBus
 *   masterBus -> [Safety Limiter] -> output
 */
export function buildEffectGraph(ctx: BaseAudioContext, initialParams: EffectParams): EffectGraph {
  const input = ctx.createGain();
  const reverbSum = ctx.createGain();

  // --- Reverb stage ---
  const reverbDryGain = ctx.createGain();
  const reverbWetGain = ctx.createGain();
  const convolver = ctx.createConvolver();
  convolver.normalize = false;
  convolver.buffer = createReverbImpulseResponse(ctx, initialParams.reverb.decay);

  input.connect(reverbDryGain);
  reverbDryGain.connect(reverbSum);

  input.connect(convolver);
  convolver.connect(reverbWetGain);
  reverbWetGain.connect(reverbSum);

  // --- Vinyl stage ---
  const vinylBypassGain = ctx.createGain();
  const vinylActiveGain = ctx.createGain();

  const highpass = ctx.createBiquadFilter();
  highpass.type = 'highpass';
  highpass.Q.value = 0.707;

  const lowpass = ctx.createBiquadFilter();
  lowpass.type = 'lowpass';
  lowpass.Q.value = 0.707;

  // Wow / Flutter via DelayNode modulated by two LFO OscillatorNodes
  const wowDelay = ctx.createDelay(0.05);
  wowDelay.delayTime.value = 0.015; // 15 ms center delay

  const wowLfo = ctx.createOscillator();
  wowLfo.type = 'sine';
  wowLfo.frequency.value = 0.55; // slow pitch drift (wow)
  const wowDepth = ctx.createGain();

  const flutterLfo = ctx.createOscillator();
  flutterLfo.type = 'sine';
  flutterLfo.frequency.value = 6.2; // faster subtle warble (flutter)
  const flutterDepth = ctx.createGain();

  wowLfo.connect(wowDepth);
  wowDepth.connect(wowDelay.delayTime);
  flutterLfo.connect(flutterDepth);
  flutterDepth.connect(wowDelay.delayTime);

  // Procedural vinyl noise & crackle loop
  const crackleSource = ctx.createBufferSource();
  crackleSource.buffer = createVinylNoiseBuffer(ctx);
  crackleSource.loop = true;
  const crackleGain = ctx.createGain();

  // Master bus + gentle safety limiter to prevent digital clipping on high wet/noise combos
  const masterBus = ctx.createGain();
  masterBus.gain.value = 1.0;

  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -0.8;
  limiter.knee.value = 3;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.002;
  limiter.release.value = 0.08;

  // Wire vinyl bypass and active branches
  reverbSum.connect(vinylBypassGain);
  vinylBypassGain.connect(masterBus);

  reverbSum.connect(highpass);
  highpass.connect(lowpass);
  lowpass.connect(wowDelay);
  wowDelay.connect(vinylActiveGain);
  vinylActiveGain.connect(masterBus);

  crackleSource.connect(crackleGain);
  crackleGain.connect(masterBus);

  masterBus.connect(limiter);

  let modulatorsStarted = false;
  let modulatorsStopped = false;

  const isRealtimeCtx = !('startRendering' in ctx);

  const setParam = (param: AudioParam, value: number, time?: number) => {
    if (time !== undefined) {
      param.setValueAtTime(value, time);
    } else if (isRealtimeCtx) {
      param.setTargetAtTime(value, ctx.currentTime, 0.015);
    } else {
      param.setValueAtTime(value, 0);
    }
  };

  const updateParams = (params: EffectParams, time?: number) => {
    // Reverb equal-power crossfade
    const wetNorm = params.reverb.enabled ? Math.max(0, Math.min(1, params.reverb.mix / 100)) : 0;
    const dryLevel = Math.cos(wetNorm * Math.PI * 0.5);
    const wetLevel = Math.sin(wetNorm * Math.PI * 0.5);
    setParam(reverbDryGain.gain, dryLevel, time);
    setParam(reverbWetGain.gain, wetLevel, time);

    // Vinyl routing & parameters
    const vinylOn = params.vinyl.enabled;
    setParam(vinylBypassGain.gain, vinylOn ? 0 : 1, time);
    setParam(vinylActiveGain.gain, vinylOn ? 1 : 0, time);

    const nyquistSafe = Math.max(2000, ctx.sampleRate * 0.45);
    const hpHz = Math.max(20, Math.min(300, params.vinyl.highpassHz));
    const lpHz = Math.max(2000, Math.min(nyquistSafe, params.vinyl.lowpassHz));
    setParam(highpass.frequency, hpHz, time);
    setParam(lowpass.frequency, lpHz, time);

    const wfNorm = vinylOn ? Math.max(0, Math.min(1, params.vinyl.wowFlutter / 100)) : 0;
    // Max 3.5 ms wow + 0.45 ms flutter at 100%
    setParam(wowDepth.gain, wfNorm * 0.0035, time);
    setParam(flutterDepth.gain, wfNorm * 0.00045, time);

    const noiseNorm = vinylOn ? Math.max(0, Math.min(1, params.vinyl.noiseLevel / 100)) : 0;
    // Quadratic curve gives fine control at low noise levels
    const noiseGain = noiseNorm * noiseNorm * 0.42;
    setParam(crackleGain.gain, noiseGain, time);
  };

  // Apply initial parameters immediately at time 0 / currentTime
  updateParams(initialParams, isRealtimeCtx ? ctx.currentTime : 0);

  return {
    input,
    output: limiter,
    updateParams,
    startModulators(when: number) {
      if (modulatorsStarted) return;
      modulatorsStarted = true;
      wowLfo.start(when);
      flutterLfo.start(when);
      crackleSource.start(when);
    },
    stopModulators(when?: number) {
      if (!modulatorsStarted || modulatorsStopped) return;
      modulatorsStopped = true;
      try {
        wowLfo.stop(when);
      } catch {
        // already stopped
      }
      try {
        flutterLfo.stop(when);
      } catch {
        // already stopped
      }
      try {
        crackleSource.stop(when);
      } catch {
        // already stopped
      }
    },
    scheduleCrackleFadeOut(fadeStart: number, fadeEnd: number) {
      if (!initialParams.vinyl.enabled || initialParams.vinyl.noiseLevel <= 0) return;
      const safeStart = Math.max(0, fadeStart);
      const safeEnd = Math.max(safeStart + 0.02, fadeEnd);
      const noiseNorm = Math.max(0, Math.min(1, initialParams.vinyl.noiseLevel / 100));
      const noiseGain = noiseNorm * noiseNorm * 0.42;
      crackleGain.gain.setValueAtTime(noiseGain, safeStart);
      crackleGain.gain.linearRampToValueAtTime(0, safeEnd);
    },
    dispose() {
      this.stopModulators();
      input.disconnect();
      reverbDryGain.disconnect();
      reverbWetGain.disconnect();
      convolver.disconnect();
      reverbSum.disconnect();
      vinylBypassGain.disconnect();
      vinylActiveGain.disconnect();
      highpass.disconnect();
      lowpass.disconnect();
      wowDelay.disconnect();
      wowLfo.disconnect();
      wowDepth.disconnect();
      flutterLfo.disconnect();
      flutterDepth.disconnect();
      crackleSource.disconnect();
      crackleGain.disconnect();
      masterBus.disconnect();
      limiter.disconnect();
    },
  };
}

/**
 * Converts playbackRate (e.g. 0.85, 1.0, 1.15) into semitone shift.
 */
export function playbackRateToSemitones(rate: number): number {
  if (rate <= 0) return 0;
  return 12 * Math.log2(rate);
}
