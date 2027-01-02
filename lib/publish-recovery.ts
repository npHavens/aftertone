import type { PlaylistOperation } from '../types/index.ts';

export const publishStorageKey = 'aftertone.pending-publish.v1';

export interface PendingPublish {
  scope: string;
  key: string;
  body: string;
  operation: PlaylistOperation | null;
}

const STATUS_CHECK_TIMEOUT_MS = 20_000;
const PUBLISH_TIMEOUT_PER_TRACK_MS = 150;
// Stay below the local gateway's 120-second upstream limit.
const MAX_PUBLISH_TIMEOUT_MS = 110_000;

// The backend checks every track before its first write, so a larger playlist needs
// longer before the browser stops waiting for the publish response.
export function publishTimeoutMs(body: string): number {
  let trackCount = 0;

  try {
    const draft = JSON.parse(body) as { trackIds?: unknown };
    if (Array.isArray(draft.trackIds)) trackCount = draft.trackIds.length;
  } catch {
    trackCount = 0;
  }

  return Math.min(
    MAX_PUBLISH_TIMEOUT_MS,
    STATUS_CHECK_TIMEOUT_MS + trackCount * PUBLISH_TIMEOUT_PER_TRACK_MS,
  );
}

export function requestTimeoutMs(pending: PendingPublish): number {
  return pending.operation ? STATUS_CHECK_TIMEOUT_MS : publishTimeoutMs(pending.body);
}

// The server can no longer report this publish, because its record or the session is gone.
export function irretrievablePublish(status: number): boolean {
  return status === 401 || status === 404 || status === 410;
}

// A completed or failed publish is over: there's nothing left to check.
export function finishedPublish(status: PlaylistOperation['status'] | undefined): boolean {
  return status === 'completed' || status === 'failed';
}

// An unsent or processing publish can be checked only with the session that sent it, so it keeps
// that session. A result that needs attention is the user's to settle: they acknowledge it after
// looking in their music service, as Start a new mix already asks, so it doesn't keep the session
// even when it could still be checked.
export function publishHoldsSession(pending: PendingPublish | null): boolean {
  if (!pending) return false;

  return !pending.operation || pending.operation.status === 'processing';
}

// Turns an unreportable publish into one the user can acknowledge after checking their
// library. Nothing is replayed.
export function acknowledgeableUncertainty(pending: PendingPublish): PendingPublish {
  return {
    ...pending,
    operation: {
      ...(pending.operation ?? {}),
      id: pending.operation?.id ?? pending.key,
      status: 'needs_attention',
      addedCount: pending.operation?.addedCount ?? 0,
      message:
        'This publish can no longer be checked. Look in your music service to see whether the playlist was created.',
    },
  };
}

export function definitiveRejection(status: number, previouslyUncertain: boolean): boolean {
  return (
    !previouslyUncertain &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 409 &&
    status !== 410
  );
}

export function readPlaylistOperation(value: unknown): PlaylistOperation | null {
  if (!value || typeof value !== 'object') return null;
  const operation = value as Record<string, unknown>;
  if (
    typeof operation.id !== 'string' ||
    !operation.id ||
    typeof operation.status !== 'string' ||
    !['processing', 'completed', 'failed', 'needs_attention'].includes(operation.status) ||
    typeof operation.addedCount !== 'number' ||
    !Number.isInteger(operation.addedCount) ||
    operation.addedCount < 0 ||
    ['playlistId', 'playlistUrl', 'message'].some(
      (key) => operation[key] != null && typeof operation[key] !== 'string',
    )
  )
    return null;

  return value as PlaylistOperation;
}

export function readPendingPublish(raw: string | null, scope: string): PendingPublish | null {
  if (!raw) return null;

  try {
    const value = JSON.parse(raw) as PendingPublish;
    if (
      value.scope !== scope ||
      typeof value.key !== 'string' ||
      !value.key ||
      typeof value.body !== 'string'
    )
      return null;
    const body = JSON.parse(value.body);
    if (
      typeof body.name !== 'string' ||
      !Array.isArray(body.trackIds) ||
      !body.trackIds.every((id: unknown) => typeof id === 'string')
    )
      return null;

    return {
      scope,
      key: value.key,
      body: value.body,
      operation: readPlaylistOperation(value.operation),
    };
  } catch {
    return null;
  }
}
