import { conflictBlocks, hasConflictMarkers, parseConflicts, resolveConflictText, type ConflictChoice, type ConflictContents } from '@shared/merge-conflict';
import { remoteHostOf } from '@shared/workspace-path';
import { CliError } from '../cli/cli-server';
import { textHash } from '../files/file-service';
import { approveChange, requiredPath, run, targetOf, type Target } from './file-ops';
import type { OpCall, OpHandler, OpsChanges } from './ops-runner';

interface ConflictTarget extends Target {
    changes: OpsChanges;
    path: string;
    conflict: ConflictContents;
}

/** Returns the file of the call and its conflict. A file without a conflict gives an error with the files that have one. */
async function conflictOf(call: OpCall): Promise<ConflictTarget> {
    const target = await targetOf(call);
    const path = requiredPath(call, target.worktree, 'file');
    const changes = call.service.changes(target.worktree.path);
    const conflict = await run(changes.conflictContents(path));
    if (!conflict) {
        const files = (await run(changes.status())).conflicted.map(change => change.path);
        throw new CliError(
            'notFound',
            files.length
                ? `"${path}" has no merge conflict. The files with a conflict: ${files.join(', ')}.`
                : `The worktree ${target.worktree.path} has no merge conflicts.`
        );
    }
    return { ...target, changes, path, conflict };
}

/** True when the file has no lines to merge: it is binary, or a side deleted it. */
const fullFileOnly = ({ binary, has }: ConflictContents) => binary || !has.current || !has.incoming;

/** Returns the text of the working file, or fails when the file does not exist. */
function workingText({ conflict, path }: ConflictTarget): string {
    if (conflict.working === null) {
        throw new CliError('notFound', `The working file "${path}" does not exist. Use conflict.reset to make it and its conflicts again.`);
    }
    return conflict.working;
}

const label = ({ title, detail }: { title: string; detail?: string }) => (detail ? `${title} (${detail})` : title);

export const CONFLICT_OPS: Record<string, OpHandler> = {
    async 'conflict.list'(call) {
        const { worktree } = await targetOf(call);
        const status = await run(call.service.changes(worktree.path).status());
        const files = status.conflicted.map(change => change.path);
        const next = status.rebase ? 'The worktree has no merge conflicts. A rebase is in progress.' : 'The worktree has no merge conflicts.';
        return { message: files.join('\n') || next, worktree: worktree.path, files, ...(status.rebase ? { rebase: status.rebase } : {}) };
    },

    async 'conflict.get'(call) {
        const target = await conflictOf(call);
        const { worktree, path, conflict } = target;
        const { labels, has } = conflict;
        const result = { worktree: worktree.path, file: path, labels };
        const sides = `Current: ${label(labels.current)}\nIncoming: ${label(labels.incoming)}`;
        if (fullFileOnly(conflict)) {
            const reason = conflict.binary
                ? 'The file is not UTF-8 text, so it has no lines to merge.'
                : `The ${has.current ? 'incoming' : 'current'} side does not have the file.`;
            return {
                ...result,
                message: `${sides}\n${reason} Use conflict.resolve with "current" or "incoming" to take the full file of a side.`,
                fullFile: true,
                has,
                conflicts: []
            };
        }
        const conflicts = conflictBlocks(parseConflicts(workingText(target))).map(({ current, incoming, base }, index) => ({
            number: index + 1,
            current: current.join('\n'),
            incoming: incoming.join('\n'),
            ...(base ? { base: base.join('\n') } : {})
        }));
        const texts = conflicts.map(item => `Conflict ${item.number}\n--- current\n${item.current}\n--- incoming\n${item.incoming}`);
        const none = 'All conflicts of the file are resolved. Use conflict.done to mark the file as resolved.';
        return { ...result, message: [sides, ...(texts.length ? texts : [none])].join('\n\n'), fullFile: false, has, conflicts };
    },

    async 'conflict.resolve'(call) {
        const target = await conflictOf(call);
        const { worktree, files, changes, path, conflict } = target;
        const use = call.text('use') as ConflictChoice;
        const number = call.number('conflict');
        if (fullFileOnly(conflict)) {
            if (use !== 'current' && use !== 'incoming') {
                throw new CliError('badRequest', `"${path}" has no lines to merge. Give "current" or "incoming" as "use".`);
            }
            if (number !== undefined) throw new CliError('badRequest', `"${path}" has no numbered conflicts. Do not give "conflict".`);
            const action = conflict.has[use] ? `Replace ${path} with the ${use} version` : `Delete ${path}, as the ${use} side did,`;
            await approveChange(call, worktree, `${action} in ${worktree.path}, and mark it as resolved`);
            await run(changes.takeConflictSide(path, use));
            return {
                message: `${conflict.has[use] ? 'Replaced' : 'Deleted'} ${path}, and marked it as resolved.`,
                worktree: worktree.path,
                file: path,
                left: 0
            };
        }
        const text = workingText(target);
        const count = conflictBlocks(parseConflicts(text)).length;
        if (!count) throw new CliError('badRequest', `"${path}" has no open conflicts. Use conflict.done to mark it as resolved.`);
        if (number !== undefined && (!Number.isInteger(number) || number < 1 || number > count)) {
            throw new CliError('badRequest', `"${path}" has the conflicts 1 to ${count}. Use conflict.get to read them.`);
        }
        await approveChange(call, worktree, `Resolve ${number ? `conflict ${number}` : 'all conflicts'} of ${path} in ${worktree.path} with "${use}"`);
        // The save replaces exactly the text of this read. A change during the approval gives a conflict.
        const next = resolveConflictText(text, use, number === undefined ? undefined : number - 1);
        const saved = await run(files.saveFile(path, next, textHash(text)));
        if (saved.status === 'conflict') {
            throw new CliError(
                'badRequest',
                `The file "${path}" changed after ShipWarden read it. ShipWarden did not save it. Read it again with conflict.get.`
            );
        }
        const left = number === undefined ? 0 : count - 1;
        const message = left
            ? `Resolved conflict ${number} of ${path}. ${left} left. The numbers of the conflicts after it are different now.`
            : `Resolved all conflicts of ${path}. Use conflict.done to mark it as resolved.`;
        return { message, worktree: worktree.path, file: path, left };
    },

    async 'conflict.done'(call) {
        const target = await conflictOf(call);
        const { worktree, changes, path, conflict } = target;
        if (fullFileOnly(conflict)) {
            throw new CliError('badRequest', `"${path}" needs the full file of a side. Use conflict.resolve with "current" or "incoming".`);
        }
        const refuse = (text: string) => {
            if (hasConflictMarkers(text)) throw new CliError('badRequest', `"${path}" still has conflict markers. Use conflict.get to read the conflicts.`);
        };
        refuse(workingText(target));
        await approveChange(call, worktree, `Mark ${path} in ${worktree.path} as resolved`);
        // The file can change while the dialog shows.
        refuse((await run(changes.conflictContents(path)))?.working ?? '');
        await run(changes.stage([path]));
        const left = (await run(changes.status())).conflicted.map(change => change.path);
        const next = left.length ? `Files with a conflict: ${left.join(', ')}.` : 'No file has a conflict now.';
        return { message: `Marked ${path} as resolved. ${next}`, worktree: worktree.path, file: path, files: left };
    },

    async 'conflict.reset'(call) {
        const { worktree, changes, path, conflict } = await conflictOf(call);
        if (!conflict.has.current || !conflict.has.incoming) {
            throw new CliError('badRequest', `A side does not have "${path}", so it has no lines to merge. Use conflict.resolve.`);
        }
        const place = remoteHostOf(worktree.path) ? ' on the host' : '';
        await call.approve(`Make all conflicts of ${path} in ${worktree.path} again. The changes in the working file${place} are lost`, worktree.path);
        await run(changes.resetConflict(path));
        return { message: `Made the conflicts of ${path} again.`, worktree: worktree.path, file: path };
    }
};
