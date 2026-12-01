export interface SkillFile { path: string; content: string }
export interface SkillSelection {
  id: string;
  version: number;
  digest: string;
}
export interface SkillInvocation { userInvocable?: boolean; disableModelInvocation?: boolean }
export interface SkillView extends SkillSelection, SkillInvocation {
  description: string;
  enabled: boolean;
  source?: 'agent' | 'local';
}
export interface SkillDraftInput extends SkillInvocation { id: string; description: string; body: string; files?: SkillFile[] }
export interface SkillDraftView extends SkillDraftInput {
  taskId: string;
  digest: string;
  expiresAt: number;
  /** Provenance of the proposal, e.g. 'main' or 'subagent:{agentId}'. */
  origin?: string;
}
export interface SkillDocumentView extends SkillView { body: string; files?: SkillFile[] }
export type SkillWrite = { kind: 'save'; draft: SkillDraftInput; expected?: SkillSelection } | { kind: 'delete'; expected: SkillSelection };
export interface SkillDraftDecision { id: string; taskId: string; digest: string; approve: boolean }

/** Phase-1 directory scan (W2b): candidate metadata only — no raw paths cross
 * to the renderer; the main process keeps the scan session keyed by scanId. */
export interface SkillImportCandidateView {
  name: string;
  description: string;
  fileCount: number;
  totalBytes: number;
  warnings: string[];
}
export interface SkillImportScanView {
  scanId: string;
  mode: 'single' | 'repository';
  candidates: SkillImportCandidateView[];
  warnings: string[];
}
/** Phase-2 read: one entry per requested candidate; draft is undefined when
 * reading failed, with the reason in error and skip notes in warnings. */
export interface SkillImportDraftView {
  name: string;
  draft?: SkillDraftInput;
  warnings: string[];
  error?: string;
}
