/** 免审模式：仅由 CLOUDHELM_UNREVIEWED=1 显式开启的本地测试开关。
 * 开启后整套安全设施停用：SafetyGate 对每个操作直接放行（ruleId
 * `unreviewed-mode`，审批、复核、自审、只读诊断限制、脚本检查与通道校验
 * 全部跳过）；预检的重复拒绝/重放/能力/探测拦截跳过；未知结果不再暂停
 * 或限制后续写入；主机写锁不再拒绝新写（簿记仍记录未决结果）。审计继续
 * 记录放行与原判定依据。
 * 不设置该变量即保持完整审核链路；测试结束后应关闭开关并轮换凭据。 */
export const unreviewedMode = process.env.CLOUDHELM_UNREVIEWED === '1';
