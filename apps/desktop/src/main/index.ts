import { ReferenceStore } from './reference-store.js';
import { isBundledSkill, listSkills, setSkillEnabled } from './skill-settings.js';
import { decideSkillDraft, listSkillDrafts, stageSkillDraft } from './skill-drafts.js';
import { registerSkillImportIpc } from './skill-import-ipc.js';
import { registerMcpSettingsIpc } from './mcp-settings.js';
import { agentMcpEnabled, registerAgentMcpSettingsIpc } from './agent-mcp-settings.js';
import { subagentResourceSnapshot } from './subagent-resources.js';
import { acquireProfileLock } from './profile-instance.js';
import { resumeConversationCleanup } from './conversation-cleanup.js';
import { DiagnosticLogger, diagnosticSettings } from './diagnostic-logger.js';
import { DebugReplay } from './debug-replay.js';
import { DebugDiagnostics } from './debug-diagnostics.js';
import { join } from 'node:path';
import { realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, Notification, shell } from 'electron';
import { BashAnalyzer, SqliteStore, listModelProviders } from '@cloudhelm/adapters';
import type { AppEvent, DesktopAPI, HostDraft, LocalScope } from '@cloudhelm/contracts';
import { operationNeedsVerification } from '@cloudhelm/contracts';
import { registerRecoveryIpc } from './recovery-ipc.js';
import { AppState } from './app-state.js';
import { registerHostSafetyIpc } from './host-safety-ipc.js';
import { registerConversationIpc } from './conversation-ipc.js';
import { HostConnectionAttempts } from './host-connection-attempts.js';
import { RuntimeBridge } from './runtime-bridge.js';
import { HostConnectionTester } from './host-connection-test.js';
import { registerManualSftpIpc } from './manual-sftp-ipc.js';
import { registerManualFileIpc } from './manual-file-ipc.js';
import { AppShutdown } from './app-shutdown.js';
import { applicationTestWindowPolicy, silenceTestDialogs } from './test-window-policy.js';
import { appearanceSettings, saveAppearanceSettings, windowBackgroundColor, layoutSettings, saveLayoutSettings, windowTitleBarOverlay } from './ui-settings.js';
import { RequestBudgetError, type DiagnosticEvent } from '@cloudhelm/core';

const testWindow = (() => {
  try { return applicationTestWindowPolicy(process.env, app); }
  catch { console.error('CloudHelm test window configuration rejected'); process.exit(1); }
})();
if (testWindow.hidden) silenceTestDialogs(dialog);

if (process.env.CLOUDHELM_USER_DATA) app.setPath('userData', process.env.CLOUDHELM_USER_DATA);

let window: BrowserWindow | null = null;
let windowsReady = false;
const ownsProfile = acquireProfileLock(app, () => {
  if (testWindow.hidden || !windowsReady || shutdown.isClosed) return;
  if (!window || window.isDestroyed()) createWindow();
  if (window?.isMinimized()) window.restore();
  window?.focus();
});
let store: SqliteStore;
let state: AppState;
let runtime: RuntimeBridge;
let references: ReferenceStore;
const untrustedFingerprints = new Map<string, string>();
const connecting = new HostConnectionAttempts();
const selectedLocalPaths = new Map<string, LocalScope>();

function takeLocalSelections(tokens: string[]): LocalScope[] {
  if (!Array.isArray(tokens) || tokens.length > 20
    || tokens.some((token) => typeof token !== 'string' || !selectedLocalPaths.has(token))) {
    throw new Error('Local files must be selected with the system file picker');
  }
  const scopes = tokens.map((token) => selectedLocalPaths.get(token)!);
  for (const token of tokens) selectedLocalPaths.delete(token);
  return scopes;
}

function restoreLocalSelections(tokens: string[], scopes: LocalScope[]): void {
  tokens.forEach((token, index) => selectedLocalPaths.set(token, scopes[index]!));
}

let debugReplay: DebugReplay | undefined;
const debugDiagnostics = new DebugDiagnostics(process.env.CLOUDHELM_UNREVIEWED === '1' ? 'unreviewed-launch' : 'enforced');

function skillTaskExists(taskId: string): boolean {
  try { state.getTask(taskId); return true; } catch { return false; }
}

function publish(event: AppEvent): void {
  debugReplay?.event(event);
  if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('cloudhelm:event', event);
}

/** Push the enabled MCP/skill snapshot to the worker (v1.5 P8). Non-fatal by
 *  design: a failed push leaves already-spawned subagents on the previous
 *  snapshot, and the next settings change or startup re-pushes. */
async function pushSubagentResources(): Promise<void> {
  if (!runtime || !store) return;
  try { await runtime.call({ method: 'update-subagent-resources', snapshot: subagentResourceSnapshot(store), mainAgentMcp: agentMcpEnabled(store) }); }
  catch { /* 推送失败不阻塞设置变更：下次变更或启动时会重新推送 */ }
}

async function connectHost(hostId: string): Promise<void> {
  if (state.getHost(hostId).status === 'connected') return;
  return connecting.run(hostId, (signal) => connectOnce(hostId, signal));
}

async function connectOnce(hostId: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const host = state.runtimeHost(hostId);
  const jumpHostId = host.connection?.proxy?.enabled ? undefined : host.jumpHostId;
  if (jumpHostId) {
    const jumpHost = state.getHost(jumpHostId);
    if (jumpHost.jumpHostId) throw new Error('Only one jump host is supported');
    if (jumpHost.status !== 'connected') await connectHost(jumpHost.id);
  }
  signal.throwIfAborted();
  const jump = jumpHostId ? state.runtimeHost(jumpHostId) : undefined;
  state.updateHost(hostId, { status: 'connecting' });
  try {
    await runtime.call({ method: 'connect', host, jump, riskBindings: state.hostRiskBindings() });
    signal.throwIfAborted();
    untrustedFingerprints.delete(hostId);
  } catch (error) {
    if (signal.aborted) throw new Error('SSH 连接已取消');
    if (error && typeof error === 'object' && 'hostFingerprint' in error && typeof error.hostFingerprint === 'string') {
      untrustedFingerprints.set(hostId, error.hostFingerprint);
      state.updateHost(hostId, { status: 'changed-key' });
      throw new Error(`Verify SSH host key for ${hostId}: ${error.hostFingerprint}`);
    }
    throw error;
  }
}

function registerIpc(): void {
  ipcMain.handle('cloudhelm:debug-diagnostics', (event, action: Parameters<DesktopAPI['debugDiagnostics']>[0]) => {
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      throw new Error('无效的诊断接收方');
    return debugDiagnostics.control(action);
  });
  ipcMain.handle('cloudhelm:debug-replay', (event, action: Parameters<DesktopAPI['debugReplay']>[0]) => {
    if (!debugReplay || !window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      throw new Error('无效的调试日志接收方');
    return debugReplay.control(action);
  });
  const hostTester = new HostConnectionTester(state, (host, jump) => runtime.call({ method: 'test-host', host, jump }));
  ipcMain.handle('cloudhelm:test-host', (_event, input: Parameters<DesktopAPI['testHostConnection']>[0]) => hostTester.test(input));
  const conversation = registerConversationIpc({ store, references, sessionRoot: join(app.getPath('userData'), 'pi-sessions'), state, runtime, connectHost, takeSelections: takeLocalSelections, restoreSelections: restoreLocalSelections });
  registerRecoveryIpc(state, runtime, conversation.resumeTask);
  ipcMain.handle('cloudhelm:snapshot', () => state.snapshot());
  ipcMain.handle('cloudhelm:app-version', () => app.getVersion());
  ipcMain.handle('cloudhelm:add-host', (_event, host: HostDraft, credentials?: Parameters<DesktopAPI['addHost']>[1]) => state.addHost(host, credentials));
  ipcMain.handle('cloudhelm:edit-host', (_event, hostId: string, host: HostDraft, newSecret?: string, credentials?: Parameters<DesktopAPI['editHost']>[3]) => state.editHost(hostId, host, newSecret, credentials));
  ipcMain.handle('cloudhelm:host-credential-presence', (_event, hostId: string) => state.hostCredentialPresence(hostId));
  ipcMain.handle('cloudhelm:set-host-secret', (_event, hostId: string, secret: string) => {
    state.getHost(hostId);
    state.saveSecret(`host:${hostId}`, secret);
  });
  registerHostSafetyIpc(state, runtime);
  registerManualSftpIpc(() => window, state, runtime);
  registerManualFileIpc(() => window, state, runtime);
  ipcMain.handle('cloudhelm:save-profile', (_event, profile: Parameters<DesktopAPI['saveModelProfile']>[0]) => state.saveProfile(profile));
  ipcMain.handle('cloudhelm:save-review-settings', async (_event, settings: Parameters<DesktopAPI['saveReviewSettings']>[0]) => {
    state.saveReviewSettings(settings);
    const tasks = state.snapshot().conversations;
    try {
      await runtime.call({ method: 'set-review-key', jevKey: state.reviewKey() });
      for (const task of tasks) {
        if (!await runtime.call<boolean>({ method: 'has-task', taskId: task.id })) continue;
        await runtime.call({ method: 'set-review-profile', taskId: task.id,
          reviewer: state.runtimeReviewerForLiveTask(task) });
      }
    } catch (error) {
      // Persistence succeeded but a live worker may still have the old reviewer.
      // Stop active turns; the next user turn resynchronizes before tool use.
      await Promise.allSettled(tasks.map((task) => runtime.call({ method: 'pause-task', taskId: task.id })));
      throw error;
    }
  });
  registerMcpSettingsIpc(store, () => { void pushSubagentResources(); }, (event) => debugDiagnostics.write(event));
  registerAgentMcpSettingsIpc(store, () => { void pushSubagentResources(); });
  // v1.5 P10: settings-driven subagent model. Saving persists the selection
  // with its own credentialRevision snapshot, then pushes the resolved
  // override to live tasks (absent profile = inherit the conversation model).
  // A failed live push pauses tasks so future spawns never run on a stale
  // model silently, mirroring the reviewer settings failure policy.
  ipcMain.handle('cloudhelm:save-subagent-model', async (_event, selection: Parameters<DesktopAPI['saveSubagentModel']>[0]) => {
    state.saveSubagentModel(selection ?? null);
    const configured = state.subagentModelSelection() ? state.subagentRuntimeProfile({ provider: '', modelId: '', apiKey: '' }) : undefined;
    const tasks = state.snapshot().conversations;
    try {
      for (const task of tasks) {
        if (!await runtime.call<boolean>({ method: 'has-task', taskId: task.id })) continue;
        await runtime.call({ method: 'set-subagent-model', taskId: task.id, ...(configured ? { profile: configured } : {}) });
      }
    } catch (error) {
      await Promise.allSettled(tasks.map((task) => runtime.call({ method: 'pause-task', taskId: task.id })));
      throw error;
    }
  });
  ipcMain.handle('cloudhelm:stop-subagent', (_event, taskId: string, id: string) => {
    if (typeof taskId !== 'string' || typeof id !== 'string') return;
    // v1.5 local agents carry the sa- prefix and route to the ledger kill path.
    if (!id.startsWith('sa-')) return;
    if (!state.subagentAgentLive(taskId, id)) return;
    return runtime.call({ method: 'kill-subagent', taskId, agentId: id });
  });
  ipcMain.handle('cloudhelm:answer-subagent', (_event, taskId: string, agentId: string, answer: string) => {
    if (typeof taskId !== 'string' || typeof agentId !== 'string' || typeof answer !== 'string'
      || !state.subagentAgentNeedsInput(taskId, agentId)) throw new Error('该子代理当前没有待回答的问题');
    return runtime.call({ method: 'answer-subagent', taskId, answer: { agentId, answer } });
  });
  registerSkillImportIpc(() => window, store, () => { publish({ type: 'skill-library-changed' }); void pushSubagentResources(); });
  ipcMain.handle('cloudhelm:list-skills', () => listSkills(store));
  ipcMain.handle('cloudhelm:list-skill-drafts', () => listSkillDrafts(store, skillTaskExists));
  ipcMain.handle('cloudhelm:decide-skill-draft', (_event, input: unknown) => {
    decideSkillDraft(store, input, skillTaskExists);
    publish({ type: 'skill-library-changed' });
    void pushSubagentResources();
  });
  ipcMain.handle('cloudhelm:set-skill-enabled', (_event, selection: unknown, enabled: unknown) => {
    setSkillEnabled(store, selection, enabled);
    publish({ type: 'skill-library-changed' });
    void pushSubagentResources();
  });
  ipcMain.handle('cloudhelm:shortcuts', () => state.shortcuts());
  ipcMain.handle('cloudhelm:save-shortcuts', (_event, settings: Parameters<DesktopAPI['saveShortcuts']>[0]) => state.saveShortcuts(settings));
  ipcMain.handle('cloudhelm:appearance-settings', () => appearanceSettings(store));
  ipcMain.handle('cloudhelm:save-appearance-settings', (_event, settings: Parameters<DesktopAPI['saveAppearanceSettings']>[0]) => {
    saveAppearanceSettings(store, settings);
    updateWindowAppearance();
  });
  // The renderer preload reads this synchronously before first paint to avoid a theme flash.
  ipcMain.on('cloudhelm:initial-appearance', (event) => { event.returnValue = appearanceSettings(store); });
  ipcMain.handle('cloudhelm:layout-settings', () => layoutSettings(store));
  ipcMain.handle('cloudhelm:save-layout-settings', (_event, settings: Parameters<DesktopAPI['saveLayoutSettings']>[0]) => saveLayoutSettings(store, settings));
  // Same synchronous bootstrap as the theme: the renderer knows its layout before first paint.
  ipcMain.on('cloudhelm:initial-layout', (event) => { event.returnValue = layoutSettings(store); });
  // 免审模式开关：renderer 在首帧前同步读取，用于置灰安全控件。
  ipcMain.on('cloudhelm:initial-unreviewed', (event) => {
    event.returnValue = process.env.CLOUDHELM_UNREVIEWED === '1';
  });
  ipcMain.handle('cloudhelm:outbound-limit', () => state.outboundLimit());
  ipcMain.handle('cloudhelm:save-outbound-limit', (_event, cap: number | null) => state.saveOutboundLimit(cap));
  ipcMain.handle('cloudhelm:read-clipboard', () => clipboard.readText());
  ipcMain.handle('cloudhelm:write-clipboard', (_event, text: string) => {
    if (typeof text !== 'string' || text.length > 200_000) throw new Error('Invalid clipboard content');
    clipboard.writeText(text);
  });
  ipcMain.handle('cloudhelm:test-model', async (_event, profile: Parameters<DesktopAPI['testModelConnection']>[0]) => {
    const prepared = state.testProfile(profile);
    // A connection test is one real billed request; it shares the global
    // outbound ledger and is refused, not deferred, at the hard limit.
    try { state.reserveConnectionTest(); } catch (error) {
      if (error instanceof RequestBudgetError && error.code === 'outbound-limit-exhausted')
        throw new Error('模型出站请求已达上限：本次连接测试未发送。请在模型设置的出站限制中提高上限。');
      throw error;
    }
    return runtime.call({ method: 'test-model', profile: prepared });
  });
  ipcMain.handle('cloudhelm:available-models', () => state.availableModels());
  ipcMain.handle('cloudhelm:disconnect-host', async (_event, hostId: string) => {
    state.getHost(hostId); connecting.cancel(hostId); await runtime.call({ method: 'disconnect', hostId }); state.updateHost(hostId, { status: 'disconnected' });
  });
  ipcMain.handle('cloudhelm:delete-host', async (_event, hostId: string) => {
    state.getHost(hostId); connecting.cancel(hostId); await runtime.call({ method: 'disconnect', hostId }); state.archiveHost(hostId);
  });
  ipcMain.handle('cloudhelm:list-model-providers', () => listModelProviders());
  ipcMain.handle('cloudhelm:model-provider-settings', (_event, providerId: string) => state.modelProviderSettings(providerId));
  ipcMain.handle('cloudhelm:connect-host', (_event, hostId: string) => connectHost(hostId));
  ipcMain.handle('cloudhelm:trust-host-key', async (_event, hostId: string, fingerprint: string) => {
    if (untrustedFingerprints.get(hostId) !== fingerprint) throw new Error('Fingerprint is no longer pending');
    state.updateHost(hostId, { fingerprint });
    await connectHost(hostId);
  });
  ipcMain.handle('cloudhelm:open-terminal', (_event, hostId: string) => {
    state.getHost(hostId);
    return runtime.call<string>({ method: 'open-terminal', hostId });
  });
  ipcMain.handle('cloudhelm:close-terminal', (_event, terminalId: string) => runtime.call({ method: 'close-terminal', terminalId }));
  ipcMain.handle('cloudhelm:select-private-key', async () => {
    // Selecting an SSH credential does not grant the Agent local file access.
    const options: Electron.OpenDialogOptions = { title: '选择 SSH 私钥', buttonLabel: '使用此私钥',
      defaultPath: join(app.getPath('home'), '.ssh'), properties: ['openFile', 'showHiddenFiles', 'dontAddToRecent'] };
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  ipcMain.handle('cloudhelm:select-local-path', async (_event, kind: LocalScope['kind']) => {
    if (kind !== 'file' && kind !== 'directory') throw new Error('Invalid local selection type');
    const options: Electron.OpenDialogOptions = { properties: [kind === 'file' ? 'openFile' : 'openDirectory'] };
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) return null;
    const scope: LocalScope = { path: await realpath(result.filePaths[0]), kind };
    const token = randomUUID();
    selectedLocalPaths.set(token, scope);
    return { token, scope };
  });
  ipcMain.handle('cloudhelm:terminal-input', (_event, terminalId: string, data: string) => runtime.call({ method: 'terminal-input', terminalId, data, humanIntent: true }));
  ipcMain.handle('cloudhelm:terminal-protocol', (_event, terminalId: string, data: string) => runtime.call({ method: 'terminal-input', terminalId, data, humanIntent: false }));
  ipcMain.handle('cloudhelm:stop-terminal', (_event, terminalId: string) => runtime.call({ method: 'stop-terminal', terminalId }));
  ipcMain.handle('cloudhelm:resize', (_event, terminalId: string, cols: number, rows: number) => runtime.call({ method: 'resize', terminalId, cols, rows }));
  ipcMain.handle('cloudhelm:decide-approval', (_event, approvalId: string, approved: boolean) => runtime.call({ method: 'decide-approval', approvalId, approved }));
  ipcMain.handle('cloudhelm:renew-approval', (_event, approvalId: string) => runtime.call({ method: 'renew-approval', approvalId }));
  ipcMain.handle('cloudhelm:request-ai-denial-review', (_event, taskId: string, operationId: string) => {
    const operation = state.snapshot().operations.find((item) => item.id === operationId && item.taskId === taskId);
    if (!operation?.manualReviewAvailable || operation.ruleId !== 'ai-review-deny') throw new Error('该操作不可人工复核');
    return runtime.call({ method: 'request-ai-denial-review', taskId, operationId });
  });

  ipcMain.handle('cloudhelm:answer-input', (_event, requestId: string, answer: string) => runtime.call({ method: 'answer-input', requestId, answer }));
  ipcMain.handle('cloudhelm:cancel-input', (_event, requestId: string) => runtime.call({ method: 'cancel-input', requestId }));
  ipcMain.handle('cloudhelm:pause-task', (_event, taskId: string) => runtime.call({ method: 'pause-task', taskId }));
  ipcMain.handle('cloudhelm:list-remote', (_event, hostId: string, path: string) => runtime.call({ method: 'list-remote', hostId, path }));
  ipcMain.handle('cloudhelm:read-terminal-log', (_event, terminalId: string) => state.readTerminalLog(terminalId));
  ipcMain.handle('cloudhelm:read-operation-log', (_event, taskId: string, operationId: string, cursor: number) => state.readOperationLog(taskId, operationId, cursor));
}

/**
 * macOS keeps a system application menu, but its default items bind Cmd+N to a
 * new window and Cmd+W to close the window. Both are owned by the workspace
 * shortcuts now, so the menu is rebuilt without those accelerators.
 */
function macApplicationMenu(): Menu {
  return Menu.buildFromTemplate([
    { label: app.name, submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'services' },
      { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
      { type: 'separator' }, { role: 'quit' }] },
    { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' },
      { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: '窗口', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'front' }] }
  ]);
}

function updateWindowAppearance(): void {
  if (!window || window.isDestroyed()) return;
  const light = !nativeTheme.shouldUseDarkColors;
  window.setBackgroundColor(windowBackgroundColor(store, light));
  if (process.platform !== 'darwin') window.setTitleBarOverlay(windowTitleBarOverlay(store, light));
}

function createWindow(): void {
  window = new BrowserWindow({
    width: 1440, height: 920, minWidth: 980, minHeight: 640,
    backgroundColor: windowBackgroundColor(store, !nativeTheme.shouldUseDarkColors), title: 'CloudHelm',
    titleBarStyle: 'hidden',
    ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 13, y: 13 } }
      : { titleBarOverlay: windowTitleBarOverlay(store, !nativeTheme.shouldUseDarkColors) }),
    ...testWindow.options,
    webPreferences: { preload: join(import.meta.dirname, '../preload/index.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false,
      ...(testWindow.hidden ? { backgroundThrottling: false } : {}) }
  });
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const target = new URL(url);
      if (!testWindow.hidden && ['https:', 'http:'].includes(target.protocol) && !target.username && !target.password) {
        void shell.openExternal(target.href).catch(() => undefined);
      }
    } catch { /* Malformed and non-web model links remain inert. */ }
    return { action: 'deny' };
  });
  if (process.env.ELECTRON_RENDERER_URL) void window.loadURL(process.env.ELECTRON_RENDERER_URL);
  else void window.loadFile(join(import.meta.dirname, '../renderer/index.html'));
  window.on('close', (event) => shutdown.beforeWindowClose(event, process.platform === 'darwin'));
  window.on('closed', () => { window = null; });
}

void app.whenReady().then(async () => {
  if (!ownsProfile || shutdown.isClosed) return;
  // Windows keeps no application menu. macOS keeps the system app and edit
  // menus minus accelerators that conflict with workspace shortcuts.
  if (process.platform === 'darwin') Menu.setApplicationMenu(macApplicationMenu());
  else Menu.setApplicationMenu(null);
  store = new SqliteStore(join(app.getPath('userData'), 'cloudhelm.sqlite'));
  store.beginReferenceSession(randomUUID());
  debugReplay = new DebugReplay(app.getPath('userData'));
  state = new AppState(store, publish, (operation) => debugReplay?.operation(operation));
  references = new ReferenceStore(store, state);
  const diagnostics = new DiagnosticLogger(diagnosticSettings(!!process.env.ELECTRON_RENDERER_URL, process.env, app.getPath('userData')));
  const logRuntime = (event: DiagnosticEvent): void => { diagnostics.write(event); debugDiagnostics.write(event); };
  logRuntime({ event: 'runtime.started', level: 'info' });
  runtime = new RuntimeBridge((event) => {
    if (!state.acceptsEvent(event)) return;
    if (event.type === 'skill-draft-proposed') {
      try {
        if (state.getTask(event.taskId).status === 'running') {
          stageSkillDraft(store, event.taskId, event.draft, isBundledSkill, Date.now(), event.origin);
          publish({ type: 'skill-library-changed' });
        }
      } catch { /* Malformed, late, or duplicate drafts do not enter the library or logs. */ }
      return;
    }
    if (event.type === 'host-status') debugDiagnostics.write({ event: `ssh.${event.status}`, level: 'info' });
    if (event.type === 'terminal-command') debugReplay?.terminalCommand(event);
    if (event.type === 'terminal-command' || event.type === 'terminal-data' || event.type === 'terminal-state') references.record(event);
    state.record(event);
    if (event.type === 'operation') debugReplay?.operation(event.value);
    if (!testWindow.hidden && !window?.isFocused() && Notification.isSupported()
      && (event.type === 'approval-open' || event.type === 'input-open' || event.type === 'approval-reminder')) {
      new Notification({ title: 'CloudHelm', body: event.type === 'approval-reminder' ? '一项审批已超时，请尽快处理或续期。' : 'AI 需要你处理一项请求。' }).show();
    }
  }, (taskId, operationId, cursor) => state.readOperationLog(taskId, operationId, cursor), () => { logRuntime({ event: 'runtime.stopped', level: 'error' }); state.runtimeStopped(); }, (event) => { logRuntime(event); debugReplay?.diagnostic(event); }, (record) => debugReplay?.modelPayload(record), (command) => state.requestBudget(command), (operation) => {
    state.commitOperation(operation);
    debugReplay?.operation(operation);
  }, (value) => {
    state.commitInput(value);
    if (!testWindow.hidden && !window?.isFocused() && Notification.isSupported()
      && (value.status === 'expired' || value.status === 'failed'))
      new Notification({ title: 'CloudHelm', body: '一条排队消息已过期或未投递，请回看消息队列。' }).show();
  });
  // Reclassify only provably read-only completed legacy commands before the
  // worker restores host locks. Ambiguous commands remain blocked.
  await state.normalizeHistoricalQueries(new BashAnalyzer());
  await runtime.call({ method: 'restore-operations', riskBindings: state.hostRiskBindings(), operations: state.snapshot().operations
    .filter(operationNeedsVerification).map(({ id, hostId }) => ({ id, hostId })) });
  // Subagent sessions read the worker's resource snapshot at spawn; seed it
  // before any conversation can start one.
  await pushSubagentResources();
  registerIpc();
  windowsReady = true;
  createWindow();
  nativeTheme.on('updated', updateWindowAppearance);
  void resumeConversationCleanup(store, join(app.getPath('userData'), 'pi-sessions')).then((pending) => {
    if (pending) console.warn(`CloudHelm: ${pending} local conversation cleanup(s) remain pending`);
  }).catch(() => console.warn('CloudHelm: local conversation cleanup retry deferred'));
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
}).catch((error: unknown) => {
  if (shutdown.isClosed) return;
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error('CloudHelm startup failed:', message);
  if (testWindow.hidden) app.exit(1);
  else dialog.showErrorBox('CloudHelm 无法启动', message);
});

const shutdown = new AppShutdown({
  snapshot: () => state?.snapshot(),
  confirmExit: async () => {
    const { response } = await dialog.showMessageBox({ type: 'warning', title: '退出 CloudHelm',
      message: 'AI 或远端命令仍可能在运行', detail: '退出会断开 SSH。远端进程是否停止需要在下次打开时核验。',
      buttons: ['继续使用', '退出并下次核验'], defaultId: 0, cancelId: 0 });
    return response === 1;
  },
  quit: () => app.quit(),
  close: () => { runtime?.close(); state?.close(); store?.close(); }
});
app.on('before-quit', (event) => shutdown.beforeQuit(event));
app.on('will-quit', () => shutdown.willQuit());
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
