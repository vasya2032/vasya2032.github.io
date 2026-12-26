export interface AudioClip {
  id: string;
  name: string;
  buffer: AudioBuffer;
  duration: number;
  sampleRate: number;
  numberOfChannels: number;
  fileSize: number;
}

export interface TrimParams {
  start: number;
  end: number;
}

export interface ReverbParams {
  enabled: boolean;
  mix: number; // 0..100 (%)
  decay: number; // 0.5..5.0 (sec)
}

export interface VinylParams {
  enabled: boolean;
  lowpassHz: number; // 2000..16000 Hz
  highpassHz: number; // 20..300 Hz
  noiseLevel: number; // 0..100 (%)
  wowFlutter: number; // 0..100 (%)
}

export interface EffectParams {
  playbackRate: number; // 0.50..1.50
  reverb: ReverbParams;
  vinyl: VinylParams;
}

export interface PlaybackSnapshot {
  isPlaying: boolean;
  currentTime: number;
  duration: number;
}

export interface BpmState {
  baseBpm: number | null;
  source: 'detect' | 'tap' | null;
  tapCount: number;
}

export type StatusKind = 'ready' | 'busy' | 'error';

export const DEFAULT_EFFECT_PARAMS: EffectParams = {
  playbackRate: 1.0,
  reverb: {
    enabled: false,
    mix: 35,
    decay: 2.2,
  },
  vinyl: {
    enabled: false,
    lowpassHz: 7500,
    highpassHz: 85,
    noiseLevel: 25,
    wowFlutter: 20,
  },
};

export function cloneEffectParams(params: EffectParams): EffectParams {
  return {
    playbackRate: params.playbackRate,
    reverb: { ...params.reverb },
    vinyl: { ...params.vinyl },
  };
}
