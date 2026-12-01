import { useEffect, useId, useRef, useState } from 'react';
import type { LocalScope, McpConnectorView, SkillView } from '@cloudhelm/contracts';
import { useMenuAnchor } from './composer-controls.js';
import { ComposerMenuFlyout } from './composer-menu-flyout.js';
import { useUi } from './store.js';
import { Icon, type IconName } from './ui-helpers.js';
import { MenuDivider, MenuItem, MenuSurface } from './ui/index.js';
import styles from './agent-composer.module.css';

type Branch = 'skills' | 'mcp';
const branches: { id: Branch; label: string; icon: IconName }[] = [
  { id: 'skills', label: '技能', icon: 'file' }, { id: 'mcp', label: 'MCP', icon: 'settings' }
];

export function ComposerAddMenu({ disabled, skillsAllowed, selected, addSkill, attach, mcpIds, chooseMcp }: {
  disabled: boolean; skillsAllowed: boolean; selected: readonly SkillView[];
  addSkill(skill: SkillView): void; attach(kind: LocalScope['kind']): Promise<void>;
  mcpIds?: readonly string[]; chooseMcp?: (ids: string[] | undefined) => void;
}): React.JSX.Element {
  const menu = useMenuAnchor();
  const flyoutId = useId();
  const [branch, setBranch] = useState<{ id: Branch; anchor: HTMLButtonElement; focus: boolean }>();
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [query, setQuery] = useState('');
  const [skills, setSkills] = useState<SkillView[]>();
  const [failed, setFailed] = useState(false);
  const [connectors, setConnectors] = useState<McpConnectorView[]>();
  const [mcpError, setMcpError] = useState(false);
  const showSkills = branch?.id === 'skills';
  useEffect(() => {
    if (!showSkills) return;
    let active = true;
    void window.cloudhelm.listSkills().then((items) => { if (active) setSkills(items); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [showSkills]);
  const showMcp = branch?.id === 'mcp';
  useEffect(() => {
    if (!showMcp) return;
    let active = true;
    void window.cloudhelm.listMcpConnectors().then((items) => { if (active) setConnectors(items); })
      .catch(() => { if (active) setMcpError(true); });
    return () => { active = false; };
  }, [showMcp]);
  useEffect(() => () => clearTimeout(leaveTimer.current), []);
  function closeBranch(restoreFocus = false): void {
    clearTimeout(leaveTimer.current);
    if (restoreFocus) branch?.anchor.focus({ preventScroll: true });
    setBranch(undefined); setQuery(''); setSkills(undefined); setFailed(false); setConnectors(undefined); setMcpError(false);
  }
  function close(): void { menu.close(); closeBranch(); }
  function setOpen(id: Branch, anchor: HTMLButtonElement, focus: boolean): void {
    clearTimeout(leaveTimer.current);
    if (branch?.id === id && !focus) return;
    if (branch?.id !== id) { setQuery(''); setSkills(undefined); setFailed(false); setConnectors(undefined); setMcpError(false); }
    setBranch({ id, anchor, focus });
  }
  function settings(section: 'skills' | 'mcp'): void { close(); useUi.getState().setSettingsOpen(true, section); }
  const filter = query.trim().toLowerCase();
  const visible = skills?.filter((skill) => skill.enabled && skill.userInvocable !== false && `${skill.id} ${skill.description}`.toLowerCase().includes(filter));
  return <div className={styles.attachControl}>
    <button type="button" aria-label="添加本地资料" title="添加本地资料或扩展" disabled={disabled}
      aria-haspopup="menu" aria-expanded={!!menu.anchor} {...menu.trigger}><Icon name="plus" size={18} /></button>
    {menu.anchor && <MenuSurface anchor={menu.anchor} positionAnchor={menu.anchor.closest('form')}
      label="添加本地资料" placement="above" align="start" close={close} className={styles.cascadeRoot}>
      <div onPointerEnter={() => clearTimeout(leaveTimer.current)} onPointerLeave={(event) => {
        if (event.pointerType !== 'mouse' || branch?.focus) return;
        leaveTimer.current = setTimeout(() => closeBranch(), 140);
      }}>
        <div role="presentation" onPointerEnter={() => closeBranch()}>
          <MenuItem label="选择文件" icon="file" onSelect={() => void attach('file')} />
          <MenuItem label="选择目录" icon="folder" onSelect={() => void attach('directory')} />
        </div>
        <MenuDivider />
        {branches.map(({ id, label, icon }) => <button key={id} type="button" role="menuitem" aria-haspopup="menu"
          aria-expanded={branch?.id === id} aria-controls={branch?.id === id ? flyoutId : undefined}
          onPointerEnter={(event) => { if (event.pointerType === 'mouse') setOpen(id, event.currentTarget, false); }}
          onClick={(event) => { event.stopPropagation(); setOpen(id, event.currentTarget, true); }}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowRight') return;
            event.preventDefault(); setOpen(id, event.currentTarget, true);
          }}><Icon name={icon} size={13} /><span>{label}</span><Icon name="chevron" size={12} /></button>)}
        {branch && <ComposerMenuFlyout anchor={branch.anchor} id={flyoutId} focus={branch.focus} close={closeBranch}
          label={branch.id === 'skills' ? '选择技能' : 'MCP 操作'}>
          {branch.id === 'skills' ? <>
            <input className={styles.skillSearch} type="search" aria-label="搜索技能" placeholder="搜索技能…"
              value={query} onChange={(event) => setQuery(event.target.value)} />
            {visible?.map((skill) => <MenuItem key={skill.id} label={skill.id} title={skill.description} icon="file"
              disabled={disabled || !skillsAllowed || selected.some(({ id }) => id === skill.id) || selected.length >= 2}
              onSelect={() => addSkill(skill)} />)}
            {!visible?.length && <p className={styles.skillMenuHint}>{failed ? '无法读取技能目录' : !skills ? '正在加载技能…' : '没有可选技能'}</p>}
            {!skillsAllowed && <p className={styles.skillMenuHint}>当前轮结束后可添加技能。</p>}
            <MenuDivider />
            <MenuItem label="管理技能" icon="settings" onSelect={() => settings('skills')} />
          </> : <>
            <p className={styles.skillMenuHint}>{chooseMcp ? '新对话 · 自动加载或指定连接器' : '以下为当前设置。已有对话不能更换 MCP 范围。'}</p>
            {chooseMcp && <>
              <MenuItem label={mcpIds === undefined ? '自动加载（当前）' : '切换为自动加载'} icon={mcpIds === undefined ? 'check' : 'settings'}
                onSelect={() => chooseMcp(undefined)} />
              <MenuItem label={mcpIds?.length === 0 ? '不加载 MCP（当前）' : '不加载 MCP'} icon={mcpIds?.length === 0 ? 'check' : 'close'}
                onSelect={() => chooseMcp([])} />
              <MenuDivider />
            </>}
            {mcpError ? <p className={styles.skillMenuHint} role="status">无法读取连接器列表</p>
              : !connectors ? <p className={styles.skillMenuHint} role="status">正在读取连接器…</p>
                : !connectors.length && <p className={styles.skillMenuHint}>尚未配置连接器</p>}
            {connectors?.map((connector) => {
              const { id, label, availableForConversation } = connector;
              const picked = !!mcpIds?.includes(id);
              const hint = !availableForConversation ? (connector.testFailed ? '测试失败' : connector.enabled ? '未就绪' : '已停用')
                : picked ? '已选' : '可用';
              return <MenuItem key={id} label={label} icon={picked ? 'check' : 'server'} hint={hint} hintMuted={!availableForConversation}
                disabled={!chooseMcp || (!availableForConversation && !picked)} onSelect={() => {
                  if (chooseMcp) chooseMcp(picked ? mcpIds!.filter((value) => value !== id) : [...(mcpIds ?? []), id]);
                }} />;
            })}
            <MenuDivider />
            <MenuItem label="MCP 设置" icon="settings" onSelect={() => settings('mcp')} />
          </>}
        </ComposerMenuFlyout>}
      </div>
    </MenuSurface>}
  </div>;
}
