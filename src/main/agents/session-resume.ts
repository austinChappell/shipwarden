import * as path from 'path';
import { claudeProjectFolder, MAX_PROJECT_FOLDER } from '@shared/pinned-sessions';
import { isRemoteWorkspacePath, parseWorkspacePath, remoteHostOf } from '@shared/workspace-path';
import { localAgentFiles, type AgentFileHosts, type AgentFileIo } from './agent-files';
import { transcriptPath } from './transcript-reader';

/** The machine of a resume: the transcript and the target folder, as paths on that machine. */
export interface ResumeMachine {
    io: AgentFileIo;
    /** The transcript on the machine. It is in a Claude Code data folder of the machine. */
    source: string;
    /** The target folder on the machine. */
    cwd: string;
    /** Returns the app path of a path on the machine: the same path on this Mac, or the `sw-ssh://` path on a host. */
    toApp(machinePath: string): string;
}

/**
 * Returns the machine of a resume. A session on an SSH host resumes only in a folder of the same host, and a session of
 * this Mac only in a local folder: Claude Code reads the transcript on the machine where it runs.
 * @throws An `Error` when the transcript is not a Claude Code transcript, when the folder is not an absolute path, or
 * when the folder is on another machine.
 */
export function resumeMachineOf(transcript: string, cwd: string, hosts: AgentFileHosts, localRoots: readonly string[]): ResumeMachine {
    const folder = cwd.trim();
    const remote = hosts(transcript);
    if (remote) {
        const host = remoteHostOf(transcript);
        if (remoteHostOf(folder) !== host) {
            throw new Error(`The session is on the SSH host "${host}". Resume it in a worktree on the same host.`);
        }
        const onHost = parseWorkspacePath(folder).path;
        if (!path.isAbsolute(onHost)) throw new Error('The folder of the resume is not an absolute path.');
        return { io: remote.files, source: transcriptPath(remote.path, remote.roots.claude), cwd: onHost, toApp: remote.toApp };
    }
    if (isRemoteWorkspacePath(folder)) throw new Error('The session is on this Mac. Resume it in a local worktree.');
    const source = transcriptPath(transcript, localRoots);
    if (!path.isAbsolute(folder)) throw new Error('The folder of the resume is not an absolute path.');
    return { io: localAgentFiles, source, cwd: folder, toApp: machinePath => machinePath };
}

/**
 * Makes a session available to Claude Code in a target folder and returns the transcript path there. Claude Code finds
 * a session only in the folder of the current working folder, so a different folder gets a copy of the transcript. A
 * transcript of the same session in the target folder stays when it is newer than the source.
 * `projects` is the "projects" folder of Claude Code. Give it when the source is not in that folder, for example a
 * backup copy. `io` reads and copies the files: the default is this Mac, and an SSH host gives its agent files. Throws
 * an error when the source transcript is missing.
 */
export async function copyTranscriptFor(source: string, sessionId: string, cwd: string, projects?: string, io: AgentFileIo = localAgentFiles): Promise<string> {
    const sourceTime = await modifiedAt(source, io);
    if (sourceTime === undefined) {
        throw new Error('ShipWarden cannot find the transcript of the session. Claude Code can delete old transcripts (the setting "cleanupPeriodDays").');
    }
    // <root>/projects/<folder>/<session ID>.jsonl
    const projectsFolder = projects ?? path.dirname(path.dirname(source));
    const destination = path.join(projectsFolder, await projectFolderOf(projectsFolder, cwd, io), `${sessionId}.jsonl`);
    if (destination !== source) {
        const destinationTime = await modifiedAt(destination, io);
        if (destinationTime === undefined || destinationTime < sourceTime) {
            await io.copy(source, destination);
        }
    }
    return destination;
}

/**
 * Returns the name of the Claude Code folder of a working folder. A long path gets a name with a hash from Claude Code.
 * ShipWarden cannot make that hash, so it uses the folder that Claude Code made before: the only folder with the
 * same start.
 */
async function projectFolderOf(projects: string, cwd: string, io: AgentFileIo): Promise<string> {
    const name = claudeProjectFolder(cwd);
    if (name) return name;
    const start = `${cwd.replace(/[^A-Za-z0-9]/g, '-').slice(0, MAX_PROJECT_FOLDER)}-`;
    const matches = (await io.list(projects).catch(() => [])).map(entry => entry.name).filter(entry => entry.startsWith(start));
    if (matches.length === 1) return matches[0] as string;
    throw new Error('The path of the worktree is very long. Start Claude Code in the worktree one time, then resume the session again.');
}

/** Returns the time of the last change of a file, or undefined when the file does not exist. */
export async function modifiedAt(file: string, io: AgentFileIo = localAgentFiles): Promise<number | undefined> {
    return (await io.stat(file))?.mtimeMs;
}
