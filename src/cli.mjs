// claude-sandbox: run Claude Code inside sandbox-runtime, for the Claude Code extension of Visual Studio Code or a
// terminal. Fails closed: without srt, its settings or a token, nothing runs.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { pathToFileURL } from 'node:url';

import { launch, missingDefaults, installDir, srtCli } from './launch.mjs';
import { configDir, isMac, run, tilde, tokenStore } from './platform.mjs';
import { addRoot, configFile, findRepositories, readConfig, recordedRepositories, refreshRepositories, removeRoot } from './repos.mjs';
import { EDITOR_NAMES, allSettingsFiles, findClaude, installedEditors, setWrapper, wrapperIn } from './editors.mjs';

const ownCommand = path.join(installDir, 'bin/claude-sandbox');
const settingsFile = process.env.CLAUDE_SANDBOX_SETTINGS || path.join(configDir, 'srt-settings.json');
const defaultSettings = path.join(installDir, 'settings/srt-settings.json');
// What `claude setup-token` prints starts with this.
const TOKEN_PREFIX = 'sk-ant-oat';
const bold = (text) => (process.stderr.isTTY ? `\x1b[1m${text}\x1b[0m` : text);
const say = (text = '') => process.stderr.write(`${text}\n`);

class Stop extends Error {}
const stop = (message) => {
    throw new Stop(message);
};

const USAGE = `Usage: claude-sandbox <command> [args...]   Run a command in the sandbox, like the extension's Claude
       claude-sandbox setup                    Set everything up, step by step (safe to run again)
       claude-sandbox doctor                   Check that everything is in place
       claude-sandbox login | logout           Create or remove the token of Claude in the sandbox
       claude-sandbox repos [add|remove <folder> | refresh]
                                               Folders with git worktrees whose repository is elsewhere`;

async function ask(question) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    try {
        return (await rl.question(question)).trim();
    } finally {
        rl.close();
    }
}
const confirm = async (question) => /^(y|yes|)$/i.test(await ask(`${question} [Y/n] `));

/** Read a line without showing it, for the token. */
function askHidden(question) {
    process.stderr.write(question);
    return new Promise((resolve) => {
        let input = '';
        process.stdin.setRawMode(true);
        process.stdin.resume();
        const onData = (chunk) => {
            for (const char of chunk.toString('utf8')) {
                if (char === '\r' || char === '\n') {
                    process.stdin.setRawMode(false);
                    process.stdin.pause();
                    process.stdin.off('data', onData);
                    process.stderr.write('\n');
                    return resolve(input);
                }
                if (char === '\u0003') process.exit(130);
                input = char === '\u007f' ? input.slice(0, -1) : input + char;
            }
        };
        process.stdin.on('data', onData);
    });
}

/** Whether Claude answers with exactly a random word: directly with a token, or in the sandbox. Returns the error if not. */
function askClaude(claude, { token } = {}) {
    const nonce = `pong-${Math.random().toString(36).slice(2, 10)}`;
    const args = ['-p', `Reply with exactly: ${nonce}`];
    const result = token
        ? runInEmptyFolder(claude, args, { CLAUDE_CODE_OAUTH_TOKEN: token })
        : runInEmptyFolder(ownCommand, [claude, ...args]);
    const answer = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
    // The whole answer, not a part of it: an error message could contain any word.
    return answer.split('\n')[0].trim() === nonce ? undefined : answer.split('\n')[0] || 'no answer';
}

async function login() {
    if (!process.stdin.isTTY) stop('login asks you to paste a token, so it needs a terminal.');
    const claude = findClaude() ?? stop("Claude Code isn't installed: install it, or its extension in your editor, first.");
    say(`
Claude in the sandbox can't read where your usual login is kept, so it gets its own token: ${bold('claude setup-token')}
opens your browser, you approve, and it prints a token that lasts a year and can only be used to talk to Claude.
claude-sandbox keeps it in ${tokenStore.name} and hands it to Claude when it starts.
`);
    if (run(claude, ['setup-token'], { stdio: 'inherit' }).status !== 0) say('claude setup-token stopped. If it printed a token anyway, you can still paste it.');
    let token = (await askHidden('\nPaste the token it printed (it starts with ${TOKEN_PREFIX}, and won\'t show): ')).replace(/\s/g, '');
    // A paste can carry more than the token, like a piece of an earlier one before it: keep the last token.
    if (token.indexOf(TOKEN_PREFIX) !== token.lastIndexOf(TOKEN_PREFIX)) {
        token = token.slice(token.lastIndexOf(TOKEN_PREFIX));
        say('The paste had more than one token in it: using the last one.');
    }
    if (!token.startsWith(TOKEN_PREFIX) || !/^[\w-]+$/.test(token)) stop(`That isn't a token from claude setup-token. Run ${bold('claude-sandbox login')} again.`);
    say('Checking the token (one short request)...');
    const refused = askClaude(claude, { token });
    if (refused) stop(`Claude refused the token: ${refused}. Copy only the token, and run ${bold('claude-sandbox login')} again.`);
    tokenStore.write(token);
    if (tokenStore.read() !== token) stop(`Couldn't save the token in ${tokenStore.name}.`);
    say(`Saved the token in ${tokenStore.name}. Checking Claude in the sandbox...`);
    const error = askClaude(claude);
    if (error) stop(`Claude didn't answer in the sandbox: ${error}. Run ${bold('claude-sandbox doctor')} to see why.`);
    say('Claude works in the sandbox.');
}

function logout() {
    say(tokenStore.remove()
        ? `Removed the token from ${tokenStore.name}. Revoke it at https://claude.ai/settings too if you won't use it again.`
        : 'There was no token.');
}

async function setupEditors() {
    const files = allSettingsFiles();
    if (!files.length) say(`! No editor found (${EDITOR_NAMES}): run setup again after installing one.`);
    for (const { name, file } of files) {
        const current = wrapperIn(file);
        if (current === ownCommand) say(`✓ ${name} starts Claude through claude-sandbox.`);
        else if (current && path.basename(current) !== 'claude-sandbox') say(`! ${name} starts Claude through another wrapper: ${current}\n  Replace it in ${file}.`);
        else if (await confirm(current
            ? `${name} starts Claude through claude-sandbox at ${current}. Use this one instead?`
            : `Make ${name} start Claude through claude-sandbox?`)) {
            setWrapper(file, ownCommand);
            say(`✓ ${name} now starts Claude through claude-sandbox (backup next to its settings).`);
        } else say(`  Skipped: ${current ? `${name} keeps ${current}` : `Claude in ${name} runs without the sandbox`}.`);
    }
}

async function setup() {
    if (!process.stdin.isTTY) stop('setup asks questions, so it needs a terminal.');
    say(bold('Setting up claude-sandbox\n'));
    if (!fs.existsSync(settingsFile)) {
        fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
        fs.copyFileSync(defaultSettings, settingsFile);
        say(`✓ Wrote the sandbox settings to ${tilde(settingsFile)}: edit them there, for example to allow more domains.`);
    } else say(`✓ The sandbox settings are in ${tilde(settingsFile)}.`);
    await setupEditors();
    if (!(readConfig().gitRoots ?? []).length) {
        say('\nDo you keep git worktrees whose repository is in another folder, like several checkouts of one repository? Git can\'t reach that');
        say('repository from the sandbox unless you name the folder that holds the worktrees.');
        const folder = await ask('Folder with worktrees (leave empty to skip): ');
        if (folder) addRoot(folder);
    }
    if (tokenStore.read()) say(`✓ There is a token for Claude in ${tokenStore.name}.`);
    else {
        say('\nClaude in the sandbox needs its own token. Creating it now.');
        await login();
    }
    say();
    await doctor();
}

/** Run a command in a throwaway folder, with more in its environment. */
function runInEmptyFolder(command, args, env = {}) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sandbox-check-'));
    try {
        return run(command, args, { cwd, env: { ...process.env, ...env } });
    } finally {
        fs.rmSync(cwd, { recursive: true, force: true });
    }
}

/** Run a command in the sandbox, without a token. Returns whether it worked. */
const inSandbox = (...command) => runInEmptyFolder(ownCommand, command, { CLAUDE_SANDBOX_TOKEN_OPTIONAL: '1' }).status === 0;

async function doctor() {
    let failed = false;
    const check = (ok, label, fix) => {
        say(`${ok ? '✓' : '✗'} ${label}`);
        if (!ok) {
            say(`  → ${fix}`);
            failed = true;
        }
    };
    const [major, minor] = process.versions.node.split('.').map(Number);
    check(major > 22 || (major === 22 && minor >= 12), `Node.js ${process.versions.node}`, 'srt needs Node.js 22.12 or newer.');
    const srtInstalled = fs.existsSync(srtCli);
    check(srtInstalled, 'srt is installed', 'Install claude-sandbox again (see its README).');
    if (srtInstalled) {
        const { SandboxManager } = await import(pathToFileURL(path.join(path.dirname(srtCli), 'index.js')).href);
        const deps = SandboxManager.checkDependencies();
        check(deps.errors.length === 0, 'What srt needs on this system is there', deps.errors.join('; '));
        for (const warning of deps.warnings) say(`  ! ${warning}`);
    }
    check(fs.existsSync(settingsFile), `The sandbox settings are in ${tilde(settingsFile)}`, `Run ${bold('claude-sandbox setup')}.`);
    try {
        const missing = missingDefaults(JSON.parse(fs.readFileSync(defaultSettings, 'utf8')), JSON.parse(fs.readFileSync(settingsFile, 'utf8')));
        if (missing.length) say(`  ! Your settings lack these defaults of this version (fine if you removed them on purpose):\n${missing.map((m) => `      ${m}`).join('\n')}`);
    } catch {
        // No settings yet, or not valid JSON: srt reports that when the sandbox runs.
    }
    const runs = !failed && inSandbox('true');
    check(runs, 'The sandbox runs', `Run ${bold(`CLAUDE_SANDBOX_TOKEN_OPTIONAL=1 ${ownCommand} true`)} to see why.`);
    if (isMac) {
        check(runs && !inSandbox('sh', '-c', 'mkdir s && echo x > s/.git'), 'The sandbox applies its git rules',
            "Don't use claude-sandbox until this is fixed: install claude-sandbox again.");
    }
    check(Boolean(tokenStore.read()), `There is a token for Claude in ${tokenStore.name}`, `Run ${bold('claude-sandbox login')}.`);
    const editorNames = installedEditors().map(({ name }) => name);
    const missing = allSettingsFiles().filter(({ file }) => wrapperIn(file) !== ownCommand).map(({ name }) => name);
    if (!editorNames.length) say(`! No editor found (${EDITOR_NAMES}).`);
    else check(missing.length === 0, `Every editor profile starts Claude through claude-sandbox (${editorNames.join(', ')})`,
        `Not in: ${missing.join('; ')}. Claude runs there without it, or through another copy. Run ${bold('claude-sandbox setup')}.`);
    say(`  Repositories of worktrees elsewhere that Claude can use: ${recordedRepositories().length} (see ${bold('claude-sandbox repos')})`);
    const claude = findClaude();
    check(Boolean(claude), 'Claude Code is installed', 'Install Claude Code, or its extension in your editor.');
    if (!failed) {
        const error = askClaude(claude);
        check(!error, `Claude answers in the sandbox${error ? `: ${error}` : ''}`, `If the token expired or was revoked, run ${bold('claude-sandbox login')}.`);
    }
    say(failed ? '' : '\nAll good. New Claude conversations in Visual Studio Code run in the sandbox (reload open windows).');
    if (failed) process.exitCode = 1;
}

function repos(action, folder) {
    if (action === 'add' || action === 'remove') {
        if (!folder) stop(`Usage: claude-sandbox repos ${action} <folder>`);
        (action === 'add' ? addRoot : removeRoot)(folder);
    } else if (action === 'refresh') refreshRepositories();
    else if (action) stop('Usage: claude-sandbox repos [add|remove <folder> | refresh]');
    const config = readConfig();
    if (!(config.gitRoots ?? []).length) return say('No folders yet. Add one with: claude-sandbox repos add <folder>');
    say(`Folders (in ${tilde(configFile)}):`);
    for (const root of config.gitRoots) say(`  ${root}`);
    const recorded = recordedRepositories(config);
    const counts = findRepositories(config);
    say(recorded.length ? '\nRepositories Claude can read and write, except their config, hooks and info:' : '\nNo repositories recorded.');
    for (const repo of recorded) say(`  ${tilde(repo)}  (${counts.get(repo) ?? 0} worktree${counts.get(repo) === 1 ? '' : 's'})`);
    const unrecorded = [...counts.keys()].filter((repo) => !recorded.includes(repo));
    if (unrecorded.length) say(`\nFound but not recorded yet (run ${bold('claude-sandbox repos refresh')}): ${unrecorded.map(tilde).join(', ')}`);
}

async function runInSandbox(command) {
    if (!fs.existsSync(srtCli)) stop(`srt isn't installed next to claude-sandbox in ${installDir}. Install claude-sandbox again.`);
    if (!fs.existsSync(settingsFile)) stop(`There are no sandbox settings at ${settingsFile}. In a terminal, run: ${ownCommand} setup`);
    const token = tokenStore.read();
    // The checks of doctor and tests/probe.sh need no token.
    if (!token && !process.env.CLAUDE_SANDBOX_TOKEN_OPTIONAL) stop(`Claude in the sandbox has no token yet. In a terminal, run: ${ownCommand} login`);
    await launch(command, { settingsFile, token });
}

const commands = { setup, doctor, login, logout, repos: () => repos(process.argv[3], process.argv[4]) };
const [first, ...rest] = process.argv.slice(2);
try {
    if (!first || first === '--help' || first === '-h') say(USAGE);
    else if (commands[first]) await commands[first]();
    else await runInSandbox([first, ...rest]);
} catch (error) {
    if (!(error instanceof Stop)) throw error;
    say(`claude-sandbox: ${error.message}`);
    process.exitCode = 1;
}
