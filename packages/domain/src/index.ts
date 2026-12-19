// Pure, side-effect-free exam domain logic. No I/O, no clock, no randomness.
export { stableStringify, sha256Hex } from './hash';
export {
  allocate,
  reallocate,
  InsufficientCapacityError,
  type AllocCandidate,
  type AllocSeat,
  type Assignment,
} from './allocation';
export { scoreSheet, type AnswerKeyEntry } from './scoring';
export {
  computeNormalisation,
  normalise,
  round2,
  type ShiftStats,
  type NormalisationParams,
} from './normalisation';
export { rankMerit, selectCandidates } from './merit';
export { explainKeyChange } from './explain';
