import { canSetModel } from '@shared/agent-models';
import { agentProgramOf } from '@shared/agent-programs';
import { hasModelChoice, useAgentModels } from '../app/agent-models-query';
import { errorText } from '../util';
import { Combobox, type ComboboxGroup } from './ui';

interface Props {
    /** The command of the agent. Its program gives the list of the models. */
    command: string;
    /** The saved model. Undefined: the agent uses its own setting. */
    model: string | undefined;
    /** The tooltip when the user can select a model. */
    hint: string;
    'aria-label'?: string;
    onChange(model: string | undefined): void;
}

/** The models of an agent, from the agent program. A saved model that is not in the list shows as not available. */
export function ModelSelect({ command, model, hint, 'aria-label': label = 'Model', onChange }: Props) {
    const choice = hasModelChoice(command);
    const models = useAgentModels(command);
    const items = (models.data ?? []).map(item => ({ value: item.id, label: item.label }));
    if (model && !items.some(item => item.value === model)) {
        // Without a list (it is loading or it failed), ShipWarden cannot check the saved model. It shows the name only.
        if (models.data) items.push({ value: model, label: `${model} (not available)` });
        else if (!models.isFetching) items.push({ value: model, label: model });
    }
    const groups: ComboboxGroup[] = [{ label: '', items: [{ value: '', label: 'Own setting' }, ...items] }];
    const title = !choice
        ? canSetModel(agentProgramOf(command))
            ? 'The command sets the model.'
            : 'ShipWarden sets a model only for Claude Code and Codex.'
        : models.isError
          ? `ShipWarden did not get the models of the agent. ${errorText(models.error)}`
          : hint;
    return (
        <Combobox
            aria-label={label}
            value={choice ? (model ?? '') : ''}
            groups={groups}
            placeholder={models.isFetching ? 'Loading models…' : 'Own setting'}
            searchPlaceholder="Search models"
            disabled={!choice}
            title={title}
            onChange={value => onChange(value || undefined)}
        />
    );
}
