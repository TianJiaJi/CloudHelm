import type { SafetyGate } from '@cloudhelm/application';
import type { OperationScope, PrivilegeMethod, ProposedOperation } from '@cloudhelm/core';
import type { RuntimeHost } from '@cloudhelm/contracts/runtime';
import type { PublishPackageView } from '@cloudhelm/contracts';

export type ElevationRoute = 'sudo' | 'su';
export interface ElevationChoice {
  operationId: string;
  command: string;
  cwd: string;
}

export interface PrivilegedTaskAccess {
  selectElevation?(host: RuntimeHost, operation: ElevationChoice, signal?: AbortSignal): Promise<ElevationRoute | null>;
  elevationConnectionGeneration?(hostId: string): number;
  previewPublishPackage?(host: RuntimeHost, plan: PublishPackageView, signal: AbortSignal): Promise<boolean>;
  openPublishCredentials?(host: RuntimeHost, plan: PublishPackageView, signal: AbortSignal, current: () => boolean):
    { signal: AbortSignal; close(): void } | undefined;
  revokePublishCredentials?(): void;
  request(host: RuntimeHost, command: string, cwd: string, reason: string, goal: string,
    gate: SafetyGate, signal?: AbortSignal, intent?: OperationScope['intent'], method?: PrivilegeMethod): Promise<
      { sessionId: string; method: 'ssh' | 'su'; runAs: 'root' }
      | { sessionId: string; method: 'sudo'; state: 'prepared'; loginAs: string; targetRunAs: 'root'; identityVerified: false }
      | { method: 'su'; runAs: 'root' }>;
  prepare?(operation: ProposedOperation): Promise<ProposedOperation>;
  sudoContexts?(): Array<{ sessionId: string; hostId: string; state: 'prepared'; loginAs: string; targetRunAs: 'root' }>;
  terminal(sessionId: string, hostId: string): string;
  scope(terminalId: string): Partial<OperationScope>;
  owns(terminalId: string): boolean;
  confirmed?(): Array<{ sessionId: string; hostId: string; method: 'ssh' | 'su'; runAs: 'root' }>;
  close(): void;
}
