import { useState } from 'react';
import type { McpConnectorDraft } from '@cloudhelm/contracts';
import { Button } from './ui/index.js';
import { SettingsModal } from './settings-modal.js';
import styles from './extension-settings.module.css';

function lines(text: string): string[] { return text.split('\n').map((line) => line.trim()).filter(Boolean); }
function assignments(text: string, separator: string): Record<string, string> {
  return Object.fromEntries(lines(text).map((line) => {
    const index = line.indexOf(separator);
    if (index < 1 || !line.slice(0, index).trim()) throw new Error('每行必须填写一个完整的键值对');
    return [line.slice(0, index).trim(), line.slice(index + 1).trim()];
  }));
}

export function McpConnectorForm({ close, save }: {
  close(): void; save(draft: McpConnectorDraft): Promise<void>;
}): React.JSX.Element {
  const [kind, setKind] = useState<'stdio' | 'http'>('http');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <SettingsModal title="添加 MCP 连接器" subtitle="保存不会启动进程或联网。请在列表中测试并选择要授权的工具。"
    close={close} busy={busy}>
    <div className={styles.actions} role="group" aria-label="传输方式">
      <Button aria-pressed={kind === 'http'} disabled={busy} onClick={() => setKind('http')}>Streamable HTTP</Button>
      <Button aria-pressed={kind === 'stdio'} disabled={busy} onClick={() => setKind('stdio')}>本地 stdio</Button>
    </div>
    <form className={styles.form} onSubmit={async (event) => {
      event.preventDefault();
      if (busy) return;
      const value = new FormData(event.currentTarget);
      const get = (name: string) => String(value.get(name) ?? '').trim();
      setError(''); setBusy(true);
      try {
        const base = { label: get('label'), enabled: false };
        const draft: McpConnectorDraft = kind === 'http'
          ? { ...base, kind, url: get('url'), headers: assignments(get('headers'), ':') }
          : { ...base, kind, command: get('command'), args: lines(get('args')),
            env: assignments(get('env'), '='), cwd: get('cwd') || undefined };
        await save(draft); close();
      } catch (cause) { setError(cause instanceof Error ? cause.message : '无法添加连接器'); }
      finally { setBusy(false); }
    }}>
      <label>连接器名称<input name="label" maxLength={64} required /></label>
      {kind === 'http' ? <>
        <label>地址（HTTPS 或回环 HTTP）<input name="url" placeholder="https://docs.example.com/mcp" maxLength={2048} required /></label>
        <label>请求头（选填，每行 Name: Value）<textarea name="headers" rows={3} maxLength={4096} spellCheck={false} /></label>
      </> : <>
        <label>可执行文件<input name="command" placeholder="npx" maxLength={512} required /></label>
        <label>参数（选填，每行一项）<textarea name="args" rows={3} maxLength={4096} spellCheck={false} /></label>
        <label>环境变量（选填，每行 NAME=VALUE）<textarea name="env" rows={3} maxLength={4096} spellCheck={false} /></label>
        <label>工作目录（选填）<input name="cwd" maxLength={1024} /></label>
      </>}
      <p className={styles.hint}>请仅配置可信的命令和地址。请求头与环境变量加密保存，不展开变量引用。</p>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <div className={styles.actions}><Button disabled={busy} onClick={close}>取消</Button><Button type="submit" variant="primary" disabled={busy}>保存配置</Button></div>
    </form>
  </SettingsModal>;
}
