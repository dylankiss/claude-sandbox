// Folders with git worktrees whose repository is elsewhere, like a multiverse. `claude-sandbox repos add` finds their
// repositories and records them, outside the sandbox: a session only opens what was recorded, since the sandbox can
// write to what leads to a repository.

import fs from 'node:fs';
import path from 'node:path';

import { configDir, expand, holdsHome, tilde } from './platform.mjs';

export const configFile = path.join(configDir, 'config.json');
// `<folder>/<version>/<repository>/.git` is two levels down.
const SEARCH_DEPTH = 3;
const SKIPPED = new Set(['node_modules', '.venv', 'venv', '__pycache__']);

export function readConfig() {
    try {
        return JSON.parse(fs.readFileSync(configFile, 'utf8'));
    } catch (error) {
        if (error.code === 'ENOENT') return {};
        throw new Error(`${configFile} isn't valid JSON: ${error.message}`);
    }
}

function writeConfig(config) {
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(`${configFile}.tmp`, `${JSON.stringify(config, null, 2)}\n`);
    fs.renameSync(`${configFile}.tmp`, configFile);
}

/** The `.git` files under a folder: worktrees (or submodules) whose repository is elsewhere. */
export function findGitFiles(folder) {
    const found = [];
    const walk = (dir, level) => {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        const git = entries.find((e) => e.name === '.git');
        if (git?.isFile()) found.push(path.join(dir, '.git'));
        // Inside a repository, the rest belongs to it.
        if (git || level >= SEARCH_DEPTH) return;
        for (const e of entries) if (e.isDirectory() && !SKIPPED.has(e.name)) walk(path.join(dir, e.name), level + 1);
    };
    walk(folder, 0);
    return found;
}

/** Whether a folder (a real path) may be opened in the sandbox as a repository: a git folder that doesn't hold home. */
export function isRepository(folder) {
    try {
        if (holdsHome(folder)) return false;
        return fs.statSync(path.join(folder, 'HEAD')).isFile()
            && ['objects', 'refs'].every((name) => fs.statSync(path.join(folder, name)).isDirectory());
    } catch {
        return false;
    }
}

/** The repository (common git folder) a `.git` file leads to, or undefined if it leads nowhere it may. */
export function repositoryOf(gitFile) {
    try {
        const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gitFile, 'utf8'));
        if (!match) return undefined;
        const gitDir = path.resolve(path.dirname(gitFile), match[1].trim());
        const commonDirFile = path.join(gitDir, 'commondir');
        const common = fs.existsSync(commonDirFile)
            ? path.resolve(gitDir, fs.readFileSync(commonDirFile, 'utf8').trim())
            : gitDir;
        const real = fs.realpathSync(common);
        return isRepository(real) ? real : undefined;
    } catch {
        return undefined;
    }
}

/** The repositories the worktrees in the configured folders lead to now, each with the number of worktrees. */
export function findRepositories(config = readConfig()) {
    const found = new Map();
    for (const root of (config.gitRoots ?? []).map(expand)) {
        for (const gitFile of findGitFiles(root)) {
            const repo = repositoryOf(gitFile);
            if (repo !== undefined) found.set(repo, (found.get(repo) ?? 0) + 1);
        }
    }
    return found;
}

/** The recorded repositories that may still be opened: a session could have put a link in the place of one. */
export function recordedRepositories(config = readConfig()) {
    const unchanged = (repo) => {
        try {
            return fs.realpathSync(repo) === repo;
        } catch {
            return false;
        }
    };
    return (config.repositories ?? []).filter((repo) => unchanged(repo) && isRepository(repo));
}

/** Find the repositories again, and record them. */
export function refreshRepositories() {
    const config = readConfig();
    config.repositories = [...findRepositories(config).keys()];
    writeConfig(config);
    return config.repositories;
}

export function addRoot(folder) {
    const absolute = path.resolve(expand(folder));
    if (!fs.statSync(absolute, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${absolute} isn't a folder.`);
    const config = readConfig();
    config.gitRoots = [...otherRoots(config, absolute), tilde(absolute)];
    writeConfig(config);
    refreshRepositories();
}

export function removeRoot(folder) {
    const absolute = path.resolve(expand(folder));
    const config = readConfig();
    config.gitRoots = otherRoots(config, absolute);
    writeConfig(config);
    refreshRepositories();
}

const otherRoots = (config, absolute) => (config.gitRoots ?? []).filter((root) => path.resolve(expand(root)) !== absolute);
