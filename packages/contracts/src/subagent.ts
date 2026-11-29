export interface SubagentView {
  id: string;
  taskId: string;
  inputId: string;
  title: string;
  status: 'running' | 'completed' | 'failed' | 'stopped' | 'interrupted';
  startedAt: number;
  finishedAt?: number;
  result?: string;
}
