import { useEffect, useMemo, useRef, useState } from 'react';
import type { AppSnapshot, ModelProfileDraft, ModelProviderSettings, ModelProviderView, ReviewSelection } from '@cloudhelm/contracts';
import { errorMessage, inlineError } from './error-presentation.js';
import { ShortcutSettings } from './shortcut-settings.js';
import { DebugSettings } from './debug-settings.js';
import { SkillsSettings } from './extension-settings.js';
import { McpSettings } from './mcp-settings.js';
import { Button, MenuSurface } from './ui/index.js';
import { useMenuAnchor } from './composer-controls.js';
import { Icon } from './ui-helpers.js';
import { useTheme } from './theme-store.js';
import styles from './model-settings.module.css';

type Profile = AppSnapshot['profile'];
type Section = 'api' | 'subscription' | 'subagent' | 'review' | 'budget' | 'shortcuts' | 'appearance' | 'debug' | 'skills' | 'mcp';
const modelTabs = [{ id: 'api', label: 'API Key', icon: 'key' }, { id: 'subscription', label: '模型订阅 · 未开放', icon: 'subscription' }] as const;
const softwareTabs = [{ id: 'appearance', label: '外观', icon: 'theme' }, { id: 'subagent', label: '子代理模型', icon: 'shield' },
  { id: 'review', label: 'AI 审核', icon: 'shield' }, { id: 'budget', label: '出站限制', icon: 'gauge' },
  { id: 'shortcuts', label: '快捷键', icon: 'keyboard' }] as const;

type Destination = { section: Section } | { providerId: string } | { close: true } | { externalAction(): void };
type NavigationGuard = (next: () => void) => void;
type Feedback = { kind: 'success' | 'error'; text: string } | null;
interface ApiDraft { modelId: string; baseUrl: string; apiKey: string; contextWindow: string; maxTokens: string }
interface ProviderConfiguration { providerId: string; saved: ModelProviderSettings; initial: ApiDraft }

function message(error: unknown): string { return inlineError(error); }

/** Credentials are write-only: renderer receives configuration status, never saved keys. */
export function ModelSettingsDialog({ current, initialSection, close, report, registerNavigationGuard }: {
  current: Profile; initialSection?: 'skills' | 'mcp'; close(): void; report(value: string): void;
  registerNavigationGuard?(guard: NavigationGuard | null): void;
}): React.JSX.Element {
  const [section, setSection] = useState<Section>(initialSection ?? 'api');
  const [providers, setProviders] = useState<ModelProviderView[]>([]);
  const [providerId, setProviderId] = useState('');
  const [configuration, setConfiguration] = useState<ProviderConfiguration | null>(null);
  const [draft, setDraft] = useState<ApiDraft>({ modelId: '', baseUrl: '', apiKey: '', contextWindow: '', maxTokens: '' });
  const [providerSearch, setProviderSearch] = useState('');
  const [modelSearch, setModelSearch] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [jevKey, setJevKey] = useState('');
  const [hasJevKey, setHasJevKey] = useState(current.hasJevKey);
  const [reviewer, setReviewer] = useState<ReviewSelection>(current.reviewer ?? { kind: 'current' });
  const [subagentModel, setSubagentModel] = useState<{ provider: string; modelId: string } | null>(
    current.subagentModel ? { provider: current.subagentModel.provider, modelId: current.subagentModel.modelId } : null);
  const subagentMenu = useMenuAnchor();
  const reviewMenu = useMenuAnchor();
  const [reviewModels, setReviewModels] = useState<Array<{ provider: string; modelId: string; name: string }>>([]);
  const [disableJev, setDisableJev] = useState(false);
  const [outboundUsed, setOutboundUsed] = useState(0);
  const [outboundCap, setOutboundCap] = useState('');
  const [busy, setBusy] = useState<'save' | 'test' | null>(null);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [loadError, setLoadError] = useState('');
  const [reload, setReload] = useState(0);
  const [pending, setPending] = useState<Destination | null>(null);
  const [defaultProvider, setDefaultProvider] = useState(current.provider);
  const initialProvider = useRef(current.provider);
  const callback = useRef({ close, report });
  callback.current = { close, report };
  const navigationRequest = useRef<(destination: Destination) => void>(() => undefined);
  const provider = providers.find((item) => item.id === providerId);
  const loaded = configuration?.providerId === providerId;
  const isDefault = (item: ModelProviderView): boolean => item.id === defaultProvider
    || item.name.toLowerCase() === defaultProvider.toLowerCase();
  const apiDirty = loaded && configuration !== null && (draft.apiKey !== ''
    || draft.modelId !== configuration.initial.modelId || draft.baseUrl !== configuration.initial.baseUrl
    || draft.contextWindow !== configuration.initial.contextWindow || draft.maxTokens !== configuration.initial.maxTokens);
  const initialSubagent = current.subagentModel ? { provider: current.subagentModel.provider, modelId: current.subagentModel.modelId } : null;
  const subagentDirty = JSON.stringify(subagentModel) !== JSON.stringify(initialSubagent);
  const dirty = section === 'api' ? apiDirty : section === 'subagent' ? subagentDirty
    : section === 'review' && (jevKey !== '' || disableJev
      || JSON.stringify(reviewer) !== JSON.stringify(current.reviewer ?? { kind: 'current' }));

  useEffect(() => { void window.cloudhelm.availableModels().then(setReviewModels).catch(() => undefined); }, []);

  useEffect(() => {
    if (section !== 'budget') return;
    let active = true;
    void window.cloudhelm.outboundLimit().then((snapshot) => {
      if (!active) return;
      setOutboundUsed(snapshot.used);
      setOutboundCap(snapshot.cap?.toString() ?? '');
    }).catch((error: unknown) => { if (active) setFeedback({ kind: 'error', text: message(error) }); });
    return () => { active = false; };
  }, [section]);
  const custom = providerId === 'cloudhelm-custom';
  const capacity = (value: string) => /^(?:[1-9][0-9]*)$/u.test(value) && Number.isSafeInteger(Number(value));
  const validLimits = !custom || ((!draft.contextWindow && !draft.maxTokens)
    || (capacity(draft.contextWindow) && capacity(draft.maxTokens)
      && Number(draft.contextWindow) >= 2 && Number(draft.maxTokens) <= Number(draft.contextWindow)));
  const validApi = loaded && !!draft.modelId.trim() && !!draft.baseUrl.trim() && validLimits;
  const hasApiKey = configuration?.saved.hasKey || !!draft.apiKey.trim();

  useEffect(() => {
    let active = true;
    setLoadError('');
    void window.cloudhelm.listModelProviders().then((catalog) => {
      if (!active) return;
      setProviders(catalog);
      setProviderId((selected) => selected || catalog.find((item) => item.id === initialProvider.current
        || item.name.toLowerCase() === initialProvider.current.toLowerCase())?.id || catalog[0]?.id || '');
    }).catch((error: unknown) => { if (active) setLoadError(message(error)); });
    return () => { active = false; };
  }, [reload]);

  useEffect(() => {
    const selected = providers.find((item) => item.id === providerId);
    if (!selected) return;
    let active = true;
    setConfiguration(null);
    setDraft({ modelId: '', baseUrl: '', apiKey: '', contextWindow: '', maxTokens: '' });
    setShowKey(false);
    setModelSearch('');
    setFeedback(null);
    setLoadError('');
    void window.cloudhelm.modelProviderSettings(providerId).then((saved) => {
      if (!active) return;
      const initial = { modelId: saved.modelId ?? selected.models[0]?.id ?? '',
        baseUrl: saved.baseUrl ?? selected.defaultBaseUrl ?? '', apiKey: '',
        contextWindow: saved.contextWindow?.toString() ?? '', maxTokens: saved.maxTokens?.toString() ?? '' };
      setConfiguration({ providerId, saved, initial });
      setDraft(initial);
    }).catch((error: unknown) => { if (active) setLoadError(message(error)); });
    return () => { active = false; };
  }, [providerId, providers]);

  useEffect(() => {
    registerNavigationGuard?.((next) => navigationRequest.current({ externalAction: next }));
    return () => registerNavigationGuard?.(null);
  }, [registerNavigationGuard]);

  const visibleProviders = useMemo(() => providers.filter((item) =>
    `${item.name} ${item.id}`.toLowerCase().includes(providerSearch.trim().toLowerCase())), [providers, providerSearch]);
  const visibleModels = useMemo(() => (provider?.models ?? []).filter((item) =>
    `${item.name} ${item.id}`.toLowerCase().includes(modelSearch.trim().toLowerCase())), [provider, modelSearch]);

  function navigate(destination: Destination): void {
    reviewMenu.close();
    setPending(null);
    setFeedback(null);
    setShowKey(false);
    if ('externalAction' in destination) destination.externalAction();
    else if ('close' in destination) callback.current.close();
    else if ('providerId' in destination) setProviderId(destination.providerId);
    else setSection(destination.section);
  }

  function requestNavigation(destination: Destination): void {
    if (busy) return;
    if ('providerId' in destination && destination.providerId === providerId) return;
    if ('section' in destination && destination.section === section) return;
    if (dirty) setPending(destination);
    else navigate(destination);
  }
  navigationRequest.current = requestNavigation;

  function discardAndNavigate(): void {
    if (!pending) return;
    if (configuration) setDraft(configuration.initial);
    setSubagentModel(initialSubagent);
    setJevKey('');
    setDisableJev(false);
    navigate(pending);
  }

  function updateDraft(update: Partial<ApiDraft>): void {
    setDraft((value) => ({ ...value, ...update }));
    setFeedback(null);
  }

  function profileDraft(): ModelProfileDraft {
    return { provider: providerId, modelId: draft.modelId.trim(), baseUrl: draft.baseUrl.trim(),
      apiKey: draft.apiKey.trim() || undefined,
      contextWindow: custom && draft.contextWindow ? Number(draft.contextWindow) : undefined,
      maxTokens: custom && draft.maxTokens ? Number(draft.maxTokens) : undefined };
  }

  async function saveApi(): Promise<boolean> {
    if (!provider || !configuration || !validApi || busy) return false;
    setBusy('save');
    setFeedback(null);
    try {
      const profile = profileDraft();
      await window.cloudhelm.saveModelProfile(profile);
      const initial = { modelId: profile.modelId, baseUrl: profile.baseUrl ?? '', apiKey: '',
        contextWindow: profile.contextWindow?.toString() ?? '', maxTokens: profile.maxTokens?.toString() ?? '' };
      setConfiguration({ providerId, saved: { modelId: initial.modelId, baseUrl: initial.baseUrl,
        contextWindow: profile.contextWindow, maxTokens: profile.maxTokens,
        hasKey: configuration.saved.hasKey || !!profile.apiKey }, initial });
      setDraft(initial);
      setShowKey(false);
      setDefaultProvider(providerId);
      setFeedback({ kind: 'success', text: '已保存为默认模型，新对话将使用此配置。' });
      callback.current.report('');
      return true;
    } catch (error) { setFeedback({ kind: 'error', text: message(error) }); callback.current.report(errorMessage(error)); return false; }
    finally { setBusy(null); }
  }

  async function saveReview(): Promise<boolean> {
    if (busy) return false;
    setBusy('save');
    setFeedback(null);
    try {
      await window.cloudhelm.saveReviewSettings({ jevKey: disableJev ? undefined : jevKey.trim() || undefined, disableJev, reviewer });
      setHasJevKey(disableJev ? false : hasJevKey || !!jevKey.trim());
      setJevKey('');
      setDisableJev(false);
      setFeedback({ kind: 'success', text: 'AI 审核设置已保存。' });
      callback.current.report('');
      return true;
    } catch (error) { setFeedback({ kind: 'error', text: message(error) }); callback.current.report(errorMessage(error)); return false; }
    finally { setBusy(null); }
  }

  async function saveSubagent(): Promise<boolean> {
    if (busy) return false;
    setBusy('save');
    setFeedback(null);
    try {
      await window.cloudhelm.saveSubagentModel(subagentModel);
      subagentMenu.close();
      setFeedback({ kind: 'success', text: '子代理模型设置已保存，新创建的子代理将使用所选模型。' });
      callback.current.report('');
      return true;
    } catch (error) { setFeedback({ kind: 'error', text: message(error) }); callback.current.report(errorMessage(error)); return false; }
    finally { setBusy(null); }
  }

  async function saveAndNavigate(): Promise<void> {
    if (!pending) return;
    const saved = section === 'api' ? await saveApi() : section === 'subagent' ? await saveSubagent() : await saveReview();
    if (saved) navigate(pending);
    else setPending(null);
  }

  async function saveOutbound(): Promise<boolean> {
    if (busy) return false;
    const capText = outboundCap.trim();
    if (capText && !/^[1-9][0-9]*$/u.test(capText)) {
      setFeedback({ kind: 'error', text: '上限必须是正整数，或留空表示不限制。' });
      return false;
    }
    setBusy('save');
    setFeedback(null);
    try {
      const snapshot = await window.cloudhelm.saveOutboundLimit(capText ? Number(capText) : null);
      setOutboundUsed(snapshot.used);
      setOutboundCap(snapshot.cap?.toString() ?? '');
      setFeedback({ kind: 'success', text: snapshot.cap === null ? '已保存：不限制出站请求数，仅计数。' : `已保存：出站请求上限 ${snapshot.cap} 次。` });
      callback.current.report('');
      return true;
    } catch (error) { setFeedback({ kind: 'error', text: message(error) }); callback.current.report(errorMessage(error)); return false; }
    finally { setBusy(null); }
  }

  async function testConnection(): Promise<void> {
    if (!validApi || !hasApiKey || busy) return;
    setBusy('test');
    setFeedback(null);
    try {
      const result = await window.cloudhelm.testModelConnection(profileDraft());
      setFeedback({ kind: 'success', text: `连接正常 · ${Math.round(result.latencyMs)} ms` });
    } catch (error) { setFeedback({ kind: 'error', text: message(error) }); }
    finally { setBusy(null); }
  }

  const inModels = modelTabs.some(({ id }) => id === section);
  const inSoftware = softwareTabs.some(({ id }) => id === section);
  const primary = inModels ? 'model' : inSoftware ? 'software' : section;
  const secondary = inModels ? modelTabs : inSoftware ? softwareTabs : [];
  const heading = inModels ? '模型设置' : inSoftware ? '软件设置' : section === 'debug' ? '开发调试' : '扩展设置';

  return <section className={styles.page} aria-label="设置" aria-busy={busy !== null}>
    <header className={styles.header}>
      <div><p className={styles.eyebrow}>偏好设置</p><h1>{heading}</h1></div>
      <Button disabled={busy !== null} onClick={() => requestNavigation({ close: true })}>
        <span aria-hidden="true">←</span> 返回终端
      </Button>
    </header>
    <nav className={styles.sections} role="tablist" aria-label="设置分类">
      {([{ id: 'model', target: 'api', label: '模型', icon: 'key' }, { id: 'software', target: 'appearance', label: '软件设置', icon: 'theme' },
        { id: 'skills', target: 'skills', label: 'Skills', icon: 'shield' }, { id: 'mcp', target: 'mcp', label: 'MCP', icon: 'gauge' },
        { id: 'debug', target: 'debug', label: '开发调试', icon: 'gauge' }] as const).map((item) =>
        <button key={item.id} id={`model-tab-${item.id}`} type="button" role="tab" aria-selected={primary === item.id}
          aria-controls={`model-panel-${primary === item.id ? section : item.target}`} disabled={busy !== null} className={styles.sectionTab}
          onClick={() => primary !== item.id && requestNavigation({ section: item.target })}><SettingsIcon kind={item.icon} />{item.label}</button>)}
    </nav>
    {secondary.length > 0 && <nav className={styles.subSections} role="tablist" aria-label={inModels ? '模型接入方式' : '软件设置分组'}>
      {secondary.map(({ id, label, icon }) => <button key={id} id={`model-tab-${id}`} type="button" role="tab" aria-selected={section === id}
        aria-controls={`model-panel-${id}`} disabled={busy !== null} className={styles.sectionTab}
        onClick={() => requestNavigation({ section: id })}><SettingsIcon kind={icon} />{label}</button>)}
    </nav>}

    {section === 'api' && <div className={styles.apiLayout} role="tabpanel" id="model-panel-api" aria-labelledby="model-tab-api">
      <aside className={styles.providers} aria-label="供应商列表">
        <h2>供应商</h2>
        <SearchField value={providerSearch} onChange={setProviderSearch} label="搜索供应商" placeholder="搜索供应商…" />
        <div className={styles.providerList}>{visibleProviders.map((item) =>
          <button type="button" key={item.id} disabled={busy !== null} className={styles.provider}
            aria-pressed={item.id === providerId} onClick={() => requestNavigation({ providerId: item.id })}>
            <span className={styles.providerBadge} aria-hidden="true">{item.id === 'cloudhelm-custom' ? '+' : item.name.slice(0, 1)}</span>
            <span className={styles.providerName}>{item.name}</span>
            {isDefault(item) && <span className={styles.defaultDot} title="默认供应商" aria-label="默认供应商" />}
          </button>)}
          {!visibleProviders.length && <p className={styles.empty}>{providers.length ? '没有找到供应商' : loadError ? '供应商目录未加载' : '正在读取供应商目录…'}</p>}
        </div>
        <p className={styles.catalogHint}>供应商与模型来自 Pi SDK</p>
      </aside>

      <div className={styles.detail}>
        {loadError ? <div className={styles.loadError} role="alert"><h2>暂时无法读取配置</h2><p>{loadError}</p>
          <Button onClick={() => setReload((value) => value + 1)}>重试</Button></div>
          : provider ? <>
            <div className={styles.providerHeading}><div><h2>{provider.name}{isDefault(provider) && <span className={styles.badge}>默认</span>}</h2>
              <p>配置连接并选择新对话使用的模型。</p></div></div>
            <fieldset className={styles.fields} disabled={!loaded || busy !== null}>
              <div className={styles.field}><label htmlFor="model-api-key">API Key</label><div>
                <div className={styles.inputWithAction}><input id="model-api-key" type={showKey ? 'text' : 'password'} autoComplete="off"
                  spellCheck={false} aria-describedby="model-key-status" value={draft.apiKey} onChange={(event) => updateDraft({ apiKey: event.target.value })}
                  placeholder={configuration?.saved.hasKey ? '••••••••••••••••' : '粘贴供应商 API Key'} />
                  <button type="button" aria-label={showKey ? '隐藏 API Key' : '显示新输入的 API Key'} aria-pressed={showKey}
                    disabled={!draft.apiKey} onClick={() => setShowKey((value) => !value)}><SettingsIcon kind={showKey ? 'eye-off' : 'eye'} /></button></div>
                <p id="model-key-status" className={styles.hint}>{configuration?.saved.hasKey ? '已保存密钥 · 留空保留，输入新 Key 可替换。圆点仅表示已保存，不是密钥内容。' : '密钥仅保存在本机加密存储中。'}</p>
              </div></div>
              <div className={styles.field}><label htmlFor="model-base-url">Base URL</label><div>
                <div className={styles.urlRow}><input id="model-base-url" type="url" spellCheck={false} value={draft.baseUrl}
                  onChange={(event) => updateDraft({ baseUrl: event.target.value })} placeholder="https://api.example.com/v1" />
                  <Button disabled={!provider.defaultBaseUrl}
                    onClick={() => updateDraft({ baseUrl: provider.defaultBaseUrl ?? '' })}>恢复预置</Button></div>
                <p className={styles.hint}>{provider.defaultBaseUrl ? '已预置供应商地址，可单独修改。' : '填写自定义服务的 API 地址，支持 HTTPS 或本机 HTTP。'}</p>
              </div></div>
              {custom && <div className={styles.field}><label htmlFor="model-context-window">模型容量</label><div>
                <input id="model-context-window" type="number" min="2" step="1" value={draft.contextWindow}
                  onChange={(event) => updateDraft({ contextWindow: event.target.value })} placeholder="上下文窗口 token 数" />
                <input aria-label="最大输出 token 数" type="number" min="1" step="1" value={draft.maxTokens}
                  onChange={(event) => updateDraft({ maxTokens: event.target.value })} placeholder="最大输出 token 数" />
                <p className={styles.hint}>按服务端文档同时填写；留空使用保守的 32000 / 8192。连接测试无法验证容量。</p>
              </div></div>}
              <div className={styles.testRow}>
                <Button disabled={!validApi || !hasApiKey || busy !== null}
                  onClick={() => void testConnection()}><span aria-hidden="true">▷</span>{busy === 'test' ? '正在测试…' : '测试连接'}</Button>
                <span className={styles.hint}>{busy === 'test' ? '正在使用当前表单连接所选模型…' : '发送一条简短请求，可能产生少量费用。'}</span>
              </div>
            </fieldset>
            <FeedbackLine feedback={feedback} />
            <div className={styles.modelSection}>
              <div className={styles.modelHeader}><div><h3>模型选择</h3><p>已选：{draft.modelId || '尚未选择'}</p></div>
                {provider.models.length > 0 && <SearchField value={modelSearch} onChange={setModelSearch} label="搜索模型" placeholder="搜索模型…" />}</div>
              {provider.id === 'cloudhelm-custom'
                ? <label className={styles.customModel}>模型 ID<input value={draft.modelId} disabled={!loaded || busy !== null}
                  onChange={(event) => updateDraft({ modelId: event.target.value })} placeholder="服务提供的模型 ID，例如 my-model" /></label>
                : <div className={styles.modelList} role="radiogroup" aria-label="默认模型">
                  {visibleModels.map((item) => <button key={item.id} type="button" role="radio" aria-checked={draft.modelId === item.id}
                    disabled={!loaded || busy !== null} className={styles.modelRow} onClick={() => updateDraft({ modelId: item.id })}>
                    <span className={styles.radio} aria-hidden="true" /><span>{item.name}<small>{item.id}</small></span>
                  </button>)}
                  {!visibleModels.length && <p className={styles.empty}>没有找到匹配的模型</p>}
                </div>}
            </div>
          </> : !loadError && <p className={styles.empty}>正在加载模型设置…</p>}
      </div>
    </div>}

    {section === 'subscription' && <div className={styles.infoPanel} role="tabpanel" id="model-panel-subscription" aria-labelledby="model-tab-subscription">
      <span className={styles.infoIcon}><SettingsIcon kind="subscription" /></span><h2>模型订阅</h2><span className={styles.badge}>尚未开放</span>
      <p>这里将支持供应商允许的订阅账户登录，并显示账户、授权范围与计费归属。</p>
      <p>当前请使用 API Key 连接模型。订阅登录将使用独立的认证流程，不会自动切换你的凭据或计费方式。</p>
      <Button onClick={() => requestNavigation({ section: 'api' })}>配置 API Key</Button>
    </div>}

    {section === 'subagent' && <div className={styles.reviewPanel} role="tabpanel" id="model-panel-subagent" aria-labelledby="model-tab-subagent">
      <div className={styles.providerHeading}><h2>子代理模型</h2>
        <p>子代理（delegate spawn）使用的模型，与对话模型分开配置；缺省继承对话模型。</p></div>
      <fieldset className={styles.reviewFields} disabled={busy !== null}>
        <label id="subagent-model-label">子代理使用的模型</label>
        <button type="button" className={styles.reviewSelect} aria-labelledby="subagent-model-label subagent-model-value"
          aria-haspopup="menu" aria-expanded={!!subagentMenu.anchor} {...subagentMenu.trigger}>
          <span id="subagent-model-value">{subagentModel
            ? `${reviewModels.find((model) => model.provider === subagentModel.provider && model.modelId === subagentModel.modelId)?.name ?? subagentModel.modelId} · ${subagentModel.provider}`
            : '继承对话模型（默认）'}</span>
          <Icon name="chevron" size={14} />
        </button>
        {subagentMenu.anchor && <MenuSurface anchor={subagentMenu.anchor} label="子代理模型" align="start" className={styles.reviewMenu} close={subagentMenu.close}>
          <button type="button" role="menuitem" aria-current={subagentModel === null ? 'true' : undefined}
            onClick={() => { setSubagentModel(null); setFeedback(null); subagentMenu.close(); }}>
            <span>继承对话模型（默认）</span>{subagentModel === null && <Icon name="check" size={14} />}
          </button>
          {reviewModels.map((model) => <button type="button" role="menuitem" key={`${model.provider}/${model.modelId}`}
            aria-current={subagentModel?.provider === model.provider && subagentModel?.modelId === model.modelId ? 'true' : undefined}
            title={`${model.name} · ${model.provider} / ${model.modelId}`}
            onClick={() => { setSubagentModel({ provider: model.provider, modelId: model.modelId }); setFeedback(null); subagentMenu.close(); }}>
            <span>{model.name} · {model.provider}</span>
            {subagentModel?.provider === model.provider && subagentModel?.modelId === model.modelId && <Icon name="check" size={14} />}
          </button>)}
        </MenuSurface>}
        <p className={styles.hint}>所选模型必须已在 API Key 段配置密钥。保存后只影响之后创建的子代理；运行中的子代理保持原模型。</p>
      </fieldset>
      <div className={styles.reviewExplanation}><h3>何时生效</h3>
        <p>新对话与恢复的对话按此设置创建子代理；运行中对话会在保存时同步，之后的 spawn 生效。</p>
        <p>子代理不持有目标主机凭据，产物推送仍逐笔经 SafetyGate 审批。</p></div>
      <FeedbackLine feedback={feedback} />
    </div>}

    {section === 'review' && <div className={styles.reviewPanel} role="tabpanel" id="model-panel-review" aria-labelledby="model-tab-review">
      <div className={styles.providerHeading}><h2>AI 安全审核</h2><p>第二档审核的模型连接，与聊天模型分开配置。</p></div>
      <div className={styles.reviewStatus}><SettingsIcon kind="shield" /><div><strong>{reviewer.kind === 'jev' ? 'Jev 独立审核' : reviewer.kind === 'model' ? '指定模型独立审核' : '当前对话模型独立审核'}</strong>
        <p>仅第二档的不确定操作调用所选审核模型。审核失败会询问你，不会偷偷换模型或计费账户。</p></div></div>
      <fieldset className={styles.reviewFields} disabled={busy !== null}>
        <label id="review-model-label">审核模型</label>
        <button type="button" className={styles.reviewSelect} aria-labelledby="review-model-label review-model-value"
          aria-haspopup="menu" aria-expanded={!!reviewMenu.anchor} {...reviewMenu.trigger}>
          <span id="review-model-value">{reviewer.kind === 'current' ? '当前对话模型（默认）' : reviewer.kind === 'jev' ? 'Jev'
            : `${reviewModels.find((model) => model.provider === reviewer.provider && model.modelId === reviewer.modelId)?.name ?? reviewer.modelId} · ${reviewer.provider}`}</span>
          <Icon name="chevron" size={14} />
        </button>
        {reviewMenu.anchor && <MenuSurface anchor={reviewMenu.anchor} label="审核模型" align="start" className={styles.reviewMenu} close={reviewMenu.close}>
          {([{ kind: 'current', label: '当前对话模型（默认）' }, { kind: 'jev', label: 'Jev' }] as const).map((item) =>
            <button type="button" role="menuitem" key={item.kind} aria-current={reviewer.kind === item.kind ? 'true' : undefined}
              onClick={() => { setReviewer({ kind: item.kind }); setFeedback(null); reviewMenu.close(); }}>
              <span>{item.label}</span>{reviewer.kind === item.kind && <Icon name="check" size={14} />}
            </button>)}
          {reviewModels.map((model) => <button type="button" role="menuitem" key={`${model.provider}/${model.modelId}`}
            aria-current={reviewer.kind === 'model' && reviewer.provider === model.provider && reviewer.modelId === model.modelId ? 'true' : undefined}
            title={`${model.name} · ${model.provider} / ${model.modelId}`}
            onClick={() => { setReviewer({ kind: 'model', provider: model.provider, modelId: model.modelId }); setFeedback(null); reviewMenu.close(); }}>
            <span>{model.name} · {model.provider}</span>
            {reviewer.kind === 'model' && reviewer.provider === model.provider && reviewer.modelId === model.modelId && <Icon name="check" size={14} />}
          </button>)}
        </MenuSurface>}
        <label htmlFor="review-key">Jev / Vercel Gateway Key {hasJevKey && <span className={styles.badge}>已配置</span>}</label>
        <input id="review-key" type="password" autoComplete="off" spellCheck={false} value={jevKey} disabled={disableJev}
          onChange={(event) => { setJevKey(event.target.value); setFeedback(null); }} placeholder={hasJevKey ? '••••••••••••••••' : '选择 Jev 后填写'} />
        <p className={styles.hint}>使用 Vercel Gateway 的 typesafe-ai/jev。凭据与聊天模型独立，使用费用按供应商规则计算。</p>
        {hasJevKey && <label className={styles.checkbox}><input type="checkbox" checked={disableJev}
          onChange={(event) => { setDisableJev(event.target.checked); setFeedback(null); }} />移除 Jev Key</label>}
      </fieldset>
      <div className={styles.reviewExplanation}><h3>审核如何工作</h3>
        <p>已识别的硬禁令直接拦截，普通操作自动执行；第二档只审核不确定操作。</p>
        <p>主机安全设置决定新对话的默认档位，输入框旁可调整当前对话。</p></div>
      <FeedbackLine feedback={feedback} />
    </div>}

    {section === 'budget' && <div className={styles.reviewPanel} role="tabpanel" id="model-panel-budget" aria-labelledby="model-tab-budget">
      <div className={styles.providerHeading}><h2>出站请求限制</h2>
        <p>限制本机实际发送给模型服务的请求总数：对话、压缩、总结、AI 审核与连接测试同计，失败重试同计。</p></div>
      <fieldset className={styles.reviewFields} disabled={busy !== null}>
        <label htmlFor="outbound-cap">请求上限</label>
        <input id="outbound-cap" type="number" min="1" step="1" value={outboundCap}
          onChange={(event) => { setOutboundCap(event.target.value); setFeedback(null); }} placeholder="留空表示不限制" />
        <p className={styles.hint}>已累计出站请求 {outboundUsed} 次。计数只增不减，作为负载与费用指标。</p>
        <p className={styles.hint}>达到上限时任务会暂停而不是失败，提高上限后可继续；上限降到已计数以下视为已用尽。</p>
      </fieldset>
      <FeedbackLine feedback={feedback} />
    </div>}

    {section === 'shortcuts' && <ShortcutSettings report={callback.current.report} />}

    {section === 'appearance' && <AppearanceSettings />}
    {section === 'skills' && <SkillsSettings />}
    {section === 'mcp' && <McpSettings />}
    {section === 'debug' && <div className={styles.detail} role="tabpanel" id="model-panel-debug" aria-labelledby="model-tab-debug">
      <DebugSettings report={callback.current.report} />
    </div>}

    <footer className={styles.footer}>
      <p>{section === 'api' ? '默认模型用于新对话；已有对话可在输入框中切换模型。'
        : section === 'subagent' ? '子代理模型只影响子代理，不影响对话模型与 AI 审核。'
        : section === 'review' ? '密钥默认仅保存在此设备。'
          : section === 'budget' ? '出站限制立即生效，覆盖所有任务与本机全部模型请求。'
            : section === 'shortcuts' ? '快捷键保存在本机，更改立即生效。'
              : section === 'appearance' ? '外观偏好保存在本机，更改立即生效。'
                : section === 'debug' ? '诊断开关立即生效，退出应用后重置。'
                  : section === 'skills' ? '技能不能改变审核、凭据或主机授权。'
                    : section === 'mcp' ? '测试会连接服务器或启动本地命令；只有启用且已授权的 MCP 才会加载到新会话。' : '当前版本不提供订阅登录。'}</p>
      <Button disabled={busy !== null} onClick={() => requestNavigation({ close: true })}>返回</Button>
      {section === 'api' && <Button variant="primary" disabled={busy !== null || !validApi}
        onClick={() => void saveApi()}>{busy === 'save' ? '保存中…' : '保存为默认'}</Button>}
      {section === 'subagent' && <Button variant="primary" disabled={busy !== null || !subagentDirty}
        onClick={() => void saveSubagent()}>{busy === 'save' ? '保存中…' : '保存子代理模型'}</Button>}
      {section === 'review' && <Button variant="primary" disabled={busy !== null}
        onClick={() => void saveReview()}>{busy === 'save' ? '保存中…' : '保存审核设置'}</Button>}
      {section === 'budget' && <Button variant="primary" disabled={busy !== null}
        onClick={() => void saveOutbound()}>{busy === 'save' ? '保存中…' : '保存出站限制'}</Button>}
    </footer>
    {pending && <UnsavedChanges api={section === 'api'} busy={busy !== null} canSave={section !== 'api' || !!validApi}
      cancel={() => setPending(null)} discard={discardAndNavigate} save={() => void saveAndNavigate()} />}
  </section>;
}

function SearchField({ value, onChange, label, placeholder }: {
  value: string; onChange(value: string): void; label: string; placeholder: string;
}): React.JSX.Element {
  return <label className={styles.search}><SettingsIcon kind="search" /><input type="search" value={value} aria-label={label}
    onChange={(event) => onChange(event.target.value)} placeholder={placeholder} /></label>;
}

function FeedbackLine({ feedback }: { feedback: Feedback }): React.JSX.Element | null {
  if (!feedback) return null;
  return <p className={feedback.kind === 'error' ? styles.error : styles.success}
    role={feedback.kind === 'error' ? 'alert' : 'status'}>{feedback.kind === 'success' && <span aria-hidden="true">✓ </span>}{feedback.text}</p>;
}

function UnsavedChanges({ api, busy, canSave, cancel, discard, save }: {
  api: boolean; busy: boolean; canSave: boolean; cancel(): void; discard(): void; save(): void;
}): React.JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className={styles.unsavedDialog} aria-labelledby="unsaved-model-title"
    onCancel={(event) => { event.preventDefault(); if (!busy) cancel(); }}>
    <h2 id="unsaved-model-title">还有未保存的更改</h2>
    <p>{api ? '保存后，这个供应商和模型将成为新对话的默认配置。' : '保存后，将使用新的 AI 审核设置。'}</p>
    <div><Button disabled={busy} autoFocus onClick={cancel}>继续编辑</Button>
      <Button disabled={busy} onClick={discard}>放弃更改</Button>
      <Button variant="primary" disabled={busy || !canSave} onClick={save}>{busy ? '保存中…' : '保存并继续'}</Button></div>
  </dialog>;
}

function AppearanceSettings(): React.JSX.Element {
  const mode = useTheme((state) => state.mode);
  const resolved = useTheme((state) => state.resolved);
  const setMode = useTheme((state) => state.setMode);
  const current = mode === 'system' ? `跟随系统（当前${resolved === 'light' ? '浅色' : '深色'}）` : mode === 'light' ? '固定为浅色' : '固定为深色';
  return <div className={styles.detail} role="tabpanel" id="model-panel-appearance" aria-labelledby="model-tab-appearance">
    <div className={styles.providerHeading}><div><h2>外观</h2>
      <p>选择界面配色，当前{current}。</p></div></div>
    <div className={styles.modelList} role="radiogroup" aria-label="外观模式">
      {([['system', '跟随系统', '自动匹配操作系统的深浅色设置'],
        ['light', '浅色', '固定使用浅色配色'],
        ['dark', '深色', '固定使用深色配色']] as const).map(([value, label, hint]) =>
        <button key={value} type="button" role="radio" aria-checked={mode === value} className={styles.modelRow} onClick={() => setMode(value)}>
          <span className={styles.radio} aria-hidden="true" />
          <span>{label}<small>{hint}</small></span>
        </button>)}
    </div>
    <p className={styles.hint}>深浅色影响全部界面，包括终端与代码高亮。</p>
  </div>;
}

type IconKind = 'key' | 'subscription' | 'shield' | 'search' | 'eye' | 'eye-off' | 'keyboard' | 'gauge' | 'theme';
function SettingsIcon({ kind }: { kind: IconKind }): React.JSX.Element {
  const paths: Record<IconKind, React.JSX.Element> = {
    key: <><circle cx="15" cy="8" r="5" /><path d="m11.5 11.5-8 8V22H7v-3h3v-3l3-3" /></>,
    keyboard: <><rect x="2" y="6" width="20" height="12" rx="2" /><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M8 14h8" /></>,
    subscription: <><ellipse cx="12" cy="5" rx="8" ry="3" /><path d="M4 5v7c0 4 16 4 16 0V5M4 12v7c0 4 16 4 16 0v-7" /></>,
    shield: <><path d="m12 3 8 4v6c0 5-8 9-8 9S4 18 4 13V7z" /><path d="m8 12 3 3 5-6" /></>,
    search: <><circle cx="10.5" cy="10.5" r="7.5" /><path d="m16 16 5 5" /></>,
    eye: <><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" /><circle cx="12" cy="12" r="3" /></>,
    'eye-off': <><path d="m3 3 18 18M9 5.5 12 5c6.5 0 10 7 10 7s-1 2-3 4M6 7c-2.5 2-4 5-4 5s3.5 7 10 7c1.5 0 3-.4 4.2-1M10 10a3 3 0 0 0 4 4" /></>,
    gauge: <><path d="m12 14 4-4" /><path d="M3.34 19a10 10 0 1 1 17.32 0" /></>,
    theme: <><circle cx="12" cy="12" r="9" /><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor" stroke="none" /></>
  };
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[kind]}</svg>;
}
