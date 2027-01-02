import { preloadAgent, stopAgent, unloadAgent, type AgentDevice, type AgentResources } from './localAgentApi';
import { errorMessage } from './projectApi';

// Manual loads outlive the settings overlay. Never infer ownership from the
// runtime's loading state: it can also belong to a chat or a startup preload.
type AgentAction = { id: string; loading: boolean; cancelling?: boolean; cancelFailed?: boolean };
type AgentActionState = { action?: AgentAction; error?: string };
let state: AgentActionState = {};
const listeners = new Set<() => void>();

export const getSettingsAgentAction = () => state;
export function subscribeSettingsAgentAction(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function publish(next: AgentActionState) {
  state = next;
  for (const listener of listeners) listener();
}

export async function runSettingsAgentAction(device: AgentDevice | null, resources: AgentResources) {
  if (state.action) return;
  const id = crypto.randomUUID();
  publish({ action: { id, loading: device !== null } });
  let error: string | undefined;
  try {
    if (device === null) await unloadAgent();
    else await preloadAgent(id, device, resources);
  } catch (cause) {
    const code = errorMessage(cause, '');
    if (code !== 'cancelled') error = code || 'failed';
  } finally {
    if (getSettingsAgentAction().action?.id === id) publish(error ? { error } : {});
  }
}

export async function cancelSettingsAgentLoad(id: string) {
  const action = state.action;
  if (action?.id !== id || !action.loading || action.cancelling) return;
  publish({ action: { ...action, cancelling: true, cancelFailed: false } });
  try {
    // Keep ownership until preloadAgent settles, even if stop returns first.
    await stopAgent(id);
  } catch {
    if (getSettingsAgentAction().action?.id === id) {
      publish({ action: { ...action, cancelling: false, cancelFailed: true } });
    }
  }
}
