/** Subagent receipt (v1.5): the structured hand-off every subagent must
 * settle with `submit_handoff`. The receipt is the sole content source for
 * the ledger `receipt` field and the delegate_wait tool result. Validation
 * failures surface as isError so the subagent self-corrects; nothing is
 * silently downgraded. The contracts layer carries a structurally identical
 * projection; this module is the validation authority. */

export const SUBAGENT_RECEIPT_MAX_ARTIFACTS = 128;
export const SUBAGENT_RECEIPT_MAX_ITEMS = 64;
export const SUBAGENT_RECEIPT_PATH_MAX = 4096;
export const SUBAGENT_RECEIPT_TEXT_MAX = 20_000;
export const SUBAGENT_RECEIPT_ITEM_MAX = 8000;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

export interface SubagentArtifactPushReceipt {
  status: 'uploaded' | 'exists' | 'denied' | 'failed';
  remotePath: string;
  bytes: number;
  sha256: string;
}

export interface SubagentPrepareReceiptArtifact {
  path: string;
  bytes: number;
  sha256: string;
  push?: SubagentArtifactPushReceipt;
}

export interface SubagentPrepareReceipt {
  kind: 'prepare';
  artifacts: SubagentPrepareReceiptArtifact[];
  verification: { checks: string[]; results: string };
  modifications: string[];
}

export interface SubagentResearchReceipt {
  kind: 'research';
  conclusion: string;
  evidence: string[];
  alternatives: string[];
  validity: string;
}

export type SubagentReceipt = SubagentPrepareReceipt | SubagentResearchReceipt;

export class SubagentReceiptError extends Error {
  constructor(readonly issue: string) {
    super(`子代理收据不符合结构约束：${issue}`);
    this.name = 'SubagentReceiptError';
  }
}

function fail(issue: string): never {
  throw new SubagentReceiptError(issue);
}

function text(value: unknown, field: string, max: number, min: number): string {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    fail(`${field} 必须是 ${min}-${max} 字符的字符串`);
  }
  return value;
}

function count(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(`${field} 必须是非负安全整数`);
  }
  return value;
}

function digest(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SHA256_PATTERN.test(value)) {
    fail(`${field} 必须是小写十六进制 sha256`);
  }
  return value;
}

function items(value: unknown, field: string, max: number): string[] {
  if (!Array.isArray(value) || value.length > max) {
    fail(`${field} 必须是最多 ${max} 项的字符串数组`);
  }
  return value.map((entry) => text(entry, `${field} 项`, SUBAGENT_RECEIPT_ITEM_MAX, 0));
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${field} 必须是对象`);
  }
  return value as Record<string, unknown>;
}

function exactFields(value: Record<string, unknown>, fields: string[], label: string): void {
  if (Object.keys(value).some((key) => !fields.includes(key))) {
    fail(`${label} 含未知字段`);
  }
}

function assertPushResult(value: unknown, field: string): asserts value is SubagentArtifactPushReceipt {
  const push = object(value, field);
  exactFields(push, ['status', 'remotePath', 'bytes', 'sha256'], field);
  if (push.status !== 'uploaded' && push.status !== 'exists' && push.status !== 'denied' && push.status !== 'failed') {
    fail(`${field}.status 必须是 uploaded/exists/denied/failed`);
  }
  text(push.remotePath, `${field}.remotePath`, SUBAGENT_RECEIPT_PATH_MAX, 1);
  count(push.bytes, `${field}.bytes`);
  digest(push.sha256, `${field}.sha256`);
}

function assertPrepareReceipt(value: unknown): asserts value is SubagentPrepareReceipt {
  const receipt = object(value, '备货收据');
  exactFields(receipt, ['kind', 'artifacts', 'verification', 'modifications'], '备货收据');
  const artifacts = receipt.artifacts;
  if (!Array.isArray(artifacts) || artifacts.length > SUBAGENT_RECEIPT_MAX_ARTIFACTS) {
    fail(`artifacts 必须是最多 ${SUBAGENT_RECEIPT_MAX_ARTIFACTS} 项的数组`);
  }
  artifacts.forEach((entry) => {
    const artifact = object(entry, 'artifacts 项');
    exactFields(artifact, ['path', 'bytes', 'sha256', 'push'], 'artifacts 项');
    text(artifact.path, 'artifacts.path', SUBAGENT_RECEIPT_PATH_MAX, 1);
    count(artifact.bytes, 'artifacts.bytes');
    digest(artifact.sha256, 'artifacts.sha256');
    if (artifact.push !== undefined) assertPushResult(artifact.push, 'artifacts.push');
  });
  const verification = object(receipt.verification, 'verification');
  exactFields(verification, ['checks', 'results'], 'verification');
  items(verification.checks, 'verification.checks', SUBAGENT_RECEIPT_MAX_ITEMS);
  text(verification.results, 'verification.results', SUBAGENT_RECEIPT_TEXT_MAX, 1);
  items(receipt.modifications, 'modifications', SUBAGENT_RECEIPT_MAX_ARTIFACTS);
}

function assertResearchReceipt(value: unknown): asserts value is SubagentResearchReceipt {
  const receipt = object(value, '调查收据');
  exactFields(receipt, ['kind', 'conclusion', 'evidence', 'alternatives', 'validity'], '调查收据');
  text(receipt.conclusion, 'conclusion', SUBAGENT_RECEIPT_TEXT_MAX, 1);
  items(receipt.evidence, 'evidence', SUBAGENT_RECEIPT_MAX_ITEMS);
  items(receipt.alternatives, 'alternatives', SUBAGENT_RECEIPT_MAX_ITEMS);
  text(receipt.validity, 'validity', SUBAGENT_RECEIPT_ITEM_MAX, 1);
}

/** Pure structural validation; rejects unknown fields so receipts stay
 * closed-world and later readers never meet undocumented data. */
export function assertSubagentReceipt(value: unknown): asserts value is SubagentReceipt {
  const receipt = object(value, '收据');
  if (receipt.kind === 'prepare') return assertPrepareReceipt(receipt);
  if (receipt.kind === 'research') return assertResearchReceipt(receipt);
  fail('kind 必须是 prepare 或 research');
}
