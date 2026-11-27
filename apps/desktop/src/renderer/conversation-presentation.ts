import type { TextProgress } from '@cloudhelm/contracts';
import { jobNeedsAttention } from './execution-workspace-view.js';
import type { TimelineEntry } from './conversation-timeline.js';
import type { ConversationTurn } from './conversation-turns.js';

export function presentTurn(turn: ConversationTurn, approvals: ReadonlySet<string>, incoming?: TextProgress) {
  let saved = turn.answer;
  for (let index = turn.entries.length - 1; !saved && index >= 0; index--) {
    const entry = turn.entries[index];
    if (entry?.kind === 'message' && entry.value.role === 'agent' && entry.value.text.trim()) saved = entry;
  }
  const live = incoming && !turn.entries.some((entry) => entry.kind === 'message' && entry.value.streamId === incoming.id) ? incoming : undefined;
  const attention: TimelineEntry[] = [], process: TimelineEntry[] = [];
  for (const entry of turn.entries) {
    if (entry.kind === 'clarification' && entry.value.status === 'pending') continue;
    if (!live && entry === saved) continue;
    if (entry.kind === 'operation') {
      const operation = entry.value;
      // The action dock owns the pending proposal; the turn retains other operation evidence.
      if (approvals.has(operation.id) && operation.status === 'proposed') continue;
      if (jobNeedsAttention(operation) || operation.status === 'failed' || operation.status === 'unknown' && !operation.reconciledAt) {
        attention.push(entry); continue;
      }
    } else if (entry.kind === 'message') {
      if (entry.value.role === 'system') { attention.push(entry); continue; }
      if (!entry.value.text.trim() && !entry.value.reasoning?.text.trim()) continue;
    }
    process.push(entry);
  }
  return { answer: live ? undefined : saved, process, attention, responseId: live?.id ?? saved?.value.streamId ?? saved?.key,
    text: live?.text ?? saved?.value.text ?? '', streaming: !!live && !live.status,
    interrupted: live ? live.status === 'interrupted' : saved?.value.responseStatus === 'interrupted' };
}
