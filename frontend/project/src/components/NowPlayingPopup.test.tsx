import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { NowPlayingPopup } from './NowPlayingPopup';
import type { PlayerState } from '../types/music';
afterEach(cleanup);
it('toggles between the expanded player and floating dock on double-click while leaving its controls alone',()=>{
 const noop=vi.fn();const track={id:'1',title:'Mix one',artist:'DJ'};
 const playerState={currentSong:null,isPlaying:false,volume:0,currentTime:0,duration:100,queue:[],currentIndex:0,shuffle:false,repeat:'none'} as PlayerState;
 render(<NowPlayingPopup track={track} isVisible onClose={noop} playerState={playerState} onTogglePlay={noop} onNext={noop} onPrevious={noop} onVolumeChange={noop} onSeek={noop} onToggleShuffle={noop} onToggleRepeat={noop} liked={false} onToggleLike={noop}/>);
 fireEvent.doubleClick(screen.getByRole('button',{name:'Play'}));
 expect(screen.getByRole('dialog',{name:'Now Playing'})).toBeTruthy();
 fireEvent.doubleClick(screen.getByRole('heading',{name:'Mix one'}));
 expect(screen.getByLabelText('Minimized desktop player')).toBeTruthy();
 fireEvent.doubleClick(screen.getByRole('button',{name:'Play'}));expect(screen.queryByRole('dialog',{name:'Now Playing'})).toBeNull();
 fireEvent.doubleClick(screen.getByText('Mix one'));expect(screen.getByRole('dialog',{name:'Now Playing'})).toBeTruthy();expect(noop).not.toHaveBeenCalled();
});

it('uses the full desktop waveform only for the original Cruize Friday 47 recording', async () => {
  const { CRUIZE_FRIDAY_47_AUDIO } = await import('../lib/cruizeFriday47Peaks');
  const noop = vi.fn();
  const seek = vi.fn();
  const track = { id: '68', title: 'Cruize Friday 47', artist: 'DJ Papzin', audioUrl: CRUIZE_FRIDAY_47_AUDIO };
  const playerState = { currentSong: null, isPlaying: true, volume: 0, currentTime: 75, duration: 1212,
    queue: [], currentIndex: 0, shuffle: false, repeat: 'none' } as PlayerState;
  const panel = (entry: typeof track) => (
    <NowPlayingPopup track={entry} isVisible onClose={noop} playerState={playerState} onTogglePlay={noop}
      onNext={noop} onPrevious={noop} onVolumeChange={noop} onSeek={seek} onToggleShuffle={noop}
      onToggleRepeat={noop} liked={false} onToggleLike={noop} />
  );
  const { rerender } = render(panel(track));
  const range = screen.getByTestId('mix-waveform').querySelector('input')!;
  expect(range.valueAsNumber).toBe(75);
  fireEvent.change(range, { target: { value: '700' } });
  expect(seek).toHaveBeenCalledWith(700);
  rerender(panel({ ...track, audioUrl: 'https://example.test/new-recording.mp3' }));
  expect(screen.queryByTestId('mix-waveform')).toBeNull();
  expect(screen.getByRole('slider', { name: 'Seek track' })).toBeInTheDocument();
});
