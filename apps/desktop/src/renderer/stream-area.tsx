import { AgentActivity } from './agent-activity.js';
import { ConversationQueue } from './conversation-queue.js';
import { MessageEditor } from './message-editor.js';
import { draftFor, finishDraftRequest, useMessageDrafts } from './message-drafts.js';
import { holdDraftReferences } from './reference-drafts.js';
import { ThinkingPicker } from './thinking-picker.js';
import { useEffect, useRef, useState } from 'react';
import type { AppSnapshot, HostView, LocalScope, ModelChoice, SkillView, TaskView } from '@cloudhelm/contracts';
import { useUi } from './store.js';
import { ConversationTranscript } from './conversation-transcript.js';
import { ConversationActionsDock } from './conversation-actions-dock.js';
import { RequestBudgetCard } from './request-budget-card.js';
import { capture, Icon } from './ui-helpers.js';
import { copyText } from './clipboard.js';
import { openContextMenu, type ContextMenuEntry } from './context-menu.js';
import { ComposerFooter, ModelPicker, PermissionPicker } from './composer-controls.js';
import { ComposerAddMenu } from './composer-add-menu.js';
import styles from './ui.module.css';
import panelStyles from './agent-panel.module.css';
import composerStyles from './agent-composer.module.css';

type ModelOption = ModelChoice & { name: string; thinkingLevels?: import('@cloudhelm/contracts').ThinkingLevel[] };
type LocalAttachment = { token: string; scope: LocalScope };
const composerDrafts = new Map<string, { attachments: LocalAttachment[]; skills: SkillView[]; mcpIds?: string[]; queueMode?: 'steer' | 'followUp' }>();
useUi.subscribe((state, previous) => {
  if (!state.snapshot || state.snapshot === previous.snapshot) return;
  const live = new Set(state.snapshot.conversations.map((task) => task.id));
  for (const task of previous.snapshot?.conversations ?? []) if (!live.has(task.id)) composerDrafts.delete(task.id);
});

/** Reading surface and composer shared by the SSH rail, the Agent view and
 * the side-chat window. `draftKey` isolates a second composer for the same
 * host or conversation; `onConversationCreated` parks a freshly created
 * conversation in its window instead of stealing the main chat selection. */
export function StreamArea({ snapshot, host, conversation, report, openInput, hiddenInputs, visible, draftKey: draftKeyProp, onConversationCreated }: {
  snapshot: AppSnapshot; host?: HostView; conversation?: TaskView;
  report(error: string): void; openInput(id: string): void; hiddenInputs: string[]; visible: boolean;
  draftKey?: string; onConversationCreated?(conversationId: string): void;
}): React.JSX.Element {
  const [models, setModels] = useState<ModelOption[]>([]);
  const scroll = useRef<HTMLDivElement>(null);
  const scrollPinned = useRef(true);
  const positions = useRef(new Map<string, number>());
  const viewKey = conversation?.id ?? draftKeyProp ?? `draft:${host?.id ?? 'chat'}`;
  const latestReport = useRef(report);
  latestReport.current = report;
  const [awayFromLatest, setAwayFromLatest] = useState(false);
  const execution = conversation && snapshot.execution?.[conversation.id];
  const terminal = useUi((state) => {
    const sessions = Object.values(state.terminals).filter((item) => conversation && item.taskId === conversation.id);
    return sessions.find((item) => item.state === 'agent') ?? sessions.at(-1);
  });
  const running = !!conversation && ['running', 'waiting-review', 'waiting-user', 'recovering'].includes(conversation.status);
  const live = conversation && snapshot.textProgress?.[conversation.id];
  const activePlan = conversation?.plan?.find((step) => step.status === 'running');
  const activity = conversation?.status === 'running'
    ? live && !live.status ? '正在回复…' : activePlan?.title ?? (execution?.remote === 'running' ? '正在执行远端操作…' : '正在处理')
    : conversation?.status === 'waiting-review' && !snapshot.approvals.some((item) => item.taskId === conversation.id) ? '正在准备操作审批…' : undefined;
  useEffect(() => {
    let active = true;
    void window.cloudhelm.availableModels().then((items) => { if (active) setModels(items); })
      .catch((error: unknown) => { if (active) latestReport.current(String(error)); });
    return () => { active = false; };
  }, [snapshot.profile.provider, snapshot.profile.modelId, snapshot.profile.hasKey]);
  useEffect(() => {
    if (!visible || !scroll.current) return;
    const position = positions.current.get(viewKey);
    scrollPinned.current = position === undefined;
    setAwayFromLatest(!scrollPinned.current);
    scroll.current.scrollTop = position ?? scroll.current.scrollHeight;
  }, [visible, viewKey]);
  useEffect(() => {
    const element = scroll.current;
    if (!element || !visible) return;
    let frame = 0;
    const follow = (): void => {
      if (!scrollPinned.current || frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        const selection = window.getSelection();
        if (!element.clientHeight || !scrollPinned.current || selection && !selection.isCollapsed && element.contains(selection.anchorNode)) return;
        element.scrollTop = element.scrollHeight;
      });
    };
    const observer = new MutationObserver(follow);
    observer.observe(element, { childList: true, characterData: true, subtree: true });
    const resize = new ResizeObserver(follow);
    resize.observe(element);
    if (element.firstElementChild) resize.observe(element.firstElementChild);
    return () => { observer.disconnect(); resize.disconnect(); if (frame) window.cancelAnimationFrame(frame); };
  }, [viewKey, visible]);
  const queued = (snapshot.queuedInputs ?? []).filter((item) => item.taskId === conversation?.id);
  const agentActivity = conversation && snapshot.agentActivity?.[conversation.id];
  return <>
    <div className={panelStyles.scrollStage}>
    <div className={panelStyles.agentScroll} ref={scroll}
      onWheel={(event) => { if (event.deltaY < 0) scrollPinned.current = false; }}
      onTouchMove={() => { scrollPinned.current = false; }}
      onPointerMove={(event) => { if (event.buttons === 1) scrollPinned.current = false; }}
      onKeyDown={(event) => { if (['PageUp', 'Home', 'ArrowUp'].includes(event.key)) scrollPinned.current = false; }}
      onScroll={(event) => {
        const element = event.currentTarget;
        if (!visible || !element.clientHeight) return;
        const atBottom = element.scrollHeight - element.clientHeight - element.scrollTop < 48;
        if (atBottom) positions.current.delete(viewKey);
        else positions.current.set(viewKey, element.scrollTop);
        scrollPinned.current = atBottom; setAwayFromLatest(!atBottom);
      }}>
      <div className={panelStyles.readingColumn}>
      {!conversation && <div className={panelStyles.agentWelcome}><span className={panelStyles.welcomeIcon}><Icon name="sparkles" size={23} /></span>
        <small>CLOUDHELM AGENT</small><h2>{host ? '想在这台主机上做什么？' : '今天想完成什么？'}</h2>
        <p>{host ? '描述你的目标。Agent 会检查现状、执行操作，并在需要时请你确认。' : '规划部署、排查问题，或连接主机，让 Agent 协助你完成操作。'}</p>
        <div className={panelStyles.suggestions}><span>从一个想法开始</span>{(host ? ['检查这台服务器的磁盘占用', '帮我把这个服务装成 Docker 并启动'] : ['帮我梳理一个服务的部署步骤', '解释一下 SSH 密钥和密码登录的区别']).map((text) =>
          <button type="button" key={text} className={panelStyles.suggestion} onClick={() => useMessageDrafts.getState().set(`draft:${host?.id ?? 'chat'}`, { parts: [{ type: 'text', text }], caret: text.length })}><Icon name={host ? 'terminal' : 'chat'} size={14} />{text}<Icon name="chevron" size={11} /></button>)}</div>
      </div>}
      {conversation && <ConversationTranscript snapshot={snapshot} conversation={conversation} report={report} activity={activity} />}
      {conversation && <ConversationQueue key={`queue:${conversation.id}`} inputs={queued} report={report} />}
      {agentActivity?.runtimeLost && <p className={panelStyles.actionWarning} role="alert">模型运行通道已中断；未完成的操作结果仍以远端核验为准。</p>}
      {conversation && (terminal || agentActivity || conversation.budget || execution?.model === 'running') && <div className={panelStyles.threadUtilities} key={`utilities:${conversation.id}`}>
        {terminal && <button type="button" onClick={() => useUi.getState().openTerminal(terminal.id)}><Icon name="terminal" size={13} />打开 AI 专用终端</button>}
        {(agentActivity || conversation.budget || execution?.model === 'running') && <details>
          <summary><Icon name="chevron" size={12} />运行详情</summary>
          <RequestBudgetCard mode="details" task={conversation} execution={execution} report={report} />
          {(agentActivity || execution?.model === 'running') && <AgentActivity snapshot={snapshot} conversation={conversation} report={report} />}
        </details>}
      </div>}
      </div>
    </div>
    {awayFromLatest && <button type="button" className={panelStyles.jumpToLatest} onClick={() => {
      positions.current.delete(viewKey); scrollPinned.current = true; setAwayFromLatest(false);
      if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
    }}><Icon name="arrow" size={12} />回到最新</button>}
    </div>
    {conversation && <ConversationActionsDock key={conversation.id} snapshot={snapshot} host={host} conversation={conversation} running={running}
      report={report} hiddenInputs={hiddenInputs} openInput={openInput} />}
    <Composer key={`composer:${viewKey}`} draftKey={viewKey} onConversationCreated={onConversationCreated} execution={execution} hostId={host?.id ?? null} conversation={conversation} host={host} compaction={conversation ? snapshot.contextCompaction?.[conversation.id] : undefined} usage={conversation ? snapshot.contextUsage?.[conversation.id] : undefined} profile={snapshot.profile} models={models} report={report} />
  </>;
}

function Composer({ execution, hostId, host, usage, compaction, conversation, profile, models, report, draftKey, onConversationCreated }: {
  execution?: import('@cloudhelm/contracts').ExecutionView; hostId: string | null; host?: HostView; compaction?: 'running' | 'complete' | 'failed'; usage?: import('@cloudhelm/contracts').ContextUsageView; conversation?: TaskView; profile: AppSnapshot['profile']; models: ModelOption[]; report(error: string): void;
  draftKey: string; onConversationCreated?(conversationId: string): void;
}): React.JSX.Element {
  const draftState = useMessageDrafts((state) => state.drafts[draftKey]);
  const parts = draftState?.parts;
  const locked = !!draftState?.locked;
  const hasContent = !!parts?.some((part) => part.type === 'reference' || part.text.trim());
  const [preparing, setPreparing] = useState(false);
  const [compressing, setCompressing] = useState(false);
  const sendLock = useRef(false);
  const [attachments, setAttachments] = useState<LocalAttachment[]>(() => composerDrafts.get(draftKey)?.attachments ?? []);
  const [queueMode, setQueueMode] = useState<'steer' | 'followUp'>(() => composerDrafts.get(draftKey)?.queueMode ?? 'steer');
  const [skills, setSkills] = useState<SkillView[]>(() => composerDrafts.get(draftKey)?.skills ?? []);
  const [mcpIds, setMcpIds] = useState<string[] | undefined>(() => composerDrafts.get(draftKey)?.mcpIds);
  const queuing = execution?.model === 'running';
  const needsSeparateTurn = skills.length > 0;
  const canSend = hasContent && (!needsSeparateTurn || (!queuing && parts?.some((part) => part.type === 'text' && part.text.trim())));
  const [stopPending, setStopPending] = useState(false);
  const stopLock = useRef(false);
  const canStop = execution?.canStop ?? (!!conversation && ['running', 'waiting-review', 'waiting-user'].includes(conversation.status));
  const stopping = stopPending || execution?.stopping;
  async function stop(): Promise<void> {
    if (!conversation || stopLock.current || stopping) return;
    stopLock.current = true; setStopPending(true);
    try { await capture(() => window.cloudhelm.stopOperation(conversation.id), report); }
    finally { stopLock.current = false; setStopPending(false); }
  }
  const [busy, setBusy] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [model, setModel] = useState<ModelChoice>({ provider: conversation?.provider ?? profile.provider, modelId: conversation?.modelId ?? profile.modelId });
  const [draftThinking, setDraftThinking] = useState<import('@cloudhelm/contracts').ThinkingLevel>();
  const levels = models.find((item) => item.provider === model.provider && item.modelId === model.modelId)?.thinkingLevels ?? [];
  const draftLevel = draftThinking && levels.includes(draftThinking) ? draftThinking : levels[0] ?? 'off';
  const thinking = conversation?.thinking ?? (!conversation ? { levels, selected: draftLevel, effective: draftLevel, pending: false } : undefined);
  const currentRequest = useUi((state) => conversation ? state.currentRequests[conversation.id] : undefined);
  const waiting = conversation?.status === 'waiting-user';
  const legacy = !!conversation && (!conversation.session || conversation.hostIds.length > 1);
  const pendingModel = conversation?.status === 'running' && currentRequest && (currentRequest.model.provider !== model.provider || currentRequest.model.modelId !== model.modelId);
  useEffect(() => { composerDrafts.set(draftKey, { attachments, skills, mcpIds, queueMode }); }, [draftKey, attachments, skills, mcpIds, queueMode]);
  useEffect(() => { if (!conversation) setModel({ provider: profile.provider, modelId: profile.modelId }); }, [conversation, profile.provider, profile.modelId]);
  async function attach(kind: LocalScope['kind']): Promise<void> {
    await capture(async () => { const selected = await window.cloudhelm.selectLocalPath(kind); if (selected) setAttachments((items) => [...items, selected]); }, report);
  }
  async function chooseModel(value: string): Promise<void> {
    const selected = models.find((item) => `${item.provider}/${item.modelId}` === (value === '__reapply__' ? `${model.provider}/${model.modelId}` : value));
    if (!selected) return;
    setSwitching(true);
    await capture(async () => {
      if (conversation) await window.cloudhelm.setConversationModel(conversation.id, selected);
      setModel({ provider: selected.provider, modelId: selected.modelId });
    }, report);
    setSwitching(false);
  }
  async function send(): Promise<void> {
    if (!canSend || locked || draftFor(draftKey).locked || sendLock.current || busy || switching || legacy || waiting || stopping) return;
    sendLock.current = true; setBusy(true); setPreparing(true); setCompressing(false);
    const { parts, epoch, request: previousRequest } = draftFor(draftKey);
    const deliveryMode = queuing ? queueMode : undefined;
    const skillRefs = skills.map(({ id, version, digest }) => ({ id, version, digest }));
    const revision = JSON.stringify([parts, model, draftLevel, attachments, deliveryMode, skillRefs, mcpIds]);
    const request = previousRequest?.revision === revision ? previousRequest : { id: crypto.randomUUID(), revision };
    useMessageDrafts.getState().set(draftKey, { locked: true, request, compressing: false, compressingReference: undefined, preparationContext: undefined });
    try {
      const draftId = await holdDraftReferences(draftKey, { conversationId: conversation?.id, hostId }, parts, true);
      const result = await window.cloudhelm.sendStructured({ draftId, document: { requestId: request.id, parts, ...(skillRefs.length && { skills: skillRefs }) },
        conversationId: conversation?.id, hostId, model, thinkingLevel: levels.length ? draftLevel : undefined,
        localSelectionTokens: attachments.map((item) => item.token), queueMode: deliveryMode,
        ...(!conversation && mcpIds !== undefined ? { mcpConnectorIds: mcpIds } : {}) });
      useMessageDrafts.getState().clear(draftKey); composerDrafts.delete(draftKey); setAttachments([]); setSkills([]);
      if (onConversationCreated) {
        if (!conversation) onConversationCreated(result.conversationId);
        useUi.getState().setSnapshot(await window.cloudhelm.snapshot());
        return;
      }
      const current = useUi.getState();
      if ((current.selectedConversationId ?? `draft:${current.activeHostId ?? 'chat'}`) === draftKey) {
        current.setSnapshot(await window.cloudhelm.snapshot());
        if (!conversation) useUi.getState().selectConversation(result.conversationId);
      }
    } catch (cause) { report(cause instanceof Error ? cause.message : String(cause)); }
    finally { sendLock.current = false; setBusy(false); setPreparing(false); setCompressing(false); finishDraftRequest(draftKey, epoch, request.id); }
  }
  function attachmentMenuEntries(item: LocalAttachment): ContextMenuEntry[] {
    return [
      { id: 'copy-path', label: '复制完整路径', icon: 'copy', run: () => void copyText(item.scope.path) },
      { id: 'd1', separator: true },
      { id: 'remove', label: '移除附件', icon: 'close', danger: true,
        run: () => setAttachments((items) => items.filter((attachment) => attachment.token !== item.token)) }
    ];
  }
  return <div className={composerStyles.composerWrap}>
    {legacy && <p className={styles.notice}>此旧对话仅供查看，无法恢复模型上下文。请开始新对话。</p>}
    <form className={composerStyles.composer} onSubmit={(event) => { event.preventDefault(); void send(); }}>
      {!!attachments.length && <div className={composerStyles.attachments}>{attachments.map((item) => <span key={item.token}
        onContextMenu={(event) => openContextMenu(event, attachmentMenuEntries(item), '附件操作')}>
        <Icon name={item.scope.kind === 'directory' ? 'folder' : 'file'} size={12} />{item.scope.path.split(/[\\/]/u).at(-1)}<button type="button" aria-label={`移除 ${item.scope.path}`} onClick={() => setAttachments((items) => items.filter((attachment) => attachment.token !== item.token))}><Icon name="close" size={11} /></button></span>)}</div>}
      {!!skills.length && <div className={composerStyles.attachments} aria-label="本条消息的技能">{skills.map(({ id, description }) => <span key={id} title={description}>
        <Icon name="file" size={12} />{id}<button type="button" aria-label={`移除技能 ${id}`} disabled={busy || locked}
          onClick={() => setSkills((items) => items.filter((skill) => skill.id !== id))}><Icon name="close" size={11} /></button></span>)}</div>}
      {!conversation && mcpIds !== undefined && <div className={composerStyles.attachments} aria-label="新对话 MCP 范围"><span>
        <Icon name="server" size={12} />{mcpIds.length ? `手动选择 ${mcpIds.length} 个 MCP` : '不加载 MCP'}
        <button type="button" aria-label="恢复自动加载 MCP" disabled={busy || locked} onClick={() => setMcpIds(undefined)}><Icon name="close" size={11} /></button>
      </span></div>}
      {needsSeparateTurn && !canSend && <p className={styles.note}>{queuing ? '带扩展的消息请在当前轮结束后发送。' : '请描述要完成的任务。'}</p>}
      {queuing && <div className={composerStyles.delivery} role="group" aria-label="消息投递方式">
        {([['steer', '补充本轮', '在后端允许的时机投递，不会中断命令'], ['followUp', '排到下一轮', '当前轮结束后再投递']] as const).map(([mode, label, hint]) =>
          <button key={mode} type="button" title={hint} aria-pressed={queueMode === mode} disabled={busy || locked || legacy || waiting || !!stopping}
            onClick={() => setQueueMode(mode)}>{label}</button>)}
      </div>}
      <MessageEditor draftKey={draftKey} scope={{ conversationId: conversation?.id, hostId }} disabled={legacy || waiting || busy || locked} placeholder={waiting ? '请先回答上方问题，或停止本轮对话' : hostId ? '描述你的目标，或补充下一步…' : '问点什么…'} send={() => void send()} />
      {(preparing || locked) && !draftState?.discarding && <p className={styles.note} role="status">{(compressing || draftState?.compressing) ? '正在压缩超出上下文容量的内容…' : '正在准备发送…'} {draftState?.summaryRequests && `摘要请求 ${draftState.summaryRequests.used}/${draftState.summaryRequests.limit} `}<button type="button" onClick={() => { const id = draftFor(draftKey).request?.id; if (id) void capture(() => window.cloudhelm.cancelMessage(id), report); }}>取消发送</button></p>}
      <div className={composerStyles.composerTools}>
        <ComposerAddMenu disabled={legacy || waiting || busy || locked} skillsAllowed={!queuing} selected={skills} attach={attach}
          mcpIds={conversation ? conversation.mcpConnectorIds : mcpIds} chooseMcp={conversation ? undefined : setMcpIds}
          addSkill={(skill) => setSkills((items) => items.length >= 2 || items.some(({ id }) => id === skill.id) ? items : [...items, skill])} />
        <PermissionPicker host={host} conversation={conversation} legacy={legacy} report={report} />
        <div className={composerStyles.modelControls}>
        {models.length ? <ModelPicker models={models} selected={model} disabled={switching || legacy || busy || locked} conversation={!!conversation} choose={chooseModel} />
          : <button type="button" className={composerStyles.configureModel} onClick={() => useUi.getState().setSettingsOpen(true)}>配置模型</button>}
        <ThinkingPicker value={thinking} disabled={switching || legacy || busy || locked} report={report} choose={async (level) => {
          if (conversation) await window.cloudhelm.setConversationThinking(conversation.id, level);
          else setDraftThinking(level);
        }} />
        </div>
        {canStop || stopping ? <button type="button" className={composerStyles.stopButton} aria-label={stopping ? '正在停止' : '停止执行'}
          title="停止本会话 AI，并请求停止全部执行中的命令（含后台）" disabled={!!stopping} onClick={() => void stop()}><Icon name="stop" size={13} /></button> : null}
        <button type="submit" className={composerStyles.sendButton} aria-label={queuing ? queueMode === 'steer' ? '发送补充' : '发送并排队' : '发送消息'}
          title="Enter 发送 · Shift + Enter 换行" disabled={!canSend || locked || busy || switching || !models.length || legacy || waiting || !!stopping}><Icon name="arrow" size={16} /></button>
      </div>
    </form>
    {stopping && <p className={styles.note} role="status">正在发出停止请求，请等待远端状态确认。</p>}
    <ComposerFooter compaction={compaction} usage={locked ? draftState?.preparationContext ?? usage : usage} pendingModel={pendingModel ? model.modelId : undefined} />
  </div>;
}
