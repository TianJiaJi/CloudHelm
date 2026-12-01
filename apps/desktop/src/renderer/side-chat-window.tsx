import { useUi, type WorkspaceTab } from './store.js';
import { StreamArea } from './stream-area.js';
import type { AppSnapshot } from '@cloudhelm/contracts';

/** Temporary side conversation window: a full transcript and composer for one
 * conversation parked next to the main chat. Before the first message creates
 * the conversation the window hosts an isolated draft; afterwards it binds to
 * the created conversation without touching the main chat selection. */
export function SideChatWindow({ tab, snapshot, report, openInput, hiddenInputs, visible }: {
  tab: Extract<WorkspaceTab, { kind: 'side-chat' }>; snapshot: AppSnapshot;
  report(error: string): void; openInput(id: string): void; hiddenInputs: string[]; visible: boolean;
}): React.JSX.Element {
  const conversation = tab.conversationId ? snapshot.conversations.find((item) => item.id === tab.conversationId) : undefined;
  const host = tab.hostId ? snapshot.hosts.find((item) => item.id === tab.hostId) : undefined;
  return <StreamArea snapshot={snapshot} host={host} conversation={conversation} report={report} openInput={openInput}
    hiddenInputs={hiddenInputs} visible={visible} draftKey={tab.id}
    onConversationCreated={(conversationId) => useUi.getState().bindSideChat(tab.id, conversationId)} />;
}
