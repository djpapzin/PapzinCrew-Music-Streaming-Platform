import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import MixMomentFeedback, { heatColors } from './MixMomentFeedback';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); sessionStorage.clear(); });

it('keeps sparse or absent regions grey and blends adjacent scored regions', () => {
  const result = heatColors([{ start: 0, up: 0, down: 3 }, { start: 30, up: 4, down: 0 },
    { start: 60, up: 1, down: 1 }, { start: 90, up: 2, down: 2 }], 30, 120, 12);
  expect(result[1]).toBe('rgb(253,126,75)');
  expect(result[2]).not.toBe(result[1]);
  expect(result[4]).toBe('rgb(96,165,250)');
  expect(result.slice(6, 9)).toEqual(Array(3).fill('#6b7280'));
  expect(result[10]).toBe('rgb(163,166,175)');
});

it('keeps loading and missing backend non-disruptive', async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: false, status: 404 });
  vi.stubGlobal('fetch', fetch);
  const onHeat = vi.fn();
  render(<MixMomentFeedback currentTime={0} duration={1200} onSeek={vi.fn()} onHeat={onHeat} bars={12} />);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('region')).toBeNull();
  expect(onHeat).toHaveBeenLastCalledWith(null);
});

it('renders counts and seek markers and submits explicit authenticated actions', async () => {
  sessionStorage.setItem('papzincrew:token', 'signed-test-token');
  const moments = { duration: 1200, window: 30, windows: [{ start: 600, up: 4, down: 2 }],
    comments: [{ id: '1', comment: 'Approved mix note', second: 612 }] };
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => moments });
  vi.stubGlobal('fetch', fetch);
  const onSeek = vi.fn();
  render(<MemoryRouter><MixMomentFeedback currentTime={603} duration={1200} onSeek={onSeek} onHeat={vi.fn()} bars={12} /></MemoryRouter>);
  await screen.findByText(/4 likes, 2 dislikes/);
  expect(fetch).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Seek to comment at 10:12' }));
  expect(onSeek).toHaveBeenCalledWith(612);
  fireEvent.click(screen.getByRole('button', { name: 'Dislike here' }));
  await screen.findByText('Reaction saved at 10:03.');
  expect(fetch.mock.calls[1][1]).toMatchObject({ method: 'POST', headers: { Authorization: 'Bearer signed-test-token' },
    body: JSON.stringify({ second: 603, vote: 'down' }) });
});
