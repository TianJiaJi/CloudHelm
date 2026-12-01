import type { SubagentAgentRecord } from '@cloudhelm/contracts';

/** Live ledger states (running/needs_input/idle). The temporary monitor window
 * follows these states only; settled records stay in the conversation cards.
 * Kept separate from the card component so the store can share the predicate
 * without importing UI modules. */
const LIVE_STATUSES = new Set<SubagentAgentRecord['status']>(['running', 'needs_input', 'idle']);

export const subagentRecordIsLive = (record: SubagentAgentRecord): boolean => LIVE_STATUSES.has(record.status);
