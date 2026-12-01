import type { SubagentAgentRecord } from '@cloudhelm/contracts';
import type { ConversationTurn } from './conversation-turns.js';

export interface SubagentTurnAssignment {
  /** Settled records anchored to the turn during which the agent started, by turn key. */
  byTurn: Map<string, SubagentAgentRecord[]>;
  /** Settled records older than every turn anchor; rendered at the tail. */
  unmatched: SubagentAgentRecord[];
}

/** Anchor settled subagent cards to the conversation turn in which the agent
 * started: windows are [turn start, next turn start), so a record created
 * between a turn's reply and the next user message still belongs to that
 * turn. Turns without any timestamp anchor are skipped; records older than
 * every anchor fall back to the tail. Pure projection — the ledger stays the
 * single authority for status and receipts. */
export function assignSubagentRecordsToTurns(turns: ConversationTurn[], records: SubagentAgentRecord[]): SubagentTurnAssignment {
  const starts = turns.map((turn) => turn.input?.value.createdAt ?? turn.entries[0]?.value.createdAt);
  const byTurn = new Map<string, SubagentAgentRecord[]>();
  const unmatched: SubagentAgentRecord[] = [];
  for (const record of [...records].sort((left, right) => left.createdAt - right.createdAt)) {
    let target: ConversationTurn | undefined;
    for (let index = 0; index < turns.length; index++) {
      const start = starts[index];
      if (start !== undefined && record.createdAt >= start) target = turns[index];
    }
    if (!target) { unmatched.push(record); continue; }
    const anchored = byTurn.get(target.key);
    if (anchored) anchored.push(record);
    else byTurn.set(target.key, [record]);
  }
  return { byTurn, unmatched };
}
