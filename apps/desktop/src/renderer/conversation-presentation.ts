import type { TextProgress } from '@cloudhelm/contracts';
import { jobNeedsAttention } from './execution-workspace-view.js';
import type { TimelineEntry } from './conversation-timeline.js';
import type { ConversationTurn } from './conversation-turns.js';

function needsAttention(entry: TimelineEntry): boolean {
  if (entry.kind === 'message') return entry.value.role === 'system';
  if (entry.kind !== 'operation') return false;
  const operation = entry.value;
  return jobNeedsAttention(operation) || operation.status === 'failed' || operation.status === 'unknown' && !operation.reconciledAt;
}

export function presentTurn(turn: ConversationTurn, approvals: ReadonlySet<string>, incoming?: TextProgress) {
  let saved = turn.answer;
  for (let index = turn.entries.length - 1; !saved && index >= 0; index--) {
    const entry = turn.entries[index];
    if (entry?.kind === 'message' && entry.value.role === 'agent' && entry.value.text.trim()) saved = entry;
  }
  const live = incoming && !turn.entries.some((entry) => entry.kind === 'message' && entry.value.streamId === incoming.id) ? incoming : undefined;
  // Split at the actual answer, not by operation status: extracting failures into
  // a trailing attention bucket moves earlier commands past their explanation.
  const answerIndex = !live && saved ? turn.entries.indexOf(saved) : turn.entries.length;
  const following: TimelineEntry[] = [], process: TimelineEntry[] = [];
  for (const [index, entry] of turn.entries.entries()) {
    if (entry.kind === 'clarification' && entry.value.status === 'pending') continue;
    if (!live && entry === saved) continue;
    if (entry.kind === 'operation') {
      const operation = entry.value;
      // The action dock owns the pending proposal; the turn retains other operation evidence.
      if (approvals.has(operation.id) && operation.status === 'proposed') continue;
    } else if (entry.kind === 'message') {
      if (!entry.value.text.trim() && !entry.value.reasoning?.text.trim()) continue;
    }
    (index > answerIndex ? following : process).push(entry);
  }
  return { answer: live ? undefined : saved, process, following, processNeedsAttention: process.some(needsAttention),
    responseId: live?.id ?? saved?.value.streamId ?? saved?.key,
    text: live?.text ?? saved?.value.text ?? '', streaming: !!live && !live.status,
    interrupted: live ? live.status === 'interrupted' : saved?.value.responseStatus === 'interrupted' };
}
