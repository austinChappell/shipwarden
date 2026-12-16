import { agentProgramOf } from './agent-programs';
import { agentForRepo, type AgentDefinition, type AppSettings } from './settings';

/**
 * Returns the agent of one review run, and the model for it.
 * The agent of `agentId` applies. Without it, or for an agent that the user removed, the agent of the repository applies.
 * A model belongs to one program: "opus" is not a model of Codex. Thus the model applies only in these cases:
 * - The agent of `agentId` exists.
 * - `agentId` is missing, and the agent of the repository has the same program as the default agent. The settings page
 *   lists the models of the default agent for a reviewer without its own agent.
 */
export function reviewAgent(
    settings: AppSettings,
    repoPath: string | undefined,
    request: { agentId?: unknown; model?: unknown }
): { agent: AgentDefinition; model?: string } {
    const model = typeof request.model === 'string' && request.model.trim() ? request.model.trim() : undefined;
    const own = typeof request.agentId === 'string' ? settings.agents.find(item => item.id === request.agentId) : undefined;
    const agent = own ?? agentForRepo(settings, repoPath);
    const program = (item: AgentDefinition) => agentProgramOf(item.command.trim());
    const fits = own ? true : !request.agentId && program(agent) === program(agentForRepo(settings, undefined));
    return model && fits ? { agent, model } : { agent };
}
