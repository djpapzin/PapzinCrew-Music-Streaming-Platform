import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { API_BASE } from '../lib/api';

export interface ReactionWindow { start: number; up: number; down: number }
interface MomentComment { id: string; second: number; comment: string }
interface Moments { duration: number; window: number; windows: ReactionWindow[]; comments: MomentComment[] }
const MIN_VOTES = 3;
function accountToken() {
  try { return sessionStorage.getItem('papzincrew:token'); }
  catch { return null; }
}
const label = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

export function heatColors(windows: ReactionWindow[], segment: number, duration: number, bars: number) {
  const scored = new Map(windows.filter(row => row.up + row.down >= MIN_VOTES).map(row => [
    row.start, (row.up - row.down) / (row.up + row.down),
  ]));
  const neutral = [163, 166, 175], low = [253, 126, 75], high = [96, 165, 250];
  return Array.from({ length: bars }, (_, i) => {
    const position = (i + 0.5) / bars * duration;
    const start = Math.floor(position / segment) * segment;
    const own = scored.get(start);
    if (own === undefined) return '#6b7280';
    const fraction = (position - start) / segment - 0.5;
    const next = scored.get(start + Math.sign(fraction) * segment) ?? own;
    const value = own + (next - own) * Math.abs(fraction);
    const target = value < 0 ? low : high;
    return `rgb(${neutral.map((channel, j) => Math.round(channel + (target[j] - channel) * Math.abs(value))).join(',')})`;
  });
}

export default function MixMomentFeedback({ currentTime, duration, onSeek, onHeat, bars, onDismissPlayer }: {
  currentTime: number; duration: number; onSeek: (second: number) => void;
  onHeat: (colors: string[] | null) => void; bars: number; onDismissPlayer?: () => void;
}) {
  const [data, setData] = useState<Moments | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [comment, setComment] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState(accountToken);
  const dialog = useRef<HTMLDialogElement>(null);
  const writing = useRef<AbortController | null>(null);
  const endpoint = `${API_BASE}/mix-engagement/68/moments`;

  useEffect(() => {
    const controller = new AbortController();
    fetch(endpoint, { signal: controller.signal, credentials: 'omit', cache: 'no-store' })
      .then(response => response.ok ? response.json() : null)
      .then(value => {
        if (!controller.signal.aborted && value?.window === 30 && Number.isFinite(value.duration)
          && Array.isArray(value.windows) && Array.isArray(value.comments)) setData(value);
      })
      .catch(() => { /* Existing waveform and slider still work. */ });
    const sync = () => setToken(accountToken());
    window.addEventListener('account:changed', sync);
    return () => { controller.abort(); writing.current?.abort(); window.removeEventListener('account:changed', sync); };
  }, [endpoint]);

  const available = data !== null && Math.abs(data.duration - duration) <= 1;
  useEffect(() => {
    onHeat(available && data ? heatColors(data.windows, data.window, duration, bars) : null);
  }, [available, data, duration, onHeat, bars]);

  if (!available || !data) return null;
  const second = Math.max(0, Math.min(data.duration, Math.floor(currentTime)));
  const start = Math.floor(Math.min(second, data.duration - 1) / data.window) * data.window;
  const currentWindow = data.windows.find(row => row.start === start);

  async function send(payload: { second: number; vote?: 'up' | 'down'; comment?: string }) {
    if (writing.current || !token) return;
    const controller = new AbortController();
    writing.current = controller;
    setBusy(true);
    setNotice('');
    try {
      const response = await fetch(endpoint, { method: 'POST', credentials: 'omit', signal: controller.signal,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload) });
      if (!response.ok) {
        if (response.status === 401) { setToken(null); throw new Error('Please sign in again to leave feedback.'); }
        if (response.status === 429) throw new Error('Too many attempts. Please try again later.');
        if (response.status === 409) throw new Error('You already sent a reviewed comment for this part.');
        throw new Error('Could not save feedback. Please try again.');
      }
      const result = await response.json();
      if (controller.signal.aborted) return;
      setData(result);
      if (payload.comment) {
        setComment(''); setSelected(null);
        dialog.current?.close();
        setNotice('Comment sent for approval. It is not public yet.');
      } else setNotice(`Reaction saved at ${label(payload.second)}.`);
    } catch (err) {
      if (!controller.signal.aborted) setNotice(err instanceof Error ? err.message : 'Could not save feedback.');
    } finally {
      writing.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const button = 'min-h-11 rounded-md bg-white/10 px-3 text-sm font-medium disabled:opacity-50';
  return <section aria-label="Timestamped mix feedback" className="space-y-1 pt-1 text-white">
    <p className="text-xs text-gray-300" aria-label="Reaction color legend">
      Orange = more dislikes · Grey = mixed or fewer than 3 · Blue = more likes
    </p>
    <p className="text-xs text-gray-200">
      {label(start)}–{label(Math.min(start + data.window, data.duration))}: {currentWindow?.up ?? 0} likes, {currentWindow?.down ?? 0} dislikes
    </p>
    <div className="flex flex-wrap gap-1">
      {token && <>
        <button className={button} disabled={busy} onClick={() => void send({ second, vote: 'up' })}>Like here</button>
        <button className={button} disabled={busy} onClick={() => void send({ second, vote: 'down' })}>Dislike here</button>
      </>}
      <button className={button} onClick={() => {
        setNotice(''); setSelected(second); dialog.current?.showModal();
      }}>{token ? 'Comment / Read' : 'Comments'}</button>
    </div>
    {notice && selected === null && <p role="status" className="text-xs text-gray-200">{notice}</p>}
    {data.comments.length > 0 && <div className="flex gap-1 overflow-x-auto" aria-label="Comment timestamps">
      {data.comments.map(item => <button key={item.id} className={`${button} shrink-0`} aria-label={`Seek to comment at ${label(item.second)}`}
        onClick={() => onSeek(Math.min(duration, item.second))}>{label(item.second)}</button>)}
    </div>}
    <dialog ref={dialog} aria-label="Mix moment comments" onClose={() => setSelected(null)}
      onDoubleClick={event => event.stopPropagation()}
      onKeyDown={event => { if (event.key === "Escape") event.stopPropagation(); }}
      className="fixed inset-x-0 bottom-0 top-auto m-0 max-h-[75dvh] w-full max-w-full overflow-y-auto rounded-t-2xl bg-gray-900 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-4 text-white backdrop:bg-black/70 sm:inset-0 sm:m-auto sm:max-w-lg sm:rounded-2xl">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold">Mix comments{selected !== null && ` · ${label(selected)}`}</h3>
        <button className={button} onClick={() => dialog.current?.close()}>Close</button>
      </div>
      {token && selected !== null ? <form className="my-3 space-y-2" onSubmit={event => {
        event.preventDefault(); if (comment.trim().length >= 3) void send({ second: selected, comment: comment.trim() });
      }}>
        <label className="block">Comment at {label(selected)}
          <textarea value={comment} onChange={event => setComment(event.target.value)} rows={3}
            minLength={3} maxLength={600} required className="mt-1 block w-full rounded-md bg-white/10 p-2" />
        </label>
        <p className="text-xs text-gray-300">DJ Papzin approves comments before they appear. Your account name is not shown. Don’t include private details.</p>
        <button className={button} disabled={busy || comment.trim().length < 3}>Send for approval</button>
      </form> : <p className="my-3 text-sm"><Link to="/account" onClick={() => { dialog.current?.close(); onDismissPlayer?.(); }} className="text-blue-300 underline">Sign in</Link> to react or comment at a timestamp.</p>}
      {notice && selected !== null && <p role="status" className="text-sm text-gray-200">{notice}</p>}
      {data.comments.length === 0 ? <p className="text-sm text-gray-300">No approved timestamped comments yet.</p> :
        <ul className="space-y-2">{data.comments.map(item => <li key={item.id} className="rounded-xl bg-white/5 p-2">
          <button className={button} onClick={() => { onSeek(Math.min(duration, item.second)); dialog.current?.close(); }}>
            Jump to {label(item.second)}
          </button>
          <p className="break-words whitespace-pre-wrap p-1 text-sm">{item.comment}</p>
        </li>)}</ul>}
    </dialog>
  </section>;
}
