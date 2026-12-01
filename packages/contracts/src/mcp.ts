export interface McpToolView {
  name: string;
  description?: string;
  digest: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
  allowed: boolean;
}

export interface McpStdioConnectorView {
  id: string;
  label: string;
  kind: 'stdio';
  command: string;
  args?: string[];
  /** Environment-variable names only; values live in the encrypted secret store. */
  envNames?: string[];
  cwd?: string;
  enabled: boolean;
  availableForConversation?: boolean;
  testedAt?: number;
  testFailed?: boolean;
  tools: McpToolView[];
}

export interface McpHttpConnectorView {
  id: string;
  label: string;
  kind: 'http';
  url: string;
  /** Header names only; values live in the encrypted secret store. */
  headerNames?: string[];
  enabled: boolean;
  availableForConversation?: boolean;
  testedAt?: number;
  testFailed?: boolean;
  tools: McpToolView[];
}

export type McpConnectorView = McpStdioConnectorView | McpHttpConnectorView;

export interface McpStdioConnectorDraft {
  label: string;
  kind: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  enabled?: boolean;
}

export interface McpHttpConnectorDraft {
  label: string;
  kind: 'http';
  url: string;
  headers?: Record<string, string>;
  enabled?: boolean;
}

export type McpConnectorDraft = McpStdioConnectorDraft | McpHttpConnectorDraft;

export type McpSettingsAction = { kind: 'add'; draft: McpConnectorDraft }
  | { kind: 'remove' | 'discover'; id: string }
  | { kind: 'enabled'; id: string; enabled: boolean }
  | { kind: 'allow'; id: string; name: string; digest: string; enabled: boolean };
