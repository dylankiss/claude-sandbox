// Start a command (the extension's Claude, with its arguments) in srt, with the settings and environment of this session.

import cp from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { claudeFolder } from './editors.mjs';
import { configDir, holdsHome, isMac, stateDir } from './platform.mjs';
import { readConfig, recordedRepositories } from './repos.mjs';

export const installDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// srt, wherever npm installed it: next to claude-sandbox, or in a node_modules above.
const srtDir = (() => {
    try {
        return path.dirname(createRequire(import.meta.url).resolve('@anthropic-ai/sandbox-runtime/package.json'));
    } catch {
        return path.join(installDir, 'node_modules/@anthropic-ai/sandbox-runtime');
    }
})();
export const srtCli = path.join(srtDir, 'dist/cli.js');
const sandboxExecPlus = path.join(installDir, 'lib/sandbox-exec-plus');

// Names of environment variables that usually hold secrets. Visual Studio Code passes its whole environment on, and
// what's in it would be readable by everything in the sandbox.
const SECRET = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|(^|_)(KEY|API_?KEY|PAT|AUTH|BEARER|COOKIE|DSN)(_|$)/i;
// What the extension passes Claude Code itself, which it needs.
const KEPT = /^(CLAUDE_CODE_|CLAUDE_AGENT_)/;

/**
 * The environment without the variables that look like secrets, except those kept by name in the configuration. A
 * token of Claude's own never passes: the only one the sandbox gets is the masked one claude-sandbox hands over.
 */
export function sandboxEnv(env, keep = []) {
    return Object.fromEntries(Object.entries(env).filter(([name]) => name !== 'CLAUDE_CODE_OAUTH_TOKEN'
        && (!SECRET.test(name) || KEPT.test(name) || keep.includes(name))));
}

export const TOKEN_VAR = 'CLAUDE_CODE_OAUTH_TOKEN';
const API_HOST = 'api.anthropic.com';

/**
 * Keeps the token out of the sandbox: Claude gets a stand-in, and srt's proxy puts the real token in its place on
 * requests to Anthropic's API only. srt has to decrypt that traffic for it; other hosts' traffic stays untouched, unless
 * the settings say otherwise.
 */
export function maskToken(settings) {
    const network = (settings.network ??= {});
    network.tlsTerminate ??= { excludeDomains: (network.allowedDomains ?? []).filter((domain) => domain !== API_HOST) };
    const credentials = (settings.credentials ??= {});
    credentials.envVars = [...(credentials.envVars ?? []).filter(({ name }) => name !== TOKEN_VAR), { name: TOKEN_VAR, mode: 'mask', injectHosts: [API_HOST] }];
    return settings;
}

/**
 * The srt settings of this session: yours, plus the repositories of worktrees in the configured folders, read and
 * write except what git would run, and claude-sandbox's own files out of reach. Written where the sandbox can't change
 * it, under a name of its contents, so sessions never step on each other.
 */
export function sessionSettings(settingsFile, config, command = [], { withToken = false } = {}) {
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    if (withToken) maskToken(settings);
    const fsSettings = (settings.filesystem ??= {});
    const add = (key, entries) => {
        fsSettings[key] = [...new Set([...(fsSettings[key] ?? []), ...entries])];
    };
    const repos = recordedRepositories(config);
    // The temporary folders, by their real path: on macOS, `/tmp` and `$TMPDIR` are links into `/private`.
    add('allowWrite', [...new Set(['/tmp', os.tmpdir()].filter((p) => fs.existsSync(p)).map((p) => fs.realpathSync(p)))]);
    add('allowRead', repos);
    // On Linux, srt runs its seccomp helper inside the sandbox, from where claude-sandbox installed it.
    if (!isMac) add('allowRead', [path.join(srtDir, 'vendor/seccomp')]);
    // The Claude binary of the editor's extension, wherever that editor keeps its extensions.
    if (command[0] && path.isAbsolute(command[0])) {
        const folder = claudeFolder(command[0]);
        add('allowRead', [holdsHome(folder) ? fs.realpathSync(command[0]) : folder]);
    }
    // The other folders of a multi-root window, which the extension passes with `--add-dir`: the sandbox opens them as it
    // opens the workspace.
    const added = addedFolders(command).filter((folder) => !holdsHome(folder));
    add('allowRead', added);
    add('allowWrite', added);
    add('allowWrite', repos);
    add('denyWrite', [...repos.flatMap((repo) => ['config', 'hooks', 'info'].map((name) => path.join(repo, name))), configDir, stateDir, installDir, srtDir]);
    // The settings file too, wherever CLAUDE_SANDBOX_SETTINGS puts it.
    add('denyWrite', [settingsFile]);
    add('denyRead', [configDir, stateDir, settingsFile]);
    const content = `${JSON.stringify(settings, null, 2)}\n`;
    const file = path.join(stateDir, `srt-settings-${crypto.createHash('sha256').update(content).digest('hex').slice(0, 16)}.json`);
    if (!fs.existsSync(file)) {
        fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(`${file}.${process.pid}`, content, { mode: 0o600 });
        fs.renameSync(`${file}.${process.pid}`, file);
    } else {
        const now = new Date();
        fs.utimesSync(file, now, now);
    }
    removeOld(stateDir, /^srt-settings-[0-9a-f]+\.json(\.\d+)?$/);
    return file;
}

const WEEK = 7 * 24 * 60 * 60 * 1000;

/**
 * Removes what a name matches in a folder, once it's a week old: session settings files (each use touches its file),
 * and the empty folders of windows on a folder that holds home.
 */
function removeOld(folder, name, { recursive = false } = {}) {
    for (const entry of fs.readdirSync(folder)) {
        if (!name.test(entry)) continue;
        try {
            const file = path.join(folder, entry);
            if (Date.now() - fs.lstatSync(file).mtimeMs > WEEK) fs.rmSync(file, { recursive });
        } catch {
            // Removed by another session in the meantime.
        }
    }
}

/**
 * macOS only, until srt does it: route srt's one call to `/usr/bin/sandbox-exec` through sandbox-exec-plus, which adds
 * the rules that keep `.git` links out of reach (see there). If srt starts the command another way, nothing runs.
 */
function guardGit() {
    if (!/^[\w/.-]+$/.test(sandboxExecPlus)) throw new Error(`claude-sandbox is installed in a folder with unusual characters: ${installDir}`);
    const refuse = () => {
        process.stderr.write('claude-sandbox: srt started the command without sandbox-exec as expected, so nothing runs.\n');
        process.exit(1);
    };
    const spawn = cp.spawn;
    cp.spawn = function (cmd, ...rest) {
        const routed = routeSandboxExec(cmd, rest);
        if (routed === undefined) refuse();
        return spawn.call(this, routed, ...rest);
    };
    // srt doesn't start sandbox-exec any other way: if it ever does, nothing runs.
    for (const name of ['spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']) {
        const original = cp[name];
        cp[name] = function (cmd, ...rest) {
            if (mentionsSandboxExec(cmd, rest)) refuse();
            return original.call(this, cmd, ...rest);
        };
    }
    syncBuiltinESMExports();
}

const SANDBOX_EXEC = '/usr/bin/sandbox-exec -p ';
const mentionsSandboxExec = (cmd, rest) => [cmd, ...rest.flat()].some((arg) => typeof arg === 'string' && arg.includes('sandbox-exec'));

/**
 * The command `cp.spawn` should run in place of `cmd`: srt's shell command with sandbox-exec-plus in place of
 * sandbox-exec, any other command unchanged, or undefined if it must not run (a shell command without sandbox-exec, or
 * sandbox-exec started another way).
 */
export function routeSandboxExec(cmd, rest) {
    const options = rest.find((arg) => arg && typeof arg === 'object' && !Array.isArray(arg));
    if (typeof cmd === 'string' && options?.shell) return cmd.includes(SANDBOX_EXEC) ? cmd.replaceAll(SANDBOX_EXEC, `/bin/bash ${sandboxExecPlus} -p `) : undefined;
    return mentionsSandboxExec(cmd, rest) ? undefined : cmd;
}

/**
 * The entries of the default settings' lists that someone's settings lack, as `section.key: entry`: an update adds
 * new defaults to the template only, since the settings are theirs.
 */
export function missingDefaults(defaults, settings) {
    const missing = [];
    for (const [section, lists] of Object.entries(defaults)) {
        for (const [key, entries] of Object.entries(lists ?? {})) {
            if (!Array.isArray(entries)) continue;
            const have = new Set(settings?.[section]?.[key] ?? []);
            missing.push(...entries.filter((entry) => !have.has(entry)).map((entry) => `${section}.${key}: ${entry}`));
        }
    }
    return missing;
}

/** The folders given to Claude with `--add-dir <folder>` or `--add-dir=<folder>`, by their real path, if they exist. */
export function addedFolders(command) {
    const folders = command.flatMap((arg, i) => (arg === '--add-dir' ? [command[i + 1]] : arg.startsWith('--add-dir=') ? [arg.slice(10)] : []));
    return folders.filter((folder) => folder && path.isAbsolute(folder) && fs.existsSync(folder)).map((folder) => fs.realpathSync(folder));
}

export async function launch(command, { settingsFile, token }) {
    const config = readConfig();
    const cwd = fs.realpathSync(process.cwd());
    if (holdsHome(cwd)) {
        // The extension starts its helpers from `/` when no folder is open, and a window can be opened on the home folder.
        removeOld(os.tmpdir(), /^claude-sandbox-empty-\w+$/, { recursive: true });
        const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sandbox-empty-'));
        process.stderr.write(`claude-sandbox: ${cwd} holds your home folder, so the sandbox starts in an empty folder instead: ${empty}\n`);
        process.chdir(empty);
    }
    const env = sandboxEnv(process.env, config.keepEnv);
    if (token) env[TOKEN_VAR] = token;
    // The editor brings its own Claude, and the sandbox couldn't write an update anyway.
    env.DISABLE_AUTOUPDATER = '1';
    // Signing and the file system monitor need what the sandbox hides, so they would only fail there.
    const gitOptions = [['commit.gpgsign', 'false'], ['tag.gpgsign', 'false'], ['core.fsmonitor', 'false']];
    let count = Number(env.GIT_CONFIG_COUNT ?? 0);
    for (const [key, value] of gitOptions) Object.assign(env, { [`GIT_CONFIG_KEY_${count}`]: key, [`GIT_CONFIG_VALUE_${count++}`]: value });
    env.GIT_CONFIG_COUNT = String(count);
    for (const name of Object.keys(process.env)) delete process.env[name];
    Object.assign(process.env, env);

    // Claude Code's own sandbox can't start inside this one, and would fail the first command. This one covers more.
    if (path.basename(command[0]) === 'claude') command = [command[0], '--settings', '{"sandbox":{"enabled":false}}', ...command.slice(1)];
    if (isMac) guardGit();
    process.argv = [process.argv[0], srtCli, '--settings', sessionSettings(settingsFile, config, command, { withToken: Boolean(token) }), '--', ...command];
    await import(pathToFileURL(srtCli).href);
}
