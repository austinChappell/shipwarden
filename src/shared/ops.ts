/**
 * The operations of ShipWarden: the actions that the `shipwarden` CLI and the MCP server both give. Each operation has
 * one spec here. The CLI makes its commands from the specs, and the MCP server makes its tools from the specs, so the
 * two always have the same actions.
 *
 * - The CLI words are the parts of the name: "plan.step.add" is `shipwarden plan step add`.
 * - The MCP tool name has "_" in place of ".": "plan.step.add" is the tool `plan_step_add`.
 *
 * To add an action of the UI to the CLI and the MCP server, add a spec here and a handler in `src/main/ops`.
 *
 * The functions of this module use no Electron API. The app, the CLI, and the tests use them.
 */

import { CONFLICT_CHOICES } from './merge-conflict';
import { REVIEW_STRICTNESS_LEVELS } from './review-strictness';

/** The type of a value. "strings" is a list of texts. "json" is any JSON value, for example an automation. */
export type OpParamType = 'string' | 'number' | 'boolean' | 'strings' | 'json';

export interface OpParam {
    /** The name in the input, in camelCase. The CLI flag is the kebab-case form, for example --delete-branch. */
    name: string;
    type: OpParamType;
    description: string;
    required?: boolean;
    /** The values that the param accepts. */
    enum?: readonly string[];
    /**
     * True: the value is a folder of a worktree or a repository, for example a path, a name, or a list of them. For a
     * request from an SSH host, the app reads an absolute path as a path on that host (`hostPaths`).
     */
    path?: boolean;
    /**
     * True: the CLI also takes the value as a word after the command, in the order of the params. The last positional
     * param gets all the words that are left, so a prompt needs no quotes.
     */
    positional?: boolean;
}

/**
 * "read": the operation changes nothing. It needs no approval.
 * "write": the operation changes something. The user approves it the first time in each worktree.
 * "confirm": the operation is difficult to undo, for example a merge. The user approves each call.
 */
export type OpKind = 'read' | 'write' | 'confirm';

export interface OpSpec {
    /** The name, for example "plan.step.add". */
    name: string;
    /** A short title for the approval dialog and the MCP tool list. */
    title: string;
    description: string;
    kind: OpKind;
    params: readonly OpParam[];
    /**
     * The ID of the approval in the approval file. Undefined: the name. The commands of the first CLI version keep
     * their IDs, so the approvals that the user gave stay valid.
     */
    approval?: string;
    /** False: the MCP server does not give this operation as a tool, because a tool of the MCP server does the same. */
    mcp?: boolean;
}

const WORKTREE: OpParam = {
    name: 'worktree',
    path: true,
    type: 'string',
    description: 'The worktree: its path, its branch, or its name. Without it, the operation uses the current worktree.'
};
const TIMEOUT: OpParam = { name: 'timeout', type: 'number', description: 'The longest time to wait, in seconds. The default is 30 minutes.' };
const WAIT: OpParam = { name: 'wait', type: 'boolean', description: 'True waits until the agent finishes its turn.' };
const PLAN: OpParam = { name: 'plan', type: 'string', required: true, positional: true, description: 'The plan: its ID or its title.' };
const STEP: OpParam = {
    name: 'step',
    type: 'string',
    required: true,
    positional: true,
    description: 'The step: its ID, its number (1 is the first step), or its title.'
};
const GROUP: OpParam = {
    name: 'group',
    type: 'string',
    required: true,
    positional: true,
    description: 'The PR group: its ID, its name, or the ID or the title of its plan.'
};
const CHAT_TARGET: readonly OpParam[] = [
    { name: 'plan', type: 'string', description: 'The plan of the chat: its ID or its title. Give the plan or the group.' },
    {
        name: 'group',
        type: 'string',
        description: 'The PR group of the chat: its ID, its name, or the ID or the title of its plan. Give the plan or the group.'
    }
];
const CONFLICT_FILE: OpParam = {
    name: 'file',
    type: 'string',
    required: true,
    positional: true,
    description: 'The file with the merge conflict, relative to the worktree.'
};
const FACTORY: OpParam = { name: 'factory', type: 'string', required: true, positional: true, description: 'The factory: its ID or its name.' };
const AUTOMATION: OpParam = { name: 'automation', type: 'string', required: true, positional: true, description: 'The automation: its ID or its name.' };
const PR_NUMBER: OpParam = {
    name: 'number',
    type: 'number',
    positional: true,
    description: 'The number of the pull request. Without it, the operation uses the pull request of the branch of the worktree.'
};
const PR_REPO: OpParam = {
    name: 'repo',
    path: true,
    type: 'string',
    description: 'The repository of the pull request: a folder of a ShipWarden project, its name, or "owner/name". Without it, the repository of the worktree.'
};
const PR_PARAM: OpParam = { name: 'pr', type: 'string', description: 'The pull request: its web address, or "owner/name#number".' };
const TASK: OpParam = { name: 'task', type: 'string', description: 'The ID of the task. Without it, the operation uses the task of the worktree.' };
const CONNECTION: OpParam = {
    name: 'connection',
    type: 'string',
    description: 'The task manager connection: its ID or its name. Without it, the connection of the worktree task or the selected connection.'
};
const PROJECT: OpParam = {
    name: 'project',
    type: 'string',
    description: 'The project: its ID or its name. Without it, the project of the current repository.'
};

const SCRIPT_REPO: OpParam = {
    name: 'repo',
    path: true,
    type: 'string',
    description: 'The repository: its folder or its folder name. Without it, the current repository.'
};
const SCRIPT_NOTIFY: OpParam = {
    name: 'notify',
    type: 'boolean',
    description:
        'True shows a macOS notification when the script ends. False shows no notification. The default is true. A script that the user stops never shows a notification.'
};

const STEP_FIELDS: readonly OpParam[] = [
    { name: 'title', type: 'string', description: 'The title of the step.' },
    { name: 'description', type: 'string', description: 'The work of the step, in Markdown. The agent of the step gets it in its prompt.' },
    {
        name: 'repo',
        type: 'string',
        path: true,
        description:
            'The repository of the step: its folder, its sw-ssh:// path on an SSH host, or its folder name. It must be in the project of the plan. When two repositories have the same folder name, give the full path.'
    },
    { name: 'summary', type: 'string', description: 'A short text about the step for the user.' },
    { name: 'pullRequest', type: 'boolean', description: 'True opens a pull request when the step is done. The default is true.' },
    { name: 'skip', type: 'boolean', description: 'True: the plan does not run the step.' },
    { name: 'reviewed', type: 'boolean', description: 'True marks the step as reviewed. A draft plan runs only when all its steps are reviewed.' }
];

const PLAN_OPTIONS: readonly OpParam[] = [
    { name: 'idea', type: 'string', description: 'The idea of the plan, in Markdown.' },
    { name: 'draftPullRequests', type: 'boolean', description: 'True opens the pull requests of the steps as drafts.' },
    { name: 'stack', type: 'boolean', description: 'True stacks the steps of one repository: each branch starts from the branch of the step before it.' },
    { name: 'keepAgents', type: 'boolean', description: 'True keeps the agent of a step after the step is done.' },
    {
        name: 'watchCi',
        type: 'boolean',
        description: 'True: the agent of a step fixes the failed checks of its pull request. It applies only with keepAgents.'
    },
    { name: 'prGroup', type: 'boolean', description: 'True puts the pull requests of the plan in a PR group. The default is true.' }
];

export const OPS: readonly OpSpec[] = [
    /* Status, worktrees, and agents ---------------------------------------------------------------------------------- */
    {
        name: 'status',
        title: 'Show the status',
        description: 'Shows the app, the current worktree, and the number of agents.',
        kind: 'read',
        params: [],
        mcp: false
    },
    {
        name: 'project.list',
        title: 'List the projects',
        description: 'Lists the ShipWarden projects and the folders of their repositories.',
        kind: 'read',
        params: []
    },
    {
        name: 'project.repo.add',
        title: 'Add a repository to a project',
        description:
            'Adds the repository of a folder to a project. The folder is on this Mac, or on an SSH host of Settings › Hosts. Without "host", the folder is on the machine that sends the request: this Mac, or the SSH host of the agent or of the shipwarden command. A folder without git goes into the project as it is. The host must be connected.',
        kind: 'write',
        params: [
            {
                name: 'folder',
                path: true,
                type: 'string',
                required: true,
                positional: true,
                description: 'The absolute path of the folder. With "host", the path on the host. A sw-ssh://<host id>/<path> URI is also permitted.'
            },
            {
                name: 'host',
                type: 'string',
                description:
                    'The SSH host of the folder: its ID, its name, or its alias. Without it, the folder is on the machine that sends the request: this Mac, or the SSH host of the agent or of the shipwarden command.'
            },
            { ...PROJECT, description: 'The project: its ID or its name. Without it, the project of the current repository, else the only project.' }
        ]
    },
    {
        name: 'project.repo.clone',
        title: 'Clone a repository into a project',
        description:
            'Clones a repository and adds the clone to a project. Without "host", the clone is on this Mac in the code folder of Settings › Worktrees. When a project has a clone on this Mac, the operation uses that clone. With "host", git clone runs on the SSH host. The clone then uses the network and the git login of the host. The host must be connected. When the folder of the clone exists and has the same repository, the operation uses that folder.',
        kind: 'write',
        params: [
            {
                name: 'repo',
                type: 'string',
                required: true,
                positional: true,
                description:
                    'The repository: "owner/name" or the web address of a GitHub repository. For a different code host, the repository ID, for example "gitlab:group/name".'
            },
            { name: 'host', type: 'string', description: 'The SSH host of the clone: its ID, its name, or its alias. Without it, the clone is on this Mac.' },
            {
                name: 'folder',
                type: 'string',
                description:
                    'The parent folder of the clone on the host. The clone goes to <folder>/<repository name>. The path starts with "/" or "~/". It is necessary with "host". Do not give it without "host".'
            },
            { ...PROJECT, description: 'The project: its ID or its name. Without it, the project of the current repository, else the only project.' }
        ]
    },
    {
        name: 'worktree.list',
        title: 'List the worktrees',
        description: 'Lists the worktrees of the current repository. "all" lists the worktrees of all projects.',
        kind: 'read',
        params: [{ name: 'all', type: 'boolean', description: 'True lists the worktrees of all projects.' }],
        mcp: false
    },
    {
        name: 'worktree.create',
        title: 'Create a worktree',
        description:
            'Creates a worktree with the setup script of the repository. With a prompt or an agent, an agent starts in it. With a task, the worktree works on the task. In a repository on an SSH host, the worktree is on the host, and the setup script does not run. The agent must be an agent that the check of the host found.',
        kind: 'write',
        approval: 'cli_worktree_create',
        params: [
            { name: 'branch', type: 'string', required: true, positional: true, description: 'The branch of the new worktree.' },
            { name: 'repo', type: 'string', path: true, description: 'The repository: its folder or its folder name. Without it, the current repository.' },
            { name: 'base', type: 'string', description: 'The branch or commit that the new branch starts from. Without it, the default branch.' },
            { name: 'agent', type: 'string', description: 'The ID of the agent to start. Without it, the agent of the repository.' },
            { name: 'prompt', type: 'string', description: 'The prompt for the new agent.' },
            {
                name: 'task',
                type: 'string',
                description:
                    'The ID of a task. The worktree links to the task, and the task moves to the start status of its connection. With "agent" and without "prompt", the agent gets the task.'
            },
            {
                name: 'connection',
                type: 'string',
                description: 'The task manager connection of "task": its ID or its name. Without it, the selected connection.'
            },
            {
                name: 'taskStatus',
                type: 'string',
                description: 'The name or the ID of the status for the task. Without it, the start status of the connection (Settings › Task managers).'
            },
            { name: 'keepTaskStatus', type: 'boolean', description: 'True keeps the status of the task.' },
            WAIT,
            TIMEOUT
        ]
    },
    {
        name: 'worktree.remove',
        title: 'Remove a worktree',
        description: 'Removes a worktree. ShipWarden keeps a worktree with uncommitted changes, a main worktree, and a worktree with a working agent.',
        kind: 'confirm',
        approval: 'cli_worktree_remove',
        params: [
            { ...WORKTREE, required: true, positional: true, description: 'The worktree to remove: its path, its branch, or its name.' },
            { name: 'deleteBranch', type: 'boolean', description: 'True also deletes the branch.' }
        ]
    },
    {
        name: 'worktree.task.link',
        title: 'Link a worktree to a task',
        description:
            'Links a worktree that exists to a task. The link replaces the old task of the worktree. When another worktree has a link to the task, ShipWarden removes that link. The status of the task does not change.',
        kind: 'write',
        params: [{ name: 'task', type: 'string', required: true, positional: true, description: 'The ID of the task.' }, CONNECTION, WORKTREE]
    },
    {
        name: 'worktree.task.unlink',
        title: 'Remove the task link of a worktree',
        description:
            'Removes the link between a worktree and its task. ShipWarden also removes the links between the task and the pull requests of the worktree. The task and the worktree stay.',
        kind: 'confirm',
        params: [WORKTREE]
    },
    {
        name: 'script.list',
        title: 'List the scripts',
        description: 'Lists the saved scripts of a repository with their IDs, their commands, and their notification setting.',
        kind: 'read',
        params: [SCRIPT_REPO]
    },
    {
        name: 'script.add',
        title: 'Add a script',
        description: 'Adds a saved script to a repository. The user runs the script from the ▷ menu of a worktree.',
        kind: 'write',
        params: [
            { name: 'name', type: 'string', required: true, positional: true, description: 'The name of the script.' },
            { name: 'command', type: 'string', required: true, description: 'The shell command. It can have more than one line.' },
            SCRIPT_NOTIFY,
            SCRIPT_REPO
        ]
    },
    {
        name: 'script.update',
        title: 'Change a script',
        description: 'Changes a saved script of a repository. A value that you do not give stays the same.',
        kind: 'write',
        params: [
            { name: 'script', type: 'string', required: true, positional: true, description: 'The script: its ID or its name.' },
            { name: 'name', type: 'string', description: 'The new name of the script.' },
            { name: 'command', type: 'string', description: 'The new shell command. It can have more than one line.' },
            { ...SCRIPT_NOTIFY, description: 'True shows a macOS notification when the script ends. False shows no notification.' },
            SCRIPT_REPO
        ]
    },
    {
        name: 'file.list',
        title: 'List the files',
        description:
            'Lists the files and the folders of one folder of a worktree. "all" lists all files in the folder and in its subfolders that git does not ignore. The worktree can be on an SSH host.',
        kind: 'read',
        params: [
            {
                name: 'folder',
                type: 'string',
                positional: true,
                description: 'The folder, relative to the worktree. Without it, the top folder of the worktree.'
            },
            { name: 'all', type: 'boolean', description: 'True lists the files of all subfolders.' },
            WORKTREE
        ]
    },
    {
        name: 'file.read',
        title: 'Read a file',
        description: 'Reads a text file of a worktree. The result has the text and a hash. Give the hash to file.write. The worktree can be on an SSH host.',
        kind: 'read',
        params: [
            { name: 'file', type: 'string', required: true, positional: true, description: 'The file, relative to the worktree.' },
            { name: 'startLine', type: 'number', description: 'The first line to return. 1 is the first line of the file.' },
            { name: 'endLine', type: 'number', description: 'The last line to return.' },
            WORKTREE
        ]
    },
    {
        name: 'file.search',
        title: 'Search the files',
        description: 'Finds a text in the files of a worktree that git does not ignore. The worktree can be on an SSH host.',
        kind: 'read',
        params: [
            { name: 'query', type: 'string', required: true, positional: true, description: 'The text to find. It is not a regular expression.' },
            { name: 'caseSensitive', type: 'boolean', description: 'True finds only text with the same case.' },
            WORKTREE
        ]
    },
    {
        name: 'file.write',
        title: 'Save a file',
        description:
            'Replaces the text of a file that exists in a worktree. With "hash", the save fails when the file changed after file.read. The worktree can be on an SSH host.',
        kind: 'write',
        params: [
            { name: 'file', type: 'string', required: true, positional: true, description: 'The file, relative to the worktree.' },
            { name: 'content', type: 'string', description: 'The full new text of the file. It is necessary without "empty".' },
            { name: 'empty', type: 'boolean', description: 'True removes all the text of the file. Do not give it with "content".' },
            { name: 'hash', type: 'string', description: 'The hash from file.read.' },
            WORKTREE
        ]
    },
    {
        name: 'file.create',
        title: 'Create a file or a folder',
        description: 'Creates a file or a folder in a worktree. It also creates the missing parent folders. The worktree can be on an SSH host.',
        kind: 'write',
        params: [
            { name: 'path', type: 'string', required: true, positional: true, description: 'The new file or folder, relative to the worktree.' },
            { name: 'content', type: 'string', description: 'The text of the new file. Without it, the file is empty.' },
            { name: 'folder', type: 'boolean', description: 'True creates a folder.' },
            WORKTREE
        ]
    },
    {
        name: 'file.move',
        title: 'Move a file or a folder',
        description: 'Moves or renames a file or a folder in a worktree. The parent folder of the new path must exist. The worktree can be on an SSH host.',
        kind: 'write',
        params: [
            { name: 'from', type: 'string', required: true, positional: true, description: 'The file or the folder, relative to the worktree.' },
            { name: 'to', type: 'string', required: true, positional: true, description: 'The new path, relative to the worktree.' },
            WORKTREE
        ]
    },
    {
        name: 'file.delete',
        title: 'Delete a file or a folder',
        description: 'Moves a file or a folder of a worktree to the Trash. For a worktree on an SSH host, it goes to the trash folder on the host for 7 days.',
        kind: 'confirm',
        params: [{ name: 'path', type: 'string', required: true, positional: true, description: 'The file or the folder, relative to the worktree.' }, WORKTREE]
    },
    {
        name: 'conflict.list',
        title: 'List the merge conflicts',
        description:
            'Lists the files of a worktree that have a merge conflict, for example after a merge or a rebase that stopped. The result also has the state of the rebase.',
        kind: 'read',
        params: [WORKTREE]
    },
    {
        name: 'conflict.get',
        title: 'Read the conflicts of a file',
        description:
            'Returns the conflicts of one file that are not resolved. Each conflict has a number, the lines of the current side, and the lines of the incoming side. In a rebase, the current side is the branch that the rebase moves onto, and the incoming side is the commit of the user.',
        kind: 'read',
        params: [CONFLICT_FILE, WORKTREE]
    },
    {
        name: 'conflict.resolve',
        title: 'Resolve a merge conflict',
        description:
            'Replaces one conflict, or all conflicts of a file, with the lines of a side. It saves the file, but it does not mark the file as resolved. For a different text, use file.write. When a side deleted the file, or when the file is binary, it takes the full file of the side and marks the file as resolved.',
        kind: 'write',
        params: [
            CONFLICT_FILE,
            {
                name: 'use',
                type: 'string',
                required: true,
                enum: CONFLICT_CHOICES,
                description: 'The lines to keep. "both" puts the current lines first. "bothIncomingFirst" puts the incoming lines first.'
            },
            { name: 'conflict', type: 'number', description: 'The number of the conflict, from conflict.get. Without it, all conflicts of the file.' },
            WORKTREE
        ]
    },
    {
        name: 'conflict.done',
        title: 'Mark a file as resolved',
        description: 'Stages a file after its merge conflicts are resolved. It fails when the file still has conflict markers.',
        kind: 'write',
        params: [CONFLICT_FILE, WORKTREE]
    },
    {
        name: 'conflict.reset',
        title: 'Make the conflicts of a file again',
        description: 'Makes all conflicts of a file again from the git index. The changes in the working file are lost.',
        kind: 'confirm',
        params: [CONFLICT_FILE, WORKTREE]
    },
    {
        name: 'agent.list',
        title: 'List the agents',
        description: 'Lists the agent sessions of a worktree with their state and their last message. "all" lists the agents of all worktrees.',
        kind: 'read',
        params: [WORKTREE, { name: 'all', type: 'boolean', description: 'True lists the agents of all worktrees.' }]
    },
    {
        name: 'agent.start',
        title: 'Start an agent',
        description: 'Starts a new agent tab in a worktree. Without an agent ID, the agent of the repository starts.',
        kind: 'write',
        approval: 'cli_agent_start',
        params: [
            WORKTREE,
            { name: 'agent', type: 'string', description: 'The ID of the agent in Settings › Agents.' },
            { name: 'prompt', type: 'string', description: 'The first prompt.' },
            WAIT,
            TIMEOUT
        ]
    },
    {
        name: 'agent.send',
        title: 'Send a prompt to an agent',
        description: 'Sends a prompt to the agent of a worktree. Without an agent, one starts. In the CLI, "-" reads the prompt from stdin.',
        kind: 'write',
        approval: 'cli_agent_send',
        params: [
            { name: 'prompt', type: 'string', required: true, positional: true, description: 'The prompt.' },
            WORKTREE,
            { name: 'session', type: 'string', description: 'The ID of the agent session, from agent.list. Without it, the newest agent of the worktree.' },
            WAIT,
            TIMEOUT
        ]
    },
    {
        name: 'agent.wait',
        title: 'Wait for an agent',
        description: 'Waits until the agents of a worktree finish their turn.',
        kind: 'read',
        params: [WORKTREE, TIMEOUT]
    },
    {
        name: 'agent.answer',
        title: 'Answer the question of an agent',
        description:
            'Selects a choice in the dialog of an agent, for example a permission prompt or a question. Without the choice, the operation fails and gives the list of the choices.',
        kind: 'confirm',
        params: [
            { name: 'choice', type: 'number', positional: true, description: 'The number of the choice. 1 is the first choice.' },
            { name: 'session', type: 'string', description: 'The ID of the agent session, from agent.list. Without it, the agent of the worktree that waits.' },
            WORKTREE
        ]
    },
    {
        name: 'agent.stop',
        title: 'Stop an agent',
        description: 'Stops an agent and closes its tab. Give the session, or the worktree to stop all its agents.',
        kind: 'confirm',
        params: [{ name: 'session', type: 'string', positional: true, description: 'The ID of the agent session, from agent.list.' }, WORKTREE]
    },

    /* Plans ------------------------------------------------------------------------------------------------------------ */
    {
        name: 'plan.list',
        title: 'List the plans',
        description: 'Lists the plans with their status and their number of steps.',
        kind: 'read',
        params: [
            { ...PROJECT, description: 'The project: its ID or its name. Without it, the plans of all projects.' },
            { name: 'status', type: 'string', enum: ['draft', 'running', 'paused', 'done'], description: 'Shows only the plans with this status.' }
        ]
    },
    {
        name: 'plan.get',
        title: 'Get a plan',
        description: 'Returns a plan with all its steps, its decisions, and the state of each step.',
        kind: 'read',
        params: [PLAN]
    },
    {
        name: 'plan.create',
        title: 'Create a plan',
        description:
            'Creates a draft plan in a project. "steps" is a list of steps, each with "title", "description", and "repo", and optionally "summary", "pullRequest", and "reviewed". With "pullRequests", it creates a plan for pull requests that exist: each pull request becomes a done step, and the plan does not run. Then do not give the steps or the options.',
        kind: 'write',
        params: [
            { name: 'title', type: 'string', required: true, positional: true, description: 'The title of the plan.' },
            PROJECT,
            ...PLAN_OPTIONS,
            { name: 'steps', type: 'json', description: 'The steps: a JSON list of objects with the step fields.' },
            {
                name: 'pullRequests',
                type: 'strings',
                description:
                    'Pull requests that exist, in the merge order. Each one is a web address, or "owner/name#number". Each repository must be in the project. The plan gets a done step for each pull request, and no agent starts.'
            }
        ]
    },
    {
        name: 'plan.update',
        title: 'Change a plan',
        description:
            'Changes the title, the idea, or the options of a plan. Give only the values to change. In a plan that is done, only the title can change. The PR group of the plan gets the new title.',
        kind: 'write',
        params: [PLAN, { name: 'title', type: 'string', description: 'The new title.' }, ...PLAN_OPTIONS]
    },
    {
        name: 'plan.remove',
        title: 'Delete a plan',
        description: 'Deletes a plan. The worktrees, the branches, and the pull requests of its steps stay.',
        kind: 'confirm',
        params: [PLAN]
    },
    {
        name: 'plan.duplicate',
        title: 'Duplicate a plan',
        description: 'Makes a draft copy of a plan. The copy has the steps, the decisions, and the options, but no results of a run.',
        kind: 'write',
        params: [PLAN, { name: 'title', type: 'string', description: 'The title of the copy. Without it, the title of the plan with "(copy)".' }]
    },
    {
        name: 'plan.pr.add',
        title: 'Add a pull request to a plan',
        description:
            'Adds a pull request to a plan that ran. The pull request becomes a new done step at the end of the plan, and it goes into the PR group of the plan. Its repository must be in the project of the plan. To assign a pull request to a step that exists, use plan.step.pr.link.',
        kind: 'write',
        params: [PLAN, { ...PR_PARAM, required: true, positional: true }]
    },
    {
        name: 'plan.decision.confirm',
        title: 'Confirm a decision of a plan',
        description: 'Confirms one decision of a draft plan, or opens it again. Get the decisions from plan.get. plan.approve confirms all decisions.',
        kind: 'write',
        params: [
            PLAN,
            {
                name: 'decision',
                type: 'string',
                required: true,
                positional: true,
                description: 'The decision: its ID, its number (1 is the first decision), or its text.'
            },
            { name: 'confirmed', type: 'boolean', description: 'False opens the decision again. The default is true.' }
        ]
    },
    {
        name: 'plan.task.target',
        title: 'Set the task manager of a plan',
        description:
            'Sets the task manager and the collection where a draft plan makes the new tasks of its steps. Get the IDs from task.connections with "collections".',
        kind: 'write',
        params: [
            PLAN,
            {
                name: 'connection',
                type: 'string',
                description: 'The task manager connection: its ID or its name. Without it, the selected connection.'
            },
            {
                name: 'collection',
                type: 'string',
                description: 'The collection: its ID, or its name when only one collection has it. Without it, the selected collection of the connection.'
            },
            { name: 'clear', type: 'boolean', description: 'True removes the task manager from the plan. Do not give the other values with it.' }
        ]
    },
    {
        name: 'plan.approve',
        title: 'Approve a plan',
        description: 'Marks all steps of a draft plan as reviewed and confirms all its decisions, so the plan can run.',
        kind: 'write',
        params: [PLAN]
    },
    {
        name: 'plan.run',
        title: 'Run a plan',
        description: 'Runs a draft plan: ShipWarden makes the new tasks and starts the first step. All steps must be reviewed.',
        kind: 'write',
        params: [PLAN]
    },
    {
        name: 'plan.pause',
        title: 'Pause a plan',
        description: 'Stops a running plan after the current step. The agent of the current step continues its turn.',
        kind: 'write',
        params: [PLAN]
    },
    {
        name: 'plan.resume',
        title: 'Resume a plan',
        description: 'Continues a paused plan.',
        kind: 'write',
        params: [PLAN]
    },
    {
        name: 'plan.step.add',
        title: 'Add a step to a plan',
        description: 'Adds a step to a draft plan, or adds a pending step to a running plan. Without a position, the step goes last.',
        kind: 'write',
        params: [
            PLAN,
            ...STEP_FIELDS.map(param => (param.name === 'title' ? { ...param, required: true } : param)),
            { name: 'position', type: 'number', description: 'The position of the new step. 1 is the first step. Without it, the step goes last.' }
        ]
    },
    {
        name: 'plan.step.update',
        title: 'Change a step of a plan',
        description: 'Changes a step that did not start. Give only the values to change.',
        kind: 'write',
        params: [PLAN, STEP, ...STEP_FIELDS]
    },
    {
        name: 'plan.step.remove',
        title: 'Remove a step from a plan',
        description:
            'Removes a step from a plan. A step that did not start can always go. A step that started can go only when the plan does not run and the step is not active. Its pull request also goes from the PR group of the plan. The pull request and the branch stay.',
        kind: 'write',
        params: [PLAN, STEP]
    },
    {
        name: 'plan.step.move',
        title: 'Move a step of a plan',
        description:
            'Moves a step to a different position. A step that started can move only when the plan does not run and no step runs. The PR group of the plan gets the same order.',
        kind: 'write',
        params: [PLAN, STEP, { name: 'to', type: 'number', required: true, description: 'The new position. 1 is the first step.' }]
    },
    {
        name: 'plan.step.task',
        title: 'Set the task of a step',
        description:
            'Links a task that exists to a step that did not start, makes a new task for the step at the start of the plan, or removes the task from the step. Give one of "task", "new", or "clear". The tasks in the task manager do not change now.',
        kind: 'write',
        params: [
            PLAN,
            STEP,
            { name: 'task', type: 'string', positional: true, description: 'The ID of a task that exists.' },
            {
                name: 'connection',
                type: 'string',
                description: 'The connection of the task: its ID or its name. Without it, the task manager of the plan, else the selected connection.'
            },
            {
                name: 'new',
                type: 'boolean',
                description: 'True: ShipWarden makes a new task when the plan starts. The plan must be a draft with a task manager.'
            },
            { name: 'clear', type: 'boolean', description: 'True removes the task from the step. The task in the task manager stays.' }
        ]
    },
    {
        name: 'plan.step.pr.link',
        title: 'Assign a pull request to a step',
        description:
            'Links a pull request to a step of a plan that ran. It replaces the pull request of the step. The step becomes done, and a running plan starts the next step. The PR group of the plan gets the pull request. The repository of the pull request must be in the project of the plan.',
        kind: 'write',
        params: [PLAN, STEP, { ...PR_PARAM, required: true, positional: true }]
    },
    {
        name: 'plan.step.continue',
        title: 'Continue a step',
        description: 'Continues a step that stopped and needs the user. ShipWarden checks the work of the agent again.',
        kind: 'write',
        params: [PLAN, STEP]
    },
    {
        name: 'plan.step.done',
        title: 'Mark a step as done',
        description: 'Marks a step as done. The plan then starts the next step.',
        kind: 'write',
        params: [PLAN, STEP]
    },
    {
        name: 'plan.step.skip',
        title: 'Skip a step',
        description: 'Skips a step. The plan then starts the next step.',
        kind: 'write',
        params: [PLAN, STEP]
    },

    /* PR groups ------------------------------------------------------------------------------------------------------- */
    {
        name: 'group.list',
        title: 'List the PR groups',
        description: 'Lists the PR groups with their number of pull requests and their plan.',
        kind: 'read',
        params: []
    },
    {
        name: 'group.get',
        title: 'Get a PR group',
        description:
            'Returns a PR group: its name, its note, its plan, and its pull requests in the merge order. A pull request of a plan also has its step. Get the review with group.review.get.',
        kind: 'read',
        params: [GROUP]
    },
    {
        name: 'group.create',
        title: 'Create a PR group',
        description:
            'Creates a PR group from a list of pull requests in any repositories. The order of the list is the merge order. With "plan", it makes the PR group of a plan from the pull requests of its steps. If that group exists, it gets the pull requests that it does not have.',
        kind: 'write',
        params: [
            { name: 'name', type: 'string', positional: true, description: 'The name of the group. It is necessary without "plan".' },
            {
                name: 'pullRequests',
                type: 'strings',
                description: 'The pull requests, in the merge order. Each one is a web address, or "owner/name#number".'
            },
            {
                name: 'note',
                type: 'string',
                description: 'A note for the agent that reviews the group, in Markdown. For example, how the pull requests depend on each other.'
            },
            { name: 'plan', type: 'string', description: 'A plan with pull requests: its ID or its title. Do not give the other values with it.' }
        ]
    },
    {
        name: 'group.update',
        title: 'Change a PR group',
        description: 'Changes the name or the note of a PR group. Give only the values to change.',
        kind: 'write',
        params: [
            GROUP,
            { name: 'name', type: 'string', description: 'The new name.' },
            { name: 'note', type: 'string', description: 'The new note for the agent, in Markdown.' },
            { name: 'clearNote', type: 'boolean', description: 'True removes the note. Do not give it with "note".' }
        ]
    },
    {
        name: 'group.remove',
        title: 'Delete a PR group',
        description:
            'Deletes a PR group and its saved review. The pull requests stay. When a plan made the group, new pull requests of the plan do not make a new group.',
        kind: 'confirm',
        params: [GROUP]
    },
    {
        name: 'group.pr.add',
        title: 'Add a pull request to a PR group',
        description:
            'Adds a pull request to the end of a PR group. The plan of the group does not change. To add the pull request to the plan too, use plan.pr.add or plan.step.pr.link.',
        kind: 'write',
        params: [GROUP, { ...PR_PARAM, required: true, positional: true }]
    },
    {
        name: 'group.pr.move',
        title: 'Move a pull request in a PR group',
        description:
            'Moves a pull request to a different position in the merge order of a PR group. The steps of the plan of the group get the same order. The plan must not run.',
        kind: 'write',
        params: [
            GROUP,
            { ...PR_PARAM, required: true, positional: true },
            { name: 'to', type: 'number', required: true, description: 'The new position. 1 is the first pull request.' }
        ]
    },
    {
        name: 'group.review.get',
        title: 'Get the review of a PR group',
        description:
            'Returns the last agent review of a PR group: the summary, and the summary and the comments of each pull request. Each comment has an ID. A plan with pull requests has a PR group.',
        kind: 'read',
        params: [GROUP]
    },
    {
        name: 'group.review.run',
        title: 'Review a PR group with agents',
        description:
            'Starts an agent review of all pull requests of a PR group together in the ShipWarden window. Specialist reviewers each review one area. Each reviewer and each check round is a separate agent, so a reviewer does not see the work of the other reviewers. The comments wait in the review of each pull request. Nothing goes to the code host. A missing value uses the settings of the repositories. Get the reviewer IDs from review.reviewers. Get the result with group.review.get.',
        kind: 'write',
        params: [
            GROUP,
            {
                name: 'reviewers',
                type: 'strings',
                description:
                    'The IDs of the specialist reviewers, from review.reviewers. An empty list gives one general review. Without it, the default reviewers.'
            },
            { name: 'rounds', type: 'number', description: 'The number of check rounds, from 0 to 3. Without it, the default number.' },
            {
                name: 'strictness',
                type: 'string',
                enum: REVIEW_STRICTNESS_LEVELS,
                description:
                    'How many comments the agents write. The value applies to all reviewers. Without it, the default of each reviewer, else the default of the repositories.'
            },
            { name: 'wait', type: 'boolean', description: 'True waits until the review finishes, and returns the review.' },
            TIMEOUT
        ]
    },
    {
        name: 'group.review.send',
        title: 'Send review comments to the agents',
        description:
            'Sends comments of the last review of a PR group to the agents of their pull requests. Each agent gets only the comments of its pull request. A pull request without a worktree gets a new worktree. The comments that an agent gets are marked as sent.',
        kind: 'write',
        params: [
            GROUP,
            {
                name: 'comments',
                type: 'strings',
                description: 'The IDs of the comments, from group.review.get. Without it, all comments that are not sent go.'
            },
            { name: 'push', type: 'boolean', description: 'True: the agents commit and push their changes. The default is true.' },
            { name: 'prompt', type: 'string', description: 'More instructions for each agent. Each agent gets them after the comments of its pull request.' }
        ]
    },
    {
        name: 'group.prompt',
        title: 'Prompt the agents of a PR group',
        description:
            'Sends one prompt to the agents of pull requests of a PR group. The agent in the worktree of the head branch of each pull request gets the prompt and the list of the pull requests of the group. A pull request without a worktree gets a new worktree. To send review comments, use group.review.send.',
        kind: 'write',
        params: [
            GROUP,
            { name: 'prompt', type: 'string', required: true, positional: true, description: 'The prompt for the agents.' },
            {
                name: 'pullRequests',
                type: 'strings',
                description:
                    'The pull requests that get the prompt: numbers ("12") or keys ("octo/api#12"). Without it, all pull requests of the group get the prompt. A pull request that is not open gets an error in the result.'
            },
            { name: 'push', type: 'boolean', description: 'True: the agents commit and push their changes. The default is true.' }
        ]
    },
    {
        name: 'group.review.comment.edit',
        title: 'Change a review comment',
        description:
            'Changes the text of one comment of the last review of a PR group. The agent comment that waits in the review of its pull request changes too. A sent comment becomes not sent, because the agent did not get the new text.',
        kind: 'write',
        params: [
            GROUP,
            {
                name: 'comment',
                type: 'string',
                required: true,
                positional: true,
                description: 'The ID of the comment, from group.review.get. For example "c3".'
            },
            { name: 'body', type: 'string', required: true, positional: true, description: 'The new text of the comment, in Markdown.' }
        ]
    },
    {
        name: 'group.review.comment.remove',
        title: 'Remove a review comment',
        description:
            'Removes one comment from the last review of a PR group. The agent comment that waits in the review of its pull request also goes. The other comments stay.',
        kind: 'confirm',
        params: [
            GROUP,
            {
                name: 'comment',
                type: 'string',
                required: true,
                positional: true,
                description: 'The ID of the comment, from group.review.get. For example "c3".'
            }
        ]
    },
    {
        name: 'group.review.clear',
        title: 'Clear the review of a PR group',
        description:
            'Removes the last review of a PR group: its summary and all its comments. The agent comments that wait in the review of each pull request also go. The comments of the user stay.',
        kind: 'confirm',
        params: [GROUP]
    },
    {
        name: 'group.pr.remove',
        title: 'Remove a pull request from a PR group',
        description:
            'Removes a pull request from a PR group. When a plan made the group, the step of the pull request also goes from the plan. The pull request and its branch stay. The plan must not run, and the step must not be active.',
        kind: 'confirm',
        params: [GROUP, { ...PR_PARAM, required: true, positional: true }]
    },

    /* Chats about a plan or a PR group --------------------------------------------------------------------------------- */
    {
        name: 'chat.send',
        title: 'Send a message in a chat',
        description:
            'Sends a message to the agent in the chat of a plan or a PR group. The agent answers questions, reads the code, and does not change files. In the chat of a plan, the agent can propose a change to the plan. The plan changes only with chat.apply. Get the answer with chat.get.',
        kind: 'write',
        params: [
            { name: 'message', type: 'string', required: true, positional: true, description: 'The question, or the change to the plan that you want.' },
            ...CHAT_TARGET,
            { name: 'wait', type: 'boolean', description: 'True waits until the agent answers, and returns the answer.' },
            TIMEOUT
        ]
    },
    {
        name: 'chat.get',
        title: 'Get a chat',
        description:
            'Returns the chat of a plan or a PR group: its messages, the proposed changes to the plan, and whether the agent is working. The chats go away when ShipWarden quits.',
        kind: 'read',
        params: CHAT_TARGET
    },
    {
        name: 'chat.apply',
        title: 'Apply a proposed change',
        description:
            'Applies a change that the agent proposed in the chat of a plan. The steps that started do not change. The change fails when the plan changed after the answer.',
        kind: 'write',
        params: [
            PLAN,
            { name: 'message', type: 'string', description: 'The ID of the message with the proposal, from chat.get. Without it, the newest proposal.' }
        ]
    },
    {
        name: 'chat.stop',
        title: 'Stop the agent of a chat',
        description: 'Stops the agent that is writing an answer in the chat of a plan or a PR group. The messages stay.',
        kind: 'confirm',
        params: CHAT_TARGET
    },
    {
        name: 'chat.clear',
        title: 'Clear a chat',
        description: 'Removes all messages of the chat of a plan or a PR group, and stops its agent. The plan or the group stays.',
        kind: 'confirm',
        params: CHAT_TARGET
    },

    /* Automations ------------------------------------------------------------------------------------------------------ */
    {
        name: 'automation.list',
        title: 'List the automations',
        description: 'Lists the automations with their ID, their status, and their trigger.',
        kind: 'read',
        params: []
    },
    {
        name: 'automation.get',
        title: 'Get an automation',
        description: 'Returns the full JSON of an automation. Change it and give it to automation.save to change the automation.',
        kind: 'read',
        params: [AUTOMATION]
    },
    {
        name: 'automation.save',
        title: 'Save an automation',
        description:
            'Creates or replaces an automation. "automation" is the JSON of the automation, as automation.get returns it. An automation with the same ID is replaced. To rename the ID, give "previousId".',
        kind: 'write',
        params: [
            {
                name: 'automation',
                type: 'json',
                required: true,
                description:
                    'The JSON of the automation. "binding.repos" has the paths of the repositories. A repository on an SSH host has a sw-ssh:// path (see project.list). While its host is not connected, a run waits.'
            },
            { name: 'previousId', type: 'string', description: 'The old ID of the automation, when the ID changes.' }
        ]
    },
    {
        name: 'automation.create',
        title: 'Create an automation from a description',
        description:
            'Creates an automation from a description in natural language. An agent writes the automation, and ShipWarden checks it. The new automation starts in "dry-run": it records what it would do, and does nothing. Read the result, then use automation.status to turn it on.',
        kind: 'write',
        params: [
            {
                name: 'description',
                type: 'string',
                required: true,
                positional: true,
                description:
                    'What the automation does, in your words. For example: "When CI fails on an eng-* branch, send the failed checks to the agent of the worktree."'
            },
            {
                name: 'repo',
                path: true,
                type: 'strings',
                description:
                    'A repository of the automation: its folder or its folder name. For a repository on an SSH host, give its sw-ssh:// path from project.list. Without it, the agent selects the repositories from the description.'
            },
            { name: 'status', type: 'string', enum: ['on', 'off', 'dry-run'], description: 'The status of the new automation. The default is "dry-run".' },
            { name: 'draft', type: 'boolean', description: 'True only shows the automation. ShipWarden does not save it.' }
        ]
    },
    {
        name: 'automation.status',
        title: 'Turn an automation on or off',
        description: 'Sets the status of an automation: "on", "off", or "dry-run".',
        kind: 'write',
        params: [
            AUTOMATION,
            { name: 'status', type: 'string', required: true, positional: true, enum: ['on', 'off', 'dry-run'], description: 'The new status.' }
        ]
    },
    {
        name: 'automation.station',
        title: 'Move an automation to a station',
        description:
            'Puts an automation on a station of the factory map. Use "auto" to let the trigger select the station. Use "none" to put the automation on no station. The station changes only the map. It does not change when or how the automation runs. The automation is on this station in all its factories.',
        kind: 'write',
        params: [
            AUTOMATION,
            {
                name: 'station',
                type: 'string',
                required: true,
                positional: true,
                enum: ['intake', 'build', 'pullRequest', 'ci', 'review', 'merge', 'cleanup', 'none', 'auto'],
                description: 'The station, "none" for no station, or "auto" for the station of the trigger.'
            }
        ]
    },
    {
        name: 'automation.remove',
        title: 'Delete an automation',
        description: 'Deletes an automation and its file.',
        kind: 'confirm',
        params: [AUTOMATION]
    },
    {
        name: 'automation.run',
        title: 'Run an automation',
        description: 'Runs an automation now, as the play button does. An automation on a task runs only from the Tasks view.',
        kind: 'write',
        approval: 'cli_automation_run',
        params: [AUTOMATION, WORKTREE]
    },

    /* Factories and blueprints --------------------------------------------------------------------------------------- */
    {
        name: 'factory.list',
        title: 'List the factories',
        description:
            'Lists the factories with their repositories and their automations. A factory is a line of automations for one or more repositories. A repository is in one factory at most.',
        kind: 'read',
        params: []
    },
    {
        name: 'factory.get',
        title: 'Get a factory',
        description: 'Returns a factory: its repositories, its automations, and the state of each station of its line.',
        kind: 'read',
        params: [FACTORY]
    },
    {
        name: 'factory.create',
        title: 'Create a factory',
        description:
            'Creates a factory. Its pull request and agent automations act only on its repositories. Use blueprint.apply with "factory" to create a factory with a set of automations.',
        kind: 'write',
        params: [
            { name: 'name', type: 'string', required: true, positional: true, description: 'The name of the factory.' },
            { name: 'description', type: 'string', description: 'What the factory does.' },
            {
                name: 'repo',
                path: true,
                type: 'strings',
                required: true,
                description:
                    'A repository of the factory: its folder or its folder name. A factory needs one repository or more. For a repository on an SSH host, give its sw-ssh:// path from project.list. The repository must not be in a different factory.'
            },
            { name: 'automation', type: 'strings', description: 'An automation that exists to put in the factory: its ID or its name.' }
        ]
    },
    {
        name: 'factory.update',
        title: 'Change a factory',
        description:
            'Changes the name, the description, the repositories, or the automations of a factory. An automation can be in many factories. A change of an automation changes it in all its factories.',
        kind: 'write',
        params: [
            FACTORY,
            { name: 'name', type: 'string', description: 'The new name.' },
            { name: 'description', type: 'string', description: 'The new description.' },
            {
                name: 'addRepo',
                type: 'strings',
                path: true,
                description:
                    'A repository to add: its folder or its folder name. For a repository on an SSH host, give its sw-ssh:// path from project.list. The repository must not be in a different factory.'
            },
            {
                name: 'removeRepo',
                path: true,
                type: 'strings',
                description: 'A repository to remove: its folder or its folder name. The factory must keep one repository or more.'
            },
            { name: 'addAutomation', type: 'strings', description: 'An automation to add: its ID or its name.' },
            {
                name: 'removeAutomation',
                type: 'strings',
                description:
                    'An automation to remove: its ID or its name. A pull request or agent automation in no other factory then turns "off", so it does not act on all repositories.'
            }
        ]
    },
    {
        name: 'factory.remove',
        title: 'Delete a factory',
        description:
            'Deletes a factory. Its automations stay. A pull request or agent automation in no other factory turns "off", so it does not act on all repositories.',
        kind: 'confirm',
        params: [FACTORY]
    },
    {
        name: 'factory.map',
        title: 'Show the factory map',
        description:
            'Shows the stations of each factory in order: intake, build, pull request, CI, review, merge, and cleanup. For each station, it shows the automations and the state. A station without an automation is a gap, and the result gives the automation template that fills it. The automations in no factory are not on a map. One line lists them.',
        kind: 'read',
        params: [{ name: 'factory', type: 'string', positional: true, description: 'A factory: its ID or its name. Without it, all factories.' }]
    },
    {
        name: 'blueprint.list',
        title: 'List the blueprints',
        description:
            'Lists the built-in blueprints. A blueprint is a set of automations that work together. Use blueprint.apply to create a factory from a blueprint.',
        kind: 'read',
        params: []
    },
    {
        name: 'blueprint.get',
        title: 'Get a blueprint',
        description: 'Returns the JSON of a built-in blueprint with all its automations. You can change the JSON and give it to blueprint.apply.',
        kind: 'read',
        params: [{ name: 'blueprint', type: 'string', required: true, positional: true, description: 'The blueprint: its ID or its name.' }]
    },
    {
        name: 'blueprint.apply',
        title: 'Apply a blueprint',
        description:
            'Creates the automations of a blueprint. Give a built-in blueprint in "blueprint", or the JSON of a blueprint in "json". With "factory", the automations go into that factory, and an automation that exists with the same name and trigger is shared, not copied. Without "factory", an automation that exists is skipped. The new automations start in "dry-run": they record what they would do, and do nothing. An automation that needs more values, for example a task collection, starts "off".',
        kind: 'write',
        params: [
            { name: 'blueprint', type: 'string', positional: true, description: 'A built-in blueprint: its ID or its name. Do not give it with "json".' },
            {
                name: 'json',
                type: 'json',
                description:
                    'The JSON of a blueprint, as blueprint.export or blueprint.get returns it. In the CLI, give @file to read a file. Do not give it with "blueprint".'
            },
            {
                name: 'factory',
                type: 'string',
                description:
                    'The factory that gets the automations: its ID or its name. When no factory has this name, ShipWarden creates it with the repositories of "repo". A new factory needs one repository or more.'
            },
            {
                name: 'repo',
                path: true,
                type: 'strings',
                description:
                    'A repository: its folder or its folder name. For a repository on an SSH host, give its sw-ssh:// path from project.list. With "factory", the repository goes into the factory. Without "factory", the pull request and agent automations act only on these repositories, also when a repository is in a factory. Without "repo", they act on all repositories. An event automation on all repositories skips the repositories that are in a factory until you set "binding.includeFactoryRepos" to true with automation.save.'
            },
            { name: 'careful', type: 'boolean', description: 'True: each run of each new automation waits for the approval of the user.' },
            { name: 'only', type: 'strings', description: 'An automation of the blueprint to use: its ID or its name. Without it, all automations.' },
            { name: 'status', type: 'string', enum: ['dry-run', 'off'], description: 'The status of the new automations. The default is "dry-run".' }
        ]
    },
    {
        name: 'blueprint.export',
        title: 'Export a blueprint',
        description:
            'Returns the JSON of a blueprint with automations that exist, for example the automations of a factory. The JSON contains no paths, no secrets, and no status, so a different user can import it with blueprint.apply.',
        kind: 'read',
        params: [
            { name: 'name', type: 'string', positional: true, description: 'The name of the blueprint. Without it, the name of the factory.' },
            { name: 'factory', type: 'string', description: 'A factory: its ID or its name. The blueprint gets its automations and its description.' },
            { name: 'description', type: 'string', description: 'What the blueprint does, for the user that imports it.' },
            {
                name: 'automation',
                type: 'strings',
                description:
                    'An automation to put in the blueprint: its ID or its name. Without it and without "factory", all automations that are "on" or "dry-run".'
            }
        ]
    },

    /* Pull requests ---------------------------------------------------------------------------------------------------- */
    {
        name: 'pr.list',
        title: 'List the pull requests',
        description: 'Lists the pull requests of a repository.',
        kind: 'read',
        params: [
            { ...PR_REPO, description: 'The repository: a folder of a ShipWarden project, its name, or "owner/name". Without it, the current repository.' },
            {
                name: 'filter',
                type: 'string',
                enum: ['open', 'review', 'mine', 'assigned', 'closed', 'merged'],
                description: 'The pull requests to list. The default is "open".'
            },
            { name: 'query', type: 'string', description: 'A search text.' }
        ]
    },
    {
        name: 'pr.get',
        title: 'Get a pull request',
        description: 'Returns a pull request: its state, the merge state, the review decision, the reviews, and the review threads.',
        kind: 'read',
        params: [PR_NUMBER, PR_REPO, WORKTREE]
    },
    {
        name: 'pr.checks',
        title: 'Get the checks of a pull request',
        description: 'Returns the CI checks of the head commit of a pull request.',
        kind: 'read',
        params: [PR_NUMBER, PR_REPO, WORKTREE]
    },
    {
        name: 'pr.stack',
        title: 'Get the stack of a pull request',
        description:
            'Returns the stack of a pull request. A pull request stacks on the pull request whose head branch is its base branch. The list shows each pull request below and above, with its state and checks.',
        kind: 'read',
        params: [PR_NUMBER, PR_REPO, WORKTREE]
    },
    {
        name: 'pr.queue',
        title: 'Get the merge queue of a pull request',
        description:
            'Returns the merge queue of the base branch of a pull request. The list shows each pull request in the queue, the next to merge first, with its state and the estimate of the time to the merge. The result tells how many pull requests are in front of the pull request. Only GitHub has merge queues.',
        kind: 'read',
        params: [PR_NUMBER, PR_REPO, WORKTREE]
    },
    {
        name: 'pr.review',
        title: 'Review a pull request',
        description: 'Submits a review of a pull request: approve it, request changes, or add a comment.',
        kind: 'write',
        params: [
            PR_NUMBER,
            {
                name: 'event',
                type: 'string',
                required: true,
                enum: ['approve', 'request-changes', 'comment'],
                description: 'The result of the review.'
            },
            { name: 'body', type: 'string', description: 'The text of the review, in Markdown. "request-changes" and "comment" need it.' },
            PR_REPO,
            WORKTREE
        ]
    },
    {
        name: 'pr.merge',
        title: 'Merge a pull request',
        description: 'Merges a pull request.',
        kind: 'confirm',
        params: [
            PR_NUMBER,
            { name: 'method', type: 'string', enum: ['merge', 'squash', 'rebase'], description: 'The merge method. The default is "merge".' },
            PR_REPO,
            WORKTREE
        ]
    },
    {
        name: 'pr.update',
        title: 'Change a pull request',
        description: 'Changes the title, the description, the draft state, the base branch, or the state of a pull request. Give only the values to change.',
        kind: 'write',
        params: [
            PR_NUMBER,
            { name: 'title', type: 'string', description: 'The new title.' },
            { name: 'body', type: 'string', description: 'The new description in Markdown. It replaces the full description.' },
            { name: 'draft', type: 'boolean', description: 'True makes the pull request a draft. False marks it as ready for review.' },
            { name: 'base', type: 'string', description: 'The new branch to merge into.' },
            { name: 'state', type: 'string', enum: ['open', 'closed'], description: '"closed" closes the pull request. "open" opens it again.' },
            PR_REPO,
            WORKTREE
        ]
    },
    {
        name: 'pr.reviewer.request',
        title: 'Request a review',
        description:
            'Asks users or teams to review a pull request. Use it to request a new review after you change the code. Without reviewers, it asks each user that reviewed the pull request and that has no pending request.',
        kind: 'write',
        params: [
            PR_NUMBER,
            {
                name: 'reviewers',
                type: 'strings',
                description: 'The reviewers: the login of a user, or "team:" and the slug of a team. Without it, the users that reviewed the pull request.'
            },
            PR_REPO,
            WORKTREE
        ]
    },
    {
        name: 'pr.reply',
        title: 'Reply to a review comment',
        description: 'Adds a reply to the review thread of a comment. Get the comment IDs from pr.get.',
        kind: 'write',
        params: [
            PR_NUMBER,
            { name: 'comment', type: 'number', required: true, description: 'The "id" of a comment in the thread, from pr.get.' },
            { name: 'body', type: 'string', required: true, description: 'The reply in Markdown.' },
            PR_REPO,
            WORKTREE
        ]
    },

    /* Agent reviews -------------------------------------------------------------------------------------------------- */
    {
        name: 'review.run',
        title: 'Run an agent review',
        description:
            'Starts an agent review of a pull request in the ShipWarden window. The agents write pending comments and a summary into the review of the user. Nothing goes to the code host. Specialist reviewers each review one area at the same time. Then each check round checks the review: an agent removes wrong comments and duplicates, and adds the problems that the review missed. A missing value uses the settings. Get the reviewer IDs from review.reviewers. Get the result with review.get.',
        kind: 'write',
        params: [
            PR_NUMBER,
            {
                name: 'reviewers',
                type: 'strings',
                description:
                    'The IDs of the specialist reviewers, from review.reviewers. An empty list gives one general review. Without it, the reviewers of the settings.'
            },
            { name: 'rounds', type: 'number', description: 'The number of check rounds, from 0 to 3. Without it, the number of the settings.' },
            {
                name: 'strictness',
                type: 'string',
                enum: REVIEW_STRICTNESS_LEVELS,
                description:
                    'How many comments the agents write. The value applies to all reviewers. Without it, the default of each reviewer, else the default of the repository.'
            },
            { name: 'wait', type: 'boolean', description: 'True waits until the review finishes, and returns the result.' },
            TIMEOUT,
            PR_REPO,
            WORKTREE
        ]
    },
    {
        name: 'review.get',
        title: 'Get the agent review',
        description:
            'Returns the agent review of a pull request in the ShipWarden window: its state, the summary, and the pending comments. A running review also has the state of each reviewer and each check round. Each comment has its reviewer and tells if the user accepted it.',
        kind: 'read',
        params: [PR_NUMBER, PR_REPO, WORKTREE]
    },
    {
        name: 'review.approve',
        title: 'Approve after a clean agent review',
        description:
            'Approves a pull request when its running agent review finishes without comments. Start the review first with review.run. The summary and the pending comments of the user go out with the approval. The summary of the agent does not. ShipWarden does not approve when the review has a comment, when a part of the review fails, or when the pull request gets a new commit. Get the result with review.get.',
        kind: 'write',
        params: [
            PR_NUMBER,
            { name: 'cancel', type: 'boolean', description: 'True stops an approval that waits for the agent review. The review continues.' },
            PR_REPO,
            WORKTREE
        ]
    },
    {
        name: 'review.reviewers',
        title: 'List the reviewers',
        description:
            'Lists the specialist reviewers of an agent review with their IDs, their areas, and their own agent, model, and strictness. Also gives the default reviewers and the default number of check rounds. A repository can have its own defaults.',
        kind: 'read',
        params: [
            {
                ...PR_REPO,
                description:
                    'The repository of the defaults: a folder of a ShipWarden project, its name, or "owner/name". Without it, the repository of the current worktree, else the global defaults.'
            }
        ]
    },

    /* Tasks ------------------------------------------------------------------------------------------------------------ */
    {
        name: 'task.connections',
        title: 'List the task managers',
        description: 'Lists the task manager connections with their collections. A collection is, for example, a ClickUp list or a Jira project.',
        kind: 'read',
        params: [{ name: 'collections', type: 'boolean', description: 'True also lists the collections of each connection.' }]
    },
    {
        name: 'task.list',
        title: 'List the tasks',
        description: 'Lists the tasks of a collection.',
        kind: 'read',
        params: [
            CONNECTION,
            { name: 'collection', type: 'string', description: 'The ID of the collection. Without it, the selected collection of the connection.' },
            { name: 'query', type: 'string', description: 'A search text.' },
            { name: 'filter', type: 'string', description: 'The ID of a filter of the task manager, for example "assigned-to-me".' }
        ]
    },
    {
        name: 'task.get',
        title: 'Get a task',
        description: 'Shows a task with its status, its description, and its newest comments.',
        kind: 'read',
        params: [TASK, CONNECTION, WORKTREE]
    },
    {
        name: 'task.progress',
        title: 'Show the progress of a task',
        description:
            'Shows the progress of a task on the factory line. The progress has one step for each station: intake, build, pull request, CI, review, merge, and cleanup. Each step is "done", "working", "waiting", "blocked", or "todo". "waiting" means that a person must do something. The steps after the current step are "todo". A step is "automated" when an automation of the factory of the repository does the step. Each linked pull request has its own steps in "pullRequests". The task follows the pull request that is furthest behind. The task must have a worktree or a linked pull request.',
        kind: 'read',
        params: [TASK, CONNECTION, WORKTREE]
    },
    {
        name: 'task.pr.list',
        title: 'List the pull requests of a task',
        description:
            'Lists the pull requests that are linked to a task. With "pr", lists the tasks that are linked to the pull request. A task can have many pull requests, and a pull request can have many tasks.',
        kind: 'read',
        params: [
            TASK,
            CONNECTION,
            WORKTREE,
            {
                name: 'pr',
                type: 'string',
                description: 'A pull request: its web address, or "owner/name#number". With it, the operation lists the tasks of this pull request.'
            }
        ]
    },
    {
        name: 'task.pr.link',
        title: 'Link a pull request to a task',
        description:
            'Links a pull request to a task. The task view and task.progress then show the progress of the pull request. ShipWarden links the pull request of a worktree to the task of the worktree automatically. Use this operation for a pull request of another worktree or repository.',
        kind: 'write',
        params: [
            TASK,
            CONNECTION,
            WORKTREE,
            {
                name: 'pr',
                type: 'string',
                positional: true,
                description: 'The pull request: its web address, or "owner/name#number". Without it, the pull request of the worktree branch.'
            }
        ]
    },
    {
        name: 'task.pr.unlink',
        title: 'Remove the link between a pull request and a task',
        description:
            'Removes the link between a pull request and a task. ShipWarden then does not link this pull request to this task automatically again. The pull request and the task do not change.',
        kind: 'confirm',
        params: [TASK, CONNECTION, WORKTREE, { ...PR_PARAM, required: true, positional: true }]
    },
    {
        name: 'task.create',
        title: 'Create a task',
        description: 'Creates a task in a collection of a task manager.',
        kind: 'write',
        params: [
            { name: 'title', type: 'string', required: true, positional: true, description: 'The title of the task.' },
            { name: 'description', type: 'string', description: 'The description in Markdown.' },
            CONNECTION,
            { name: 'collection', type: 'string', description: 'The ID of the collection. Without it, the selected collection of the connection.' },
            { name: 'status', type: 'string', description: 'The name or the ID of the status. Without it, the first status.' },
            { name: 'parent', type: 'string', description: 'The ID of the parent task. The new task is a subtask.' }
        ]
    },
    {
        name: 'task.update',
        title: 'Change a task',
        description: 'Changes the title, the description, or the status of a task. Give only the values to change.',
        kind: 'write',
        params: [
            TASK,
            { name: 'title', type: 'string', description: 'The new title.' },
            { name: 'description', type: 'string', description: 'The new description in Markdown.' },
            { name: 'status', type: 'string', description: 'The name or the ID of the new status.' },
            CONNECTION,
            WORKTREE
        ]
    },
    {
        name: 'task.status',
        title: 'Change the status of a task',
        description: 'Moves a task to a status. A wrong name gives the list of the statuses of the task.',
        kind: 'write',
        approval: 'set_task_status',
        params: [
            { name: 'status', type: 'string', required: true, positional: true, description: 'The name or the ID of the new status.' },
            TASK,
            CONNECTION,
            WORKTREE
        ]
    },
    {
        name: 'task.comment',
        title: 'Comment on a task',
        description: 'Adds a comment to a task.',
        kind: 'write',
        params: [{ name: 'body', type: 'string', required: true, positional: true, description: 'The comment in Markdown.' }, TASK, CONNECTION, WORKTREE]
    }
];

const BY_NAME = new Map(OPS.map(spec => [spec.name, spec]));
const BY_TOOL = new Map(OPS.map(spec => [opToolName(spec.name), spec]));

/** Returns the spec of an operation, or undefined. */
export function findOp(name: string): OpSpec | undefined {
    return BY_NAME.get(name);
}

/** The name of the MCP tool of an operation, for example "plan_step_add". */
export function opToolName(name: string): string {
    return name.replace(/\./g, '_');
}

/** Returns the operation of an MCP tool name, or undefined. Only the operations that the MCP server gives count. */
export function opOfTool(tool: string): OpSpec | undefined {
    const spec = BY_TOOL.get(tool);
    return spec && spec.mcp !== false ? spec : undefined;
}

/** The approval ID of an operation. */
export function opApproval(spec: OpSpec): string {
    return spec.approval ?? spec.name;
}

/** The approval IDs of the "write" operations. Only these IDs go into the approval file. */
const APPROVALS = new Map(OPS.filter(spec => spec.kind === 'write').map(spec => [opApproval(spec), spec]));

/** Returns true for the approval ID of a "write" operation. */
export function isOpApproval(id: string): boolean {
    return APPROVALS.has(id);
}

/** The title of the operation with this approval ID, or undefined. */
export function opApprovalTitle(id: string): string | undefined {
    return APPROVALS.get(id)?.title ?? OPS.find(spec => opApproval(spec) === id)?.title;
}

/** The CLI flag of a param, for example "--delete-branch". */
export function opFlag(name: string): string {
    return `--${name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`;
}

/** The JSON Schema of the input of an operation, for the MCP tool list. */
export function opInputSchema(spec: OpSpec): { type: 'object'; properties: Record<string, unknown>; required?: string[]; additionalProperties: false } {
    const properties: Record<string, unknown> = {};
    for (const param of spec.params) {
        const schema: Record<string, unknown> = { description: param.description };
        switch (param.type) {
            case 'strings':
                schema.type = 'array';
                schema.items = { type: 'string' };
                break;
            case 'json':
                break;
            default:
                schema.type = param.type;
        }
        if (param.enum) schema.enum = [...param.enum];
        properties[param.name] = schema;
    }
    const required = spec.params.filter(param => param.required).map(param => param.name);
    return { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false };
}

/** The usage line of an operation in the CLI, for example "plan step add <plan> --title <text> [--repo <text>]". */
export function opUsage(spec: OpSpec): string {
    const parts = [spec.name.split('.').join(' ')];
    for (const param of spec.params) {
        if (param.positional) {
            parts.push(param.required ? `<${param.name}>` : `[${param.name}]`);
            continue;
        }
        const flag = opFlag(param.name);
        const value = param.type === 'boolean' ? flag : `${flag} <${param.enum ? param.enum.join('|') : valueHint(param.type)}>`;
        parts.push(param.required ? value : `[${value}]`);
    }
    return parts.join(' ');
}

function valueHint(type: OpParamType): string {
    switch (type) {
        case 'number':
            return 'number';
        case 'strings':
            return 'text';
        case 'json':
            return 'json|@file';
        default:
            return 'text';
    }
}

/**
 * Checks the input of an operation. Returns the clean input, or an error message. A number or a boolean can come as a
 * text, because a CLI flag is always a text. Unknown values give an error, so a typo does not go unseen.
 */
export function checkOpInput(spec: OpSpec, raw: Record<string, unknown>): { input: Record<string, unknown> } | { error: string } {
    const input: Record<string, unknown> = {};
    for (const key of Object.keys(raw)) {
        if (raw[key] === undefined) continue;
        if (!spec.params.some(param => param.name === key)) return { error: `"${spec.name}" does not take the value "${key}".` };
    }
    for (const param of spec.params) {
        const value = raw[param.name];
        if (value === undefined || value === null || value === '') {
            if (param.required) return { error: `"${spec.name}" needs the value "${param.name}". ${param.description}` };
            continue;
        }
        const checked = checkValue(param, value);
        if ('error' in checked) return checked;
        input[param.name] = checked.value;
    }
    return { input };
}

function checkValue(param: OpParam, value: unknown): { value: unknown } | { error: string } {
    const fail = (expected: string) => ({ error: `The value of "${param.name}" must be ${expected}.` });
    switch (param.type) {
        case 'string': {
            if (typeof value !== 'string' && typeof value !== 'number') return fail('a text');
            const text = String(value);
            if (param.enum && !param.enum.includes(text)) return fail(`one of: ${param.enum.join(', ')}`);
            return { value: text };
        }
        case 'number': {
            const number = typeof value === 'string' && value.trim() ? Number(value) : value;
            if (typeof number !== 'number' || !Number.isFinite(number)) return fail('a number');
            return { value: number };
        }
        case 'boolean':
            if (value === true || value === 'true') return { value: true };
            if (value === false || value === 'false') return { value: false };
            return fail('true or false');
        case 'strings': {
            const list = Array.isArray(value) ? value : [value];
            if (!list.every(item => typeof item === 'string')) return fail('a list of texts');
            return { value: list };
        }
        case 'json':
            if (typeof value !== 'string') return { value };
            try {
                return { value: JSON.parse(value) as unknown };
            } catch {
                return fail('valid JSON');
            }
    }
}
