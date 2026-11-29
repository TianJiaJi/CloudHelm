export interface SkillSelection {
  id: string;
  version: number;
  digest: string;
}
export interface SkillView extends SkillSelection {
  description: string;
  enabled: boolean;
  source?: 'agent' | 'local';
}
export interface SkillDraftInput { id: string; description: string; body: string }
export interface SkillDraftView extends SkillDraftInput {
  taskId: string;
  digest: string;
  expiresAt: number;
}
export interface SkillDocumentView extends SkillView { body: string }
export type SkillWrite = { kind: 'save'; draft: SkillDraftInput; expected?: SkillSelection } | { kind: 'delete'; expected: SkillSelection };
export interface SkillDraftDecision { id: string; taskId: string; digest: string; approve: boolean }
