/** v1.5 P8 subagent resource contracts: the enabled MCP servers and the
 * published, enabled CloudHelm skills a subagent session automatically
 * receives. Validation authority lives in `@cloudhelm/core`
 * (subagent-resources); this file carries the cross-process projection, kept
 * in lockstep by tests. */

import type { SkillFile, SkillInvocation } from './skills.js';

/** Resolved stdio server (npx/uvx style): env values are literal, never
 * `${VAR}`-expanded, and stay in main/utility process memory only. */
export interface SubagentMcpStdioServer {
  toolApprovals?: { name: string; digest: string }[];
  id: string;
  label: string;
  kind: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface SubagentMcpHttpServer {
  toolApprovals?: { name: string; digest: string }[];
  id: string;
  label: string;
  kind: 'http';
  url: string;
  headers?: Record<string, string>;
}

export type SubagentMcpServer = SubagentMcpStdioServer | SubagentMcpHttpServer;

export interface SubagentSkillDocument extends SkillInvocation {
  id: string;
  description: string;
  body: string;
  /** Reviewed auxiliary text files (W2b); materialized inside subagent
   * workspaces only, never injected into the main agent's context. */
  files?: SkillFile[];
}

export interface SubagentResourceSnapshot {
  mcpServers: SubagentMcpServer[];
  skills: SubagentSkillDocument[];
}
