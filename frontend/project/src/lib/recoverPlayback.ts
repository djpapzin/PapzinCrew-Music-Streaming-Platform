import { API_BASE } from './api';
import { playbackUrl } from './playbackUrl';
import type { Song } from '../types/music';

// The player owns the single playback retry.
export function canRecoverPlayback(song: Song): boolean {
  try {
    const url = new URL(song.audioUrl, location.origin);
    return /^\d+$/.test(song.id) && (url.hostname.endsWith('.backblazeb2.com') ||
      url.hostname === 'audio.djpapzin.com' || url.href === new URL(`${API_BASE}/tracks/${song.id}/stream`, location.origin).href);
  } catch { return false; }
}
export async function recoverPlaybackUrl(song: Song, signal: AbortSignal, errorCode?: number): Promise<string | null> {
  const current = new URL(song.audioUrl, location.origin);
  const cached = current.protocol === 'https:' && current.host === 'audio.djpapzin.com' &&
    !current.username && !current.password && !current.search && !current.hash &&
    /^\d+$/.test(song.id) && new RegExp(`^/tracks/${song.id}/cached/[a-f0-9]{24}$`).test(current.pathname);
  // A failed range after eviction can surface as MEDIA_ERR_NETWORK too.
  let response: Response;
  try {
    response = await fetch(`${API_BASE}/tracks/${song.id}`, { signal, cache: 'no-store', credentials: 'omit' });
  } catch {
    // Preserve one same-route network retry when metadata is offline.
    return cached && errorCode === 2 ? current.href : null;
  }
  if (!response.ok) return null;
  const mix = await response.json();
  if (String(mix.id) !== song.id || (mix.availability || 'public').toLowerCase() !== 'public') return null;
  const url = playbackUrl(mix);
  if (mix.cached_audio_url) return url === mix.cached_audio_url ? url : null;
  // Never repeat a failed direct B2 or API stream.
  return cached && url ? url : null;
}
