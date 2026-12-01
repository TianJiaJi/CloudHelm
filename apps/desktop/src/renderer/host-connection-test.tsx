import { useEffect, useRef, useState } from 'react';
import type { HostConnectionTestInput, HostConnectionTestResult, HostTestFailure } from '@cloudhelm/contracts';
import { errorMessage } from './error-presentation.js';
import styles from './ui.module.css';

const failures: Record<HostTestFailure, string> = {
  auth: '身份验证未通过。请核对账户、密码、私钥文件及私钥口令。',
  credentials: '请填写密码或私钥路径。更换地址、账户或私钥后，测试时需要重新填写对应凭据。',
  agent: '旧 SSH Agent 配置已停用。请选择密码或私钥认证后重新保存。',
  'key-file': '无法读取私钥文件。请重新选择文件，并确认本机有读取权限。',
  timeout: '服务器响应超时。请检查网络、端口和服务器上的 SSH 服务。',
  network: '无法建立 SSH 连接。请检查地址、端口、网络及跳板机的转发权限。',
  interactive: '服务器需要额外交互验证。请保存配置后正常连接，在登录弹窗中完成验证。',
  unknown: '连接测试未完成。请核对连接配置后重试。'
};

export function useHostConnectionTest(host: HostConnectionTestInput['host'], editingHostId: string | undefined, report: (value: string) => void, proxyPassword?: string | null) {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<HostConnectionTestResult | null>(null);
  const generation = useRef(0);
  const inFlight = useRef(false);
  useEffect(() => {
    generation.current += 1;
    setResult(null);
    return () => { generation.current += 1; };
  }, [host, editingHostId, proxyPassword]);
  async function test(): Promise<void> {
    if (inFlight.current) return;
    const current = generation.current;
    inFlight.current = true;
    setTesting(true); setResult(null);
    try {
      const { address, port, jumpHostId, connection } = host;
      const next = await window.cloudhelm.testHostConnection({ host: { address: address.trim(), port, jumpHostId, connection }, proxyPassword, editingHostId });
      if (generation.current === current) setResult(next);
    } catch (error) { if (generation.current === current) report(errorMessage(error)); }
    finally { inFlight.current = false; setTesting(false); }
  }
  return { testing, result, test };
}

export function HostConnectionTestStatus({ testing, result }: {
  testing: boolean; result: HostConnectionTestResult | null;
}): React.JSX.Element | null {
  if (testing) return <p role="status" className={styles.notice}>正在探测 SSH 服务，最长约 45 秒…</p>;
  if (!result) return null;
  if (result.status === 'success') return <p role="status" className={styles.notice}>
    SSH 服务可达（{result.latencyMs} ms）。{result.hostKey === 'changed' ? '服务器指纹与已保存的记录不同，请在正式连接时核对。' : '未验证用户名、密码或私钥。'}
  </p>;
  if (result.status === 'failed') return <p role="alert" className={styles.notice}>
    {result.stage === 'jump' ? '跳板机测试失败：' : '连接测试失败：'}{failures[result.code]}
  </p>;
  return <p role="status" className={styles.notice}>{result.changed ? '跳板机指纹已变化。' : '跳板机尚未建立信任。'}请先在主机列表正式连接跳板机，再测试目标；本次未绕过跳板机。</p>;
}
