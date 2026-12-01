import type { AgentSession } from '@earendil-works/pi-coding-agent';

/** Ceiling for extension shutdown handlers (MCP connection close) before the
 * session is disposed regardless, mirroring the startup wait budget. */
export const EXTENSION_SHUTDOWN_TIMEOUT_MS = 5000;

/** Embedded sessions built through createAgentSession() never emit
 * session_start on their own: pi binds extension events only in its CLI
 * modes via session.bindExtensions(). Calling it here with headless
 * bindings activates already-loaded extension factories — the MCP extension
 * connects its servers, registers mcp__* tools and arms the first-turn
 * startup wait. The no-op UI context keeps extension ui.notify() silent. */
export async function startHeadlessExtensions(session: AgentSession): Promise<void> {
  await session.bindExtensions({ mode: 'print' });
}

/** Mirrors pi's AgentSessionRuntime.dispose(): emit session_shutdown so
 * extensions release their resources (the MCP extension closes server child
 * processes), then dispose the session. Bounded so a stuck handler cannot
 * keep the session alive; handler failures never block disposal. */
export async function disposeWithExtensionShutdown(session: AgentSession,
  timeoutMs: number = EXTENSION_SHUTDOWN_TIMEOUT_MS): Promise<void> {
  try {
    if (session.extensionRunner.hasHandlers('session_shutdown')) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => resolve(), timeoutMs);
        session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
          .then(() => { clearTimeout(timer); resolve(); },
            () => { clearTimeout(timer); resolve(); });
      });
    }
  } finally {
    session.dispose();
  }
}
