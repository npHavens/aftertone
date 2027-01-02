import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import type { Session } from '@/types';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

// The music service a session uses, by name, for copy such as "Listen on Spotify". Spotify is
// the default before a service is connected.
export function serviceName(session: Session | null): string {
  return session?.service === 'apple-music' ? 'Apple Music' : 'Spotify';
}

export function formatDuration(totalSeconds: number): string {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  if (h > 0) return `${h}h ${m}m`;

  return `${m}:${String(s).padStart(2, '0')}`;
}

// A wait a music service asked for, in words, such as "about 4 hours".
export function formatWait(totalSeconds: number): string {
  const minutes = Math.round(totalSeconds / 60);
  if (minutes <= 1) return 'about a minute';
  if (minutes < 60) return `about ${minutes} minutes`;

  const hours = Math.round(totalSeconds / 3600);

  return hours === 1 ? 'about an hour' : `about ${hours} hours`;
}

export function formatTotalDuration(totalSeconds: number): string {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;

  return `${m} min`;
}
