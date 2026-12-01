import { beforeEach, describe, expect, it } from 'vitest';
import type { AppSnapshot, SubagentAgentRecord, TaskView } from '@cloudhelm/contracts';
import { useUi } from '../../../apps/desktop/src/renderer/store.js';

function conversation(id: string, hostId: string | null, updatedAt: number): TaskView {
  return { id, goal: id, hostIds: hostId ? [hostId] : [], localScopes: [], status: 'running', modelId: 'test-model', provider: 'test', requestCount: 1, requestLimit: 100, createdAt: updatedAt, updatedAt };
}
function snapshot(): AppSnapshot {
  return { hosts: [], conversations: [conversation('a-old', 'a', 1), conversation('a-new', 'a', 4), conversation('b-chat', 'b', 3), conversation('free', null, 2)],
    terminals: [{ id: 'a-ssh', hostId: 'a', state: 'human' }, { id: 'b-ssh', hostId: 'b', state: 'human' }],
    messages: [], operations: [], inputs: [], approvals: [], profile: { provider: 'test', modelId: 'test-model', hasKey: true, hasJevKey: false } };
}
beforeEach(() => { useUi.setState(useUi.getInitialState(), true); useUi.getState().setSnapshot(snapshot()); });

describe('SSH workspace projection', () => {
  it.each([true, false])('projects a handed-back terminal without stealing background focus (foreground: %s)', (foreground) => {
    useUi.getState().applyEvent({ type: 'terminal-state', terminalId: 'old-agent', hostId: 'a', taskId: 'a-old', state: 'human' });
    useUi.getState().openTerminal('old-agent');
    useUi.getState().applyEvent({ type: 'terminal-data', terminalId: 'old-agent', data: 'original output' });
    if (!foreground) useUi.getState().openTerminal('b-ssh');
    useUi.getState().applyEvent({ type: 'terminal-state', terminalId: 'new-agent', hostId: 'a', taskId: 'a-old', state: 'agent' });
    useUi.getState().applyEvent({ type: 'terminal-replaced', previousTerminalId: 'old-agent', terminalId: 'new-agent' });
    expect(useUi.getState().activeTabId).toBe(foreground ? 'new-agent' : 'b-ssh');
    expect(useUi.getState().selectedConversationId).toBe(foreground ? 'a-old' : 'b-chat');
    expect(useUi.getState().terminals['old-agent']).toMatchObject({ state: 'human', replacementTerminalId: 'new-agent', buffer: 'original output' });
    expect(useUi.getState().terminals['new-agent']?.state).toBe('agent');
    expect(useUi.getState().tabs.map((item) => item.id)).toContain('old-agent');
  });
  it('keeps background AI sessions from changing the visible terminal or conversation', () => {
    useUi.getState().openTerminal('a-ssh');
    useUi.getState().applyEvent({ type: 'terminal-state', terminalId: 'b-agent', hostId: 'b', taskId: 'b-chat', state: 'agent' });
    expect(useUi.getState().activeTabId).toBe('a-ssh');
    expect(useUi.getState().selectedConversationId).toBe('a-new');
    expect(useUi.getState().tabs.map((tab) => tab.id)).toEqual(['a-ssh']);
    expect(useUi.getState().terminals['b-agent']?.taskId).toBe('b-chat');
  });
  it('follows the selected terminal host and remembers an explicitly selected older conversation', () => {
    useUi.getState().openTerminal('a-ssh');
    useUi.getState().selectConversation('a-old');
    useUi.getState().openTerminal('b-ssh');
    expect(useUi.getState().selectedConversationId).toBe('b-chat');
    useUi.getState().selectTab('a-ssh');
    expect(useUi.getState().activeHostId).toBe('a');
    expect(useUi.getState().selectedConversationId).toBe('a-old');
  });
  it('does not select a previous conversation when a fresh composer receives a snapshot', () => {
    useUi.getState().openTerminal('a-ssh');
    useUi.getState().newConversation('a');
    useUi.getState().setSnapshot(snapshot());
    expect(useUi.getState().selectedConversationId).toBeNull();
    expect(useUi.getState().activeTabId).toBe('a-ssh');
  });
  it('selects the owner conversation only when explicitly opening an AI terminal', () => {
    useUi.getState().applyEvent({ type: 'terminal-state', terminalId: 'agent-old', hostId: 'a', taskId: 'a-old', state: 'agent' });
    useUi.getState().openTerminal('agent-old');
    expect(useUi.getState().selectedConversationId).toBe('a-old');
    const next = snapshot(); next.terminals.push({ id: 'agent-old', hostId: 'a', taskId: 'a-old', state: 'agent' });
    useUi.getState().setSnapshot(next);
    expect(useUi.getState().selectedConversationId).toBe('a-old');
  });
  it('closes the actual terminal tab and projects the adjacent host instead of retaining stale context', () => {
    useUi.getState().openTerminal('a-ssh'); useUi.getState().openTerminal('b-ssh');
    useUi.getState().applyEvent({ type: 'terminal-state', terminalId: 'b-ssh', hostId: 'b', state: 'closed' });
    expect(useUi.getState().terminals['b-ssh']).toBeUndefined();
    expect(useUi.getState().activeTabId).toBe('a-ssh');
    expect(useUi.getState().selectedConversationId).toBe('a-new');
  });
  it('keeps pure chat separate from an authorized server conversation', () => {
    useUi.getState().openTerminal('a-ssh'); useUi.getState().newConversation(null);
    expect(useUi.getState().activeHostId).toBeNull();
    expect(useUi.getState().activeTabId).toBeNull();
    useUi.getState().setSnapshot(snapshot());
    expect(useUi.getState().selectedConversationId).toBeNull();
    useUi.getState().selectTab('a-ssh');
    expect(useUi.getState().selectedConversationId).toBe('a-new');
  });
  it('normalizes only pipe output for display, including split CRLF and mixed PTY on the same tab', () => {
    const terminalId = 'a-ssh';
    const chunks = ['文件系统\n', 'devtmpfs\r', '\n/dev\n\u001b[32m状态\u001b[0m\r进度\n'];
    for (const data of chunks) useUi.getState().applyEvent({ type: 'terminal-data', terminalId, data, mode: 'pipe' });
    useUi.getState().applyEvent({ type: 'terminal-data', terminalId, data: 'PTY\n列不重置' });
    useUi.getState().setSnapshot(snapshot());
    expect(useUi.getState().terminals[terminalId]?.buffer)
      .toBe('文件系统\r\ndevtmpfs\r\n/dev\r\n\u001b[32m状态\u001b[0m\r进度\r\nPTY\n列不重置');
  });
  it('tracks a monotonically increasing output position after the memory buffer is full', () => {
    useUi.getState().applyEvent({ type: 'terminal-data', terminalId: 'a-ssh', data: 'x'.repeat(100_000) });
    useUi.getState().applyEvent({ type: 'terminal-data', terminalId: 'a-ssh', data: 'new output' });
    expect(useUi.getState().terminals['a-ssh']?.buffer).toHaveLength(100_000);
    expect(useUi.getState().terminals['a-ssh']?.buffer.endsWith('new output')).toBe(true);
    expect(useUi.getState().terminals['a-ssh']?.offset).toBe(10);
    useUi.getState().setSnapshot(snapshot());
    expect(useUi.getState().terminals['a-ssh']?.offset).toBe(10);
  });
  it('deduplicates streamed messages when the same authoritative snapshot arrives', () => {
    const message = { taskId: 'a-new', role: 'agent' as const, text: 'ready', createdAt: 5 };
    useUi.getState().applyEvent({ type: 'task-message', ...message });
    const next = snapshot(); next.messages.push(message);
    useUi.getState().setSnapshot(next);
    useUi.getState().applyEvent({ type: 'task-message', ...message });
    expect(useUi.getState().snapshot?.messages).toHaveLength(1);
  });
  it('retains active sessions when a legacy snapshot omits terminal projections', () => {
    useUi.getState().openTerminal('a-ssh');
    const { terminals: _terminals, ...legacy } = snapshot();
    useUi.getState().setSnapshot(legacy as AppSnapshot);
    expect(useUi.getState().activeTabId).toBe('a-ssh');
    expect(useUi.getState().terminals['a-ssh']).toBeDefined();
  });
  it('closes report tabs and forgets a deleted conversation in the next snapshot', () => {
    useUi.getState().openReport('a-old');
    expect(useUi.getState().tabs.some((tab) => tab.kind === 'report')).toBe(true);
    const next = snapshot();
    next.conversations = next.conversations.filter((item) => item.id !== 'a-old');
    useUi.getState().setSnapshot(next);
    expect(useUi.getState().tabs.some((tab) => tab.kind === 'report')).toBe(false);
    expect(useUi.getState().selectedConversationId).not.toBe('a-old');
  });
});

describe('temporary auxiliary windows', () => {
  function subagent(agentId: string, status: SubagentAgentRecord['status']): SubagentAgentRecord {
    return { agentId, taskId: 'a-new', briefing: '调研', targetHostId: 'a', kind: 'research', status, createdAt: 1 };
  }
  it('opens a report as an auxiliary window without stealing the main chat selection', () => {
    useUi.setState({ layoutMode: 'agent' });
    useUi.getState().selectConversation('b-chat');
    useUi.getState().openReport('a-old');
    expect(useUi.getState().activeAuxTabId).toBe('report:a-old');
    expect(useUi.getState().activeTabId).toBeNull();
    expect(useUi.getState().selectedConversationId).toBe('b-chat');
    expect(useUi.getState().activeHostId).toBe('b');
  });
  it('parks a side conversation window and binds it after the first message creates the conversation', () => {
    useUi.setState({ layoutMode: 'agent' });
    useUi.getState().selectConversation('b-chat');
    useUi.getState().openSideChat('a-old');
    expect(useUi.getState().tabs.find((tab) => tab.kind === 'side-chat')).toMatchObject({ conversationId: 'a-old' });
    expect(useUi.getState().activeAuxTabId).toBe('side:a-old');
    expect(useUi.getState().selectedConversationId).toBe('b-chat');
    useUi.getState().openSideChat(null);
    const draft = useUi.getState().tabs.filter((tab) => tab.kind === 'side-chat').at(-1);
    expect(draft).toMatchObject({ conversationId: null });
    useUi.getState().bindSideChat(draft!.id, 'a-new');
    expect(useUi.getState().tabs.find((tab) => tab.id === draft!.id)).toMatchObject({ conversationId: 'a-new' });
  });
  it('keeps an auxiliary window selected while a middle file editor is active', () => {
    useUi.setState({ layoutMode: 'agent' });
    useUi.getState().openSideChat('a-old');
    useUi.getState().openFileEditor('a', { id: 'file-1', path: '/etc/hosts', text: '', writable: false });
    expect(useUi.getState().activeTabId).toBe('editor:file-1');
    expect(useUi.getState().activeAuxTabId).toBe('side:a-old');
    useUi.getState().closeTab('editor:file-1');
    expect(useUi.getState().activeAuxTabId).toBe('side:a-old');
    useUi.getState().closeTab('side:a-old');
    expect(useUi.getState().activeAuxTabId).toBeNull();
  });
  it('drops a side conversation window when its conversation disappears', () => {
    useUi.getState().openSideChat('a-old');
    const next = snapshot();
    next.conversations = next.conversations.filter((item) => item.id !== 'a-old');
    useUi.getState().setSnapshot(next);
    expect(useUi.getState().tabs.some((tab) => tab.kind === 'side-chat')).toBe(false);
  });
  it('pops the subagent monitor in with a fresh live subagent and closes it when none is left', () => {
    useUi.setState({ layoutMode: 'agent' });
    useUi.getState().selectConversation('b-chat');
    const running = snapshot();
    running.subagentAgents = [subagent('sa-1', 'running')];
    useUi.getState().setSnapshot(running);
    expect(useUi.getState().tabs.some((tab) => tab.kind === 'subagents')).toBe(true);
    expect(useUi.getState().activeAuxTabId).toBe('aux-subagents');
    const settled = snapshot();
    settled.subagentAgents = [subagent('sa-1', 'done')];
    useUi.getState().setSnapshot(settled);
    expect(useUi.getState().tabs.some((tab) => tab.kind === 'subagents')).toBe(false);
    expect(useUi.getState().selectedConversationId).toBe('b-chat');
  });
  it('keeps a manually closed monitor closed until a new subagent appears', () => {
    useUi.setState({ layoutMode: 'agent' });
    const running = snapshot();
    running.subagentAgents = [subagent('sa-1', 'running')];
    useUi.getState().setSnapshot(running);
    useUi.getState().closeTab('aux-subagents');
    useUi.getState().setSnapshot(structuredClone(running));
    expect(useUi.getState().tabs.some((tab) => tab.kind === 'subagents')).toBe(false);
    const spawned = structuredClone(running);
    spawned.subagentAgents = [...running.subagentAgents!, subagent('sa-2', 'running')];
    useUi.getState().setSnapshot(spawned);
    expect(useUi.getState().tabs.some((tab) => tab.kind === 'subagents')).toBe(true);
  });
});

describe('incremental progress application', () => {
  it('applies streaming reasoning and text without waiting for snapshots', () => {
    const reasoning = { id: 'r1', createdAt: 1, model: { provider: 'test', modelId: 'test-model' },
      reasoning: { text: '思考中', status: 'streaming' as const, kind: 'thinking' as const } };
    useUi.getState().applyEvent({ type: 'reasoning-progress', taskId: 'a-new', value: reasoning });
    expect(useUi.getState().snapshot?.reasoningProgress?.['a-new']).toEqual(reasoning);
    const text = { id: 't1', createdAt: 2, model: { provider: 'test', modelId: 'test-model' }, text: '部分答案' };
    useUi.getState().applyEvent({ type: 'text-progress', taskId: 'a-new', value: text });
    expect(useUi.getState().snapshot?.textProgress?.['a-new']).toEqual(text);
    useUi.getState().applyEvent({ type: 'reasoning-progress', taskId: 'a-new', value: null });
    useUi.getState().applyEvent({ type: 'text-progress', taskId: 'a-new', value: null });
    expect(useUi.getState().snapshot?.reasoningProgress).toEqual({});
    expect(useUi.getState().snapshot?.textProgress).toEqual({});
  });
  it('applies context usage incrementally', () => {
    const usage = { model: { provider: 'test', modelId: 'test-model' }, request: 1,
      usedTokens: 10, contextWindow: 1000, source: 'provider' as const, updatedAt: 3 };
    useUi.getState().applyEvent({ type: 'context-usage', taskId: 'a-new', value: usage });
    expect(useUi.getState().snapshot?.contextUsage?.['a-new']).toEqual(usage);
  });
  it('updates a streamed message in place by entry id instead of duplicating it', () => {
    useUi.getState().applyEvent({ type: 'task-message', taskId: 'a-new', entryId: 'entry-1', role: 'agent', text: '部分', createdAt: 5 });
    useUi.getState().applyEvent({ type: 'task-message', taskId: 'a-new', entryId: 'entry-1', role: 'agent', text: '完整答案', createdAt: 5 });
    const messages = useUi.getState().snapshot?.messages ?? [];
    expect(messages).toHaveLength(1);
    expect(messages[0]?.text).toBe('完整答案');
  });
});
