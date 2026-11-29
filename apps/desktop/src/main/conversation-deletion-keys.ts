import type { AppSnapshot, OperationView, TerminalViewState } from '@cloudhelm/contracts';

/** Log keys and message reference ids a conversation deletion may drop.
 * Keys still referenced by other tasks or terminals, and references shared
 * with other conversations, are kept out. */
export function conversationDeletionKeys(id: string, operations: OperationView[], terminals: TerminalViewState[],
  messages: AppSnapshot['messages']): { logKeys: string[]; referenceIds: string[] } {
  const logKeys = new Set<string>();
  for (const operation of operations) {
    if (operation.taskId !== id) continue;
    logKeys.add(`operation:${operation.id}`);
    if (operation.logRef) logKeys.add(operation.logRef);
  }
  for (const terminal of terminals) if (terminal.taskId === id) logKeys.add(terminal.id);
  for (const operation of operations) if (operation.taskId !== id && operation.logRef) logKeys.delete(operation.logRef);
  for (const terminal of terminals) if (terminal.taskId !== id) logKeys.delete(terminal.id);
  const owned = new Set<string>(), shared = new Set<string>();
  for (const message of messages) for (const part of message.document?.parts ?? []) {
    if (part.type === 'reference') (message.taskId === id ? owned : shared).add(part.reference.id);
  }
  return { logKeys: [...logKeys], referenceIds: [...owned].filter((key) => !shared.has(key)) };
}
