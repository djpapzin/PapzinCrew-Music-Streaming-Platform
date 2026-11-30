import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import MixWaveformSeek, { canShowMixWaveform } from './MixWaveformSeek';
import { CRUIZE_FRIDAY_47_AUDIO, CRUIZE_FRIDAY_47_DURATION } from '../lib/cruizeFriday47Peaks';

const original = { id: '68', audioUrl: CRUIZE_FRIDAY_47_AUDIO };

describe('Cruize Friday 47 waveform pilot', () => {
  it('accepts rounded catalogue duration and normalized encoding, not a different recording', () => {
    expect(canShowMixWaveform(original, 1212)).toBe(true);
    expect(canShowMixWaveform({ ...original, audioUrl: CRUIZE_FRIDAY_47_AUDIO.replace('%26', '&') }, CRUIZE_FRIDAY_47_DURATION)).toBe(true);
    expect(canShowMixWaveform({ ...original, id: '69' }, 1212)).toBe(false);
    expect(canShowMixWaveform({ ...original, audioUrl: 'https://audio.djpapzin.com/tracks/68/cached/012345678901234567890123' }, 1212)).toBe(false);
    expect(canShowMixWaveform({ ...original, audioUrl: 'http://example.test/%invalid' }, 1212)).toBe(false);
    expect(canShowMixWaveform(original, 1000)).toBe(false);
    expect(canShowMixWaveform(original, NaN)).toBe(false);
  });

  it('mirrors the playhead, forwards native seeks and has no media element', () => {
    const seek = vi.fn();
    const { container, rerender } = render(<MixWaveformSeek currentTime={300} duration={1200} onSeek={seek} />);
    const range = screen.getByRole('slider', { name: 'Seek track' });
    expect(range).toHaveValue('300');
    expect(container.querySelectorAll('audio,video')).toHaveLength(0);
    fireEvent.change(range, { target: { value: '1199' } });
    expect(seek).toHaveBeenCalledWith(1199);
    rerender(<MixWaveformSeek currentTime={900} duration={1200} onSeek={seek} />);
    expect(range).toHaveValue('900');
    expect(container.querySelector('span')).toHaveStyle({ left: '75%' });
  });
});
