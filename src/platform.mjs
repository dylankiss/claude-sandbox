// What differs between macOS and Linux: where things are, and where the token is kept.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const isMac = process.platform === 'darwin';
export const home = os.homedir();
const user = os.userInfo().username;

const xdg = (name, fallback) => process.env[name] || path.join(home, fallback);
export const configDir = path.join(xdg('XDG_CONFIG_HOME', '.config'), 'claude-sandbox');
export const stateDir = path.join(xdg('XDG_STATE_HOME', '.local/state'), 'claude-sandbox');
export const expand = (p) => (p === '~' ? home : p.startsWith('~/') ? path.join(home, p.slice(2)) : p);
export const tilde = (p) => (p.startsWith(home + path.sep) ? `~${p.slice(home.length)}` : p);

/**
 * Whether a folder holds the home folder (`/`, `/Users`, `~`): opened in the sandbox, it would open everything the
 * sandbox hides. Compare real paths.
 */
export function holdsHome(folder, homeDir = fs.realpathSync(home)) {
    const relative = path.relative(folder, homeDir);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export const run = (cmd, args, options = {}) => spawnSync(cmd, args, { encoding: 'utf8', ...options });
const hasCommand = (cmd) => run('sh', ['-c', 'command -v "$1"', 'sh', cmd]).status === 0;

// The token of Claude in the sandbox, kept outside it: the sandbox can't read the Keychain, the keyring or this folder.
const SERVICE = 'claude-sandbox';
const tokenFile = path.join(configDir, 'token');

const keychain = {
    name: 'your Keychain',
    read: () => {
        const r = run('security', ['find-generic-password', '-s', SERVICE, '-a', user, '-w']);
        return (r.status === 0 && r.stdout.trim()) || undefined;
    },
    // Through `security -i`, so the token isn't in the arguments of a process, where other processes could see it.
    write: (token) => run('security', ['-i'], { input: `add-generic-password -U -s ${SERVICE} -a "${user}" -w ${token}\n` }),
    remove: () => run('security', ['delete-generic-password', '-s', SERVICE, '-a', user]).status === 0,
};

const keyring = {
    name: 'your keyring',
    read: () => {
        const r = run('secret-tool', ['lookup', 'service', SERVICE, 'account', user]);
        return (r.status === 0 && r.stdout.trim()) || undefined;
    },
    write: (token) => run('secret-tool', ['store', `--label=${SERVICE}`, 'service', SERVICE, 'account', user], { input: token }),
    remove: () => run('secret-tool', ['clear', 'service', SERVICE, 'account', user]).status === 0,
};

const tokenFileStore = {
    name: tilde(tokenFile),
    read: () => {
        try {
            return fs.readFileSync(tokenFile, 'utf8').trim() || undefined;
        } catch {
            return undefined;
        }
    },
    write: (token) => {
        fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
    },
    remove: () => {
        const had = fs.existsSync(tokenFile);
        fs.rmSync(tokenFile, { force: true });
        return had;
    },
};

export const tokenStore = isMac ? keychain : hasCommand('secret-tool') ? keyring : tokenFileStore;
