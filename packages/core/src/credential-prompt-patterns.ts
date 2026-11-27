/** Credential prompt detection (spec v1.3 §5): a pure pattern table over the
 * trailing output of a job. Matching yields only a stable id — prompt bytes are
 * never copied into events, snapshots, or logs, and the answer channel stays
 * with the pending operation's private credential path. */

export interface CredentialPromptPattern {
  id: string;
  pattern: RegExp;
}

/** Trailing window scanned per output chunk; prompts live at stream end. */
export const CREDENTIAL_PROMPT_SCAN_CHARS = 256;

export const CREDENTIAL_PROMPT_PATTERNS: readonly CredentialPromptPattern[] = [
  { id: 'sudo-password', pattern: /\[sudo\] password[^\n]*$/iu },
  { id: 'password-for', pattern: /password for [^\n]{1,80}[:：]\s*$/iu },
  { id: 'password', pattern: /(?:^|\n)[^\n]{0,64}(?:enter |input )?password[:：]\s*$/iu },
  { id: 'passphrase', pattern: /(?:^|\n)[^\n]{0,64}(?:enter )?passphrase(?: for [^\n]{1,80})?[:：]?\s*$/iu },
  { id: '密码', pattern: /(?:^|\n)[^\n]{0,64}(?:请输入)?密码[:：]?\s*$/u }
];

/** Returns the matched pattern id when the text currently ends with a live
 * credential prompt; undefined once any further output answered or replaced it. */
export function matchCredentialPrompt(text: string): string | undefined {
  const window = text.length > CREDENTIAL_PROMPT_SCAN_CHARS ? text.slice(-CREDENTIAL_PROMPT_SCAN_CHARS) : text;
  for (const entry of CREDENTIAL_PROMPT_PATTERNS) if (entry.pattern.test(window)) return entry.id;
  return undefined;
}
