import type { ApplicationConfirmed, PhotoUpdated, SeatAssigned } from '@ph/contracts';
import type { HandlerSpec } from '@ph/platform';
import { applyConfirmed, applyPhoto, applySeat } from './core';

/**
 * The candidate projection. Each handler locks the candidate's row, so events about one
 * candidate apply one at a time; version checks make the order they arrive in irrelevant.
 */
export const handlers = {
  /** Name and first photo. A newer photo that arrived first is kept. */
  ApplicationConfirmed: async (e, tx) => {
    const p = e.payload as ApplicationConfirmed;
    await applyConfirmed(tx, p, e.occurredAt);
  },

  /** Newer photo only. A candidate holding a card gets it revoked and one urgent reissue. */
  PhotoUpdated: async (e, tx) => {
    await applyPhoto(tx, e.payload as PhotoUpdated, e.id);
  },

  /** Newer seat only (stale assignments are ignored). A card holder gets a revoke and one urgent reissue. */
  SeatAssigned: async (e, tx) => {
    await applySeat(tx, e.payload as SeatAssigned, e.id);
  },
} satisfies Record<string, HandlerSpec>;
