import { useRef, useState } from 'react';
import type { ContextUsageView, HostView, ModelChoice, ReviewMode, TaskView } from '@cloudhelm/contracts';
import { MenuSurface } from './ui/index.js';
import { capture, Icon, reviewLabel } from './ui-helpers.js';
import styles from './composer-controls.module.css';
import { contextUsagePresentation } from './context-usage.js';

type ModelOption = ModelChoice & { name: string };
export function useMenuAnchor() {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  return { anchor, close: () => setAnchor(null), trigger: {
    onPointerDown: () => { wasOpen.current = anchor !== null; },
    onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
      setAnchor(wasOpen.current ? null : event.currentTarget); wasOpen.current = false;
    }
  } };
}

export function ModelPicker({ models, selected, disabled, conversation, choose }: {
  models: ModelOption[]; selected: ModelChoice; disabled: boolean; conversation: boolean; choose(value: string): Promise<void>;
}): React.JSX.Element {
  const menu = useMenuAnchor();
  const [search, setSearch] = useState('');
  const key = `${selected.provider}/${selected.modelId}`;
  const option = models.find((item) => `${item.provider}/${item.modelId}` === key);
  const label = option?.name ?? selected.modelId;
  const filtered = models.filter((item) => `${item.name} ${item.provider} ${item.modelId}`.toLowerCase().includes(search.trim().toLowerCase()));
  const providers = [...new Set(filtered.map((item) => item.provider))];
  return <>
    <button type="button" className={styles.modelTrigger} aria-label={`对话模型，当前 ${label}`} title={`${label} · ${selected.provider}`}
      aria-haspopup="menu" aria-expanded={!!menu.anchor} disabled={disabled} {...menu.trigger}>
      <span>{label}</span><Icon name="chevron" size={12} />
    </button>
    {menu.anchor && <MenuSurface anchor={menu.anchor} label="对话模型" placement="above" align="start" searchFocus className={styles.picker}
      close={() => { menu.close(); setSearch(''); }}>
      <div className={styles.search}><input type="search" aria-label="搜索模型" placeholder="搜索模型或供应商…" value={search} onChange={(event) => setSearch(event.target.value)} /></div>
      <div className={styles.modelList}>
        {!option && <p className={styles.empty}>当前模型 {selected.modelId} 不在可用列表中</p>}
        {providers.map((provider) => <section key={provider} aria-label={provider}>
          <div className={styles.groupLabel}>{provider}</div>
          {filtered.filter((item) => item.provider === provider).map((item) => {
            const value = `${item.provider}/${item.modelId}`;
            return <button key={value} type="button" role="menuitem" aria-current={key === value ? 'true' : undefined}
              title={`${item.name} · ${item.provider} / ${item.modelId}`} onClick={() => void choose(value)}>
              <span className={styles.modelText}><strong>{item.name}</strong><small>{item.provider} · {item.modelId}</small></span>
              {key === value && <Icon name="check" size={15} />}
            </button>;
          })}
        </section>)}
        {!filtered.length && <p className={styles.empty}>没有匹配的模型</p>}
      </div>
      {conversation && <div className={styles.menuFoot}><button type="button" role="menuitem" onClick={() => void choose('__reapply__')}>重新应用当前模型的 Key 和地址</button></div>}
    </MenuSurface>}
  </>;
}

const descriptions: Record<ReviewMode, string> = {
  ask: '普通读写自动执行；高影响或无法确认影响时询问。',
  'ai-review': '高影响或不透明操作先由独立模型审核；不确定时询问。',
  permissive: '不透明操作可自动执行；已识别高影响仍询问，硬禁令和保护路径始终生效。',
  preauthorized: '仅在用户预先声明的范围内自动执行；范围外操作不执行。'
};
/** Modes a conversation may switch between in this menu; 'preauthorized' stays
 * host-level configuration because its scope is backend contract data. */
const conversationModes: readonly ReviewMode[] = ['ask', 'ai-review', 'permissive'];

export function PermissionPicker({ host, conversation, legacy, report }: {
  host?: HostView; conversation?: TaskView; legacy: boolean; report(error: string): void;
}): React.JSX.Element {
  const permissions = useMenuAnchor();
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const selectedMode = host ? conversation?.reviewModesByHost?.[host.id] ?? host.defaultMode : undefined;
  const unreviewed = typeof window !== 'undefined' && window.cloudhelm?.unreviewedSafety === true;
  async function choose(mode: ReviewMode): Promise<void> {
    if (!host || !conversation || savingRef.current || mode === selectedMode || unreviewed) return;
    savingRef.current = true; setSaving(true);
    try { await capture(() => window.cloudhelm.updateConversationReviewMode(conversation.id, host.id, mode), report); }
    finally { savingRef.current = false; setSaving(false); }
  }
  return <div className={styles.permissionControl}>
      <button type="button" className={`${styles.permissionTrigger} ${selectedMode === 'permissive' ? styles.permissive : ''}`} aria-label={selectedMode ? `权限选择，当前 ${reviewLabel[selectedMode]}` : '未授权远端操作'}
        aria-haspopup="menu" aria-expanded={!!permissions.anchor} disabled={!host || !conversation || legacy || host.archived || saving || unreviewed}
        title={unreviewed ? '免审模式已开启：安全审核已停用，档位切换不可用' : conversation ? '仅应用于当前对话的当前主机' : '新对话继承主机默认档位；发送后可切换当前对话的权限'} {...permissions.trigger}>
        <Icon name="shield" size={13} /><span>{saving ? '更新中…' : unreviewed ? '免审模式' : selectedMode ? reviewLabel[selectedMode] : '未授权远端操作'}</span>
        {host && <Icon name="chevron" size={11} />}
      </button>
    {permissions.anchor && host && conversation && <MenuSurface anchor={permissions.anchor} label="权限选择" placement="above" align="start" className={styles.picker} close={permissions.close}>
      <div className={styles.menuIntro}>仅当前对话 · {host.label}</div>
      {conversationModes.map((mode) => <button type="button" key={mode} role="menuitem"
        className={mode === 'permissive' ? styles.permissive : undefined}
        aria-current={selectedMode === mode ? 'true' : undefined} onClick={() => void choose(mode)}>
        <span className={styles.permissionText}><strong>{reviewLabel[mode]}</strong><small>{descriptions[mode]}</small></span>
        {selectedMode === mode && <Icon name="check" size={15} />}
      </button>)}
    </MenuSurface>}
  </div>;
}

export function ComposerFooter({ usage, compaction, pendingModel }: {
  compaction?: 'running' | 'complete' | 'failed'; usage?: ContextUsageView; pendingModel?: string;
}): React.JSX.Element {
  const context = useMenuAnchor();
  const { remaining, label: usageLabel, details } = contextUsagePresentation(usage, compaction);
  return <>
    <div className={styles.footer}>
      <button type="button" className={styles.contextTrigger} aria-label={`上下文用量，${usageLabel}`} aria-haspopup="menu" aria-expanded={!!context.anchor}
        title={details} {...context.trigger}>
        <svg width="15" height="15" viewBox="0 0 20 20" aria-hidden="true" className={styles.ring}>
          <circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" strokeWidth="2" opacity=".2" />
          {remaining !== null && <circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" strokeWidth="2" pathLength="100"
            strokeDasharray={`${remaining} 100`} transform="rotate(-90 10 10)" />}
        </svg><span>{usageLabel}</span>
      </button>
    </div>
    {pendingModel && <p className={styles.pending}>下一次请求使用 {pendingModel}</p>}
    {context.anchor && <MenuSurface anchor={context.anchor} label="上下文用量" placement="above" className={styles.picker} close={context.close}>
      <div className={styles.contextDetails}><strong>上下文窗口</strong><p>{details}</p>
        {usage && <small>{usage.model.modelId} · {usage.request > 0 ? `请求 #${usage.request}` : '发送准备'}</small>}
        <small>未扣除未发送草稿；输出预留和安全余量不可用于输入。整理完成也不保证释放空间，投递前仍需复核。</small>
      </div>
    </MenuSurface>}
  </>;
}
