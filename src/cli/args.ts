import type { CliArgs, CliCommand } from '@shared/cli';
import { OPS, opFlag, opUsage, type OpSpec } from '@shared/ops';

/** The result of the parse. */
export type ParsedArgs =
    | { kind: 'help'; text: string }
    | { kind: 'version' }
    | { kind: 'error'; message: string }
    | { kind: 'skill'; action: 'print' | 'install'; dir?: string; json: boolean }
    | {
          kind: 'request';
          command: CliCommand;
          args: CliArgs;
          json: boolean;
          /** The param that gets the text of stdin, for the value "-". */
          stdin?: string;
          /** The params that get the text of a file, for a JSON value "@<file>". "input" is the full input. */
          files?: Record<string, string>;
      };

/** The groups of the help, in order. */
const GROUPS: { prefix: string; title: string }[] = [
    { prefix: 'status', title: 'App' },
    { prefix: 'project', title: 'Projects' },
    { prefix: 'worktree', title: 'Worktrees' },
    { prefix: 'script', title: 'Scripts of a repository' },
    { prefix: 'file', title: 'Files of a worktree' },
    { prefix: 'conflict', title: 'Merge conflicts' },
    { prefix: 'agent', title: 'Agents' },
    { prefix: 'plan', title: 'Plans' },
    { prefix: 'group', title: 'PR groups' },
    { prefix: 'chat', title: 'Chats about a plan or a PR group' },
    { prefix: 'automation', title: 'Automations' },
    { prefix: 'factory', title: 'Factory' },
    { prefix: 'blueprint', title: 'Blueprints' },
    { prefix: 'pr', title: 'Pull requests' },
    { prefix: 'review', title: 'Agent reviews' },
    { prefix: 'task', title: 'Tasks' }
];

const words = (spec: OpSpec) => spec.name.split('.');

/** The first sentence of a text. */
function firstSentence(text: string): string {
    const end = text.search(/\.(\s|$)/);
    return end < 0 ? text : text.slice(0, end + 1);
}

/** The short usage of a command: the words and the positional values. */
function shortUsage(spec: OpSpec): string {
    const positional = spec.params.filter(param => param.positional).map(param => (param.required ? `<${param.name}>` : `[${param.name}]`));
    return [...words(spec), ...positional].join(' ');
}

/** The text of `shipwarden help`, or of `shipwarden <group> --help` with a group. */
export function helpText(group?: string): string {
    const entry = (usage: string, summary: string) => `  shipwarden ${usage}\n      ${summary}`;
    const groups = GROUPS.filter(item => !group || item.prefix === group);
    const sections = groups.map(item => {
        const specs = OPS.filter(spec => words(spec)[0] === item.prefix);
        return [`${item.title}:`, ...specs.map(spec => entry(shortUsage(spec), firstSentence(spec.description)))].join('\n');
    });
    return [
        'Control ShipWarden from a terminal. ShipWarden must be open.',
        '',
        ...sections.flatMap(section => [section, '']),
        ...(group ? [] : ['Other:', entry('skill [install [--dir <folder>]]', 'Print the agent skill file, or install it (default: ~/.claude/skills).'), '']),
        'Options:',
        '  --json            Print the result as JSON.',
        '  --input <json>    Give all values as one JSON object. "@<file>" reads the file, "-" reads stdin.',
        '  --help            Show the help. After a command, show all its values.',
        '  --version         Show the version of the CLI.',
        '',
        'A <worktree> is a path, a branch, or a name. Without --worktree, the command uses the worktree of the working folder.',
        'A value "-" reads stdin. A JSON value "@<file>" reads the file.',
        'The commands that change something ask for your approval in ShipWarden the first time in each worktree.',
        'A merge, a delete, and a stop ask each time.'
    ].join('\n');
}

/** The help of one command, with all its values. */
export function commandHelp(spec: OpSpec): string {
    const lines = [`Usage: shipwarden ${opUsage(spec)}`, '', spec.description];
    if (spec.params.length > 0) {
        lines.push('', 'Values:');
        for (const param of spec.params) {
            const name = param.positional
                ? `<${param.name}>`
                : param.type === 'boolean'
                  ? `${opFlag(param.name)}, --no-${opFlag(param.name).slice(2)}`
                  : `${opFlag(param.name)} <${param.type === 'json' ? 'json|@file' : param.type === 'number' ? 'number' : 'text'}>`;
            const notes = [
                param.required ? 'Required.' : '',
                param.enum ? `One of: ${param.enum.join(', ')}.` : '',
                param.type === 'strings' ? 'Give it more than once for a list.' : ''
            ]
                .filter(Boolean)
                .join(' ');
            lines.push(`  ${name}`, `      ${param.description}${notes ? ` ${notes}` : ''}`);
        }
    }
    if (spec.kind !== 'read')
        lines.push(
            '',
            spec.kind === 'confirm' ? 'ShipWarden asks for your approval each time.' : 'ShipWarden asks for your approval the first time in each worktree.'
        );
    return lines.join('\n');
}

/** Returns the operation of the longest match of the first words, and the number of words of its name. */
function matchOp(commandWords: readonly string[]): OpSpec | undefined {
    let best: OpSpec | undefined;
    for (const spec of OPS) {
        const name = words(spec);
        if (name.length > commandWords.length) continue;
        if (name.every((word, index) => commandWords[index] === word) && (!best || name.length > words(best).length)) best = spec;
    }
    return best;
}

function camel(name: string): string {
    return name.replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase());
}

/** Parses the words after `shipwarden`. */
export function parseArgs(argv: readonly string[]): ParsedArgs {
    const flagAt = argv.findIndex(word => word.startsWith('-') && word !== '-');
    const lead = (flagAt < 0 ? argv : argv.slice(0, flagAt)).filter(word => word !== '--');
    const has = (...names: string[]) => argv.some(word => names.includes(word));
    if (has('--version', '-v') && argv.length === 1) return { kind: 'version' };
    if (argv.length === 0 || lead[0] === 'help') {
        const target = lead[0] === 'help' ? lead.slice(1) : [];
        const spec = target.length ? matchOp(target) : undefined;
        if (spec && words(spec).length === target.length) return { kind: 'help', text: commandHelp(spec) };
        return { kind: 'help', text: helpText(GROUPS.some(group => group.prefix === target[0]) ? target[0] : undefined) };
    }
    if (lead[0] === 'skill') return parseSkill(argv);

    const spec = matchOp(lead);
    if (!spec) {
        const group = GROUPS.find(item => item.prefix === lead[0]);
        if (group) return has('--help', '-h') || lead.length === 1 ? { kind: 'help', text: helpText(group.prefix) } : unknown(lead);
        if (has('--help', '-h')) return { kind: 'help', text: helpText() };
        return unknown(lead);
    }
    if (has('--help', '-h')) return { kind: 'help', text: commandHelp(spec) };
    return parseCommand(spec, argv.slice(words(spec).length));
}

function unknown(lead: readonly string[]): ParsedArgs {
    return { kind: 'error', message: `Unknown command "${lead.slice(0, 3).join(' ')}". Run "shipwarden help".` };
}

function parseSkill(argv: readonly string[]): ParsedArgs {
    const action = argv[1] && !argv[1].startsWith('-') ? argv[1] : 'print';
    if (action !== 'print' && action !== 'install') return { kind: 'error', message: `Unknown skill command "${action}". Use "skill" or "skill install".` };
    const dirAt = argv.indexOf('--dir');
    const inline = argv.find(word => word.startsWith('--dir='));
    const dir = inline ? inline.slice('--dir='.length) : dirAt >= 0 ? argv[dirAt + 1] : undefined;
    if (dirAt >= 0 && (!dir || dir.startsWith('--'))) return { kind: 'error', message: 'Give a value after --dir.' };
    return { kind: 'skill', action, ...(dir ? { dir } : {}), json: argv.includes('--json') };
}

/** Parses the values of one command. */
function parseCommand(spec: OpSpec, rest: readonly string[]): ParsedArgs {
    const usage = `Usage: shipwarden ${opUsage(spec)}`;
    const args: CliArgs = {};
    const files: Record<string, string> = {};
    const positional: string[] = [];
    let stdin: string | undefined;
    let json = false;
    const take = (name: string, value: string): string | undefined => {
        if (value === '-') {
            if (stdin) return 'Only one value can read stdin.';
            stdin = name;
        }
        const param = spec.params.find(item => item.name === name);
        if (value.startsWith('@') && value.length > 1 && (name === 'input' || param?.type === 'json')) files[name] = value.slice(1);
        if (param?.type === 'strings') {
            const list = Array.isArray(args[name]) ? (args[name] as string[]) : [];
            args[name] = [...list, value];
        } else {
            args[name] = value;
        }
        return undefined;
    };
    for (let index = 0; index < rest.length; index += 1) {
        const word = rest[index];
        if (word === '--') {
            positional.push(...rest.slice(index + 1));
            break;
        }
        if (!word.startsWith('--') || word.length <= 2) {
            positional.push(word);
            continue;
        }
        const equals = word.indexOf('=');
        const flag = equals > 0 ? word.slice(2, equals) : word.slice(2);
        const inline = equals > 0 ? word.slice(equals + 1) : undefined;
        if (flag === 'json' && inline === undefined) {
            json = true;
            continue;
        }
        const negated = flag.startsWith('no-') ? camel(flag.slice(3)) : undefined;
        const name = flag === 'input' ? 'input' : camel(flag);
        const param =
            spec.params.find(item => item.name === name) ?? (negated ? spec.params.find(item => item.name === negated && item.type === 'boolean') : undefined);
        if (!param && name !== 'input') return { kind: 'error', message: `Unknown option --${flag} for "${words(spec).join(' ')}". ${usage}` };
        if (param?.type === 'boolean') {
            if (param.name === negated && inline === undefined) args[param.name] = false;
            else if (inline === undefined) args[param.name] = true;
            else if (inline === 'true' || inline === 'false') args[param.name] = inline === 'true';
            else return { kind: 'error', message: `The option --${flag} takes no value, or "=true" or "=false".` };
            continue;
        }
        let value = inline;
        if (value === undefined) {
            const next = rest[index + 1];
            if (next === undefined || (next.startsWith('--') && next.length > 2)) return { kind: 'error', message: `Give a value after --${flag}.` };
            value = next;
            index += 1;
        }
        const problem = take(name, value);
        if (problem) return { kind: 'error', message: problem };
    }
    const positionals = spec.params.filter(param => param.positional);
    if (positional.length > 0 && positionals.length === 0) {
        return { kind: 'error', message: `"${words(spec).join(' ')}" takes no value "${positional[0]}". ${usage}` };
    }
    for (const [index, param] of positionals.entries()) {
        const last = index === positionals.length - 1;
        const value = last ? positional.slice(index).join(' ') : positional[index];
        const problem = value ? take(param.name, value) : undefined;
        if (problem) return { kind: 'error', message: problem };
    }
    const inputGiven = 'input' in args;
    for (const param of spec.params) {
        if (param.required && args[param.name] === undefined && !inputGiven) return { kind: 'error', message: usage };
    }
    if (typeof args.timeout === 'string') {
        const seconds = Number(args.timeout);
        if (!Number.isFinite(seconds) || seconds <= 0) return { kind: 'error', message: 'The value of --timeout must be a number of seconds.' };
    }
    return {
        kind: 'request',
        command: spec.name,
        args,
        json,
        ...(stdin ? { stdin } : {}),
        ...(Object.keys(files).length ? { files } : {})
    };
}
