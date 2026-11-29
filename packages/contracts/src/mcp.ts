export interface McpToolView {
  name: string;
  description?: string;
  digest: string;
  readOnlyHint: boolean;
  allowed: boolean;
}
export interface McpConnectorView {
  id: string;
  label: string;
  endpoint: string;
  enabled: boolean;
  tools: McpToolView[];
}
export interface McpConnectorDraft { label: string; endpoint: string }
export type McpSettingsAction = { kind: 'add'; draft: McpConnectorDraft }
  | { kind: 'remove' | 'discover'; id: string }
  | { kind: 'enabled'; id: string; enabled: boolean }
  | { kind: 'allow'; id: string; name: string; digest: string; enabled: boolean };
