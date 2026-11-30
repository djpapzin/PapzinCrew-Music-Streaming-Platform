import { useState } from 'react';
import MixMomentFeedback from './MixMomentFeedback';
import {
  CRUIZE_FRIDAY_47_AUDIO,
  CRUIZE_FRIDAY_47_DURATION,
  CRUIZE_FRIDAY_47_PEAKS,
} from '../lib/cruizeFriday47Peaks';

const source = new URL(CRUIZE_FRIDAY_47_AUDIO);
const sourcePath = decodeURIComponent(source.pathname);
const width = CRUIZE_FRIDAY_47_PEAKS.length;
const barPaths = CRUIZE_FRIDAY_47_PEAKS.map((peak, i) => {
  const radius = 1 + (peak / 255) * 18;
  return `M${i + 0.5} ${20 - radius}V${20 + radius}`;
});
const bars = barPaths.join('');

export function canShowMixWaveform(
  track: { id: string; audioUrl?: string },
  duration: number,
): boolean {
  // Fail closed if catalogue metadata, recording, delivery path or duration changes.
  if (track.id !== '68' || !track.audioUrl || !Number.isFinite(duration) ||
      Math.abs(duration - CRUIZE_FRIDAY_47_DURATION) > 1) return false;
  try {
    const audio = new URL(track.audioUrl);
    return audio.origin === source.origin && !audio.username && !audio.password &&
      !audio.search && !audio.hash && decodeURIComponent(audio.pathname) === sourcePath;
  } catch {
    return false;
  }
}

interface Props {
  currentTime: number;
  duration: number;
  onSeek: (time: number) => void;
  onDismissPlayer?: () => void;
}

export default function MixWaveformSeek({ currentTime, duration, onSeek, onDismissPlayer }: Props) {
  const time = Number.isFinite(currentTime) ? Math.max(0, Math.min(duration, currentTime)) : 0;
  const [heat, setHeat] = useState<string[] | null>(null);
  const progress = (time / duration) * 100;
  // Pure view: never creates an audio element, fetches audio, or changes playback.
  // The native range provides touch/keyboard input; usePlayer owns actual seeking.
  return (
    <>
    <div data-testid="mix-waveform" className="relative h-11 rounded-md bg-white/5 focus-within:outline focus-within:outline-2 focus-within:outline-white">
      <div aria-hidden="true" className="pointer-events-none absolute inset-x-1 inset-y-1">
        <svg className="absolute inset-0 h-full w-full text-gray-500" viewBox={`0 0 ${width} 40`} preserveAspectRatio="none">
          {heat ? barPaths.map((path, i) => <path key={i} d={path} fill="none" stroke={heat[i]} strokeWidth="0.55" />) :
            <path d={bars} fill="none" stroke="currentColor" strokeWidth="0.55" />}
        </svg>
        <svg className={`absolute inset-0 h-full w-full text-white ${heat ? "opacity-30" : ""}`} viewBox={`0 0 ${width} 40`} preserveAspectRatio="none" style={{ clipPath: `inset(0 ${100 - progress}% 0 0)` }}>
          <path d={bars} fill="none" stroke="currentColor" strokeWidth="0.55" />
        </svg>
        <span className="absolute inset-y-0 w-px bg-white" style={{ left: `${progress}%` }} />
      </div>
      <input
        type="range"
        aria-label="Seek track"
        min={0}
        max={duration}
        step="any"
        value={time}
        onChange={event => onSeek(event.currentTarget.valueAsNumber)}
        className="absolute inset-0 m-0 h-full w-full cursor-pointer touch-pan-y opacity-0"
      />
    </div>
    <MixMomentFeedback currentTime={time} duration={duration} onSeek={onSeek} onHeat={setHeat} bars={width} onDismissPlayer={onDismissPlayer} />
    </>
  );
}
