/** v1.5 P8 subagent resource contracts: the enabled MCP servers and the
 * published, enabled CloudHelm skills a subagent session automatically
 * receives. Validation authority lives in `@cloudhelm/core`
 * (subagent-resources); this file carries the cross-process projection, kept
 * in lockstep by tests. */

export interface SubagentMcpServer {
  id: string;
  label: string;
  endpoint: string;
}

export interface SubagentSkillDocument {
  id: string;
  description: string;
  body: string;
}

export interface SubagentResourceSnapshot {
  mcpServers: SubagentMcpServer[];
  skills: SubagentSkillDocument[];
}
