import type { SkillDraftInput } from '@cloudhelm/contracts';
import styles from './extension-settings.module.css';

export function skillInvocationLabel({ userInvocable, disableModelInvocation }: Pick<SkillDraftInput, 'userInvocable' | 'disableModelInvocation'>): string {
  if (userInvocable === false) return disableModelInvocation ? '不可调用' : '仅 AI 按需读取';
  return disableModelInvocation ? '仅手动添加' : '自动按需 / 手动';
}

export function SkillDocumentPreview({ draft }: { draft: SkillDraftInput }): React.JSX.Element {
  return <div>
    <p>{draft.description}</p>
    <p className={styles.hint}>调用方式：{skillInvocationLabel(draft)}</p>
    <details open><summary>SKILL.md 指令正文</summary><pre className={styles.code}>{draft.body}</pre></details>
    {draft.files?.length ? <>
      <p className={styles.hint}>附属文件（{draft.files.length}） · 脚本会作为文本随技能保存，不会在预览或安装时运行。</p>
      {draft.files.map((file) => <details key={file.path}><summary><code>{file.path}</code></summary>
        <pre className={styles.code}>{file.content}</pre></details>)}
    </> : <p className={styles.hint}>没有附属文件</p>}
  </div>;
}
