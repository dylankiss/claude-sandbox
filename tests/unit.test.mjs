// The parts without a sandbox: node --test tests/

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { addedFolders, maskToken, missingDefaults, routeSandboxExec, sandboxEnv } from '../src/launch.mjs';
import { holdsHome } from '../src/platform.mjs';
import { findGitFiles, recordedRepositories, repositoryOf } from '../src/repos.mjs';
import { KEY, blankComments, claudeFolder, editors, objectStart, setWrapper, settingsFiles, wrapperIn } from '../src/editors.mjs';

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sandbox-test-'));

test('sandboxEnv drops what looks like a secret, and keeps what Claude Code needs', () => {
    const env = sandboxEnv({
        PATH: '/bin', HOME: '/h', SSH_AUTH_SOCK: '/s', XAUTHORITY: '/x',
        GITHUB_TOKEN: 'x', GH_TOKEN: 'x', NPM_TOKEN: 'x', AWS_SECRET_ACCESS_KEY: 'x', AWS_SESSION_TOKEN: 'x',
        OPENAI_API_KEY: 'x', ANTHROPIC_API_KEY: 'x', DB_PASSWORD: 'x', GOOGLE_APPLICATION_CREDENTIALS: 'x',
        CLAUDE_CODE_SSE_PORT: '1', CLAUDE_CODE_SESSION_ACCESS_TOKEN: 'x', MY_KEPT_TOKEN: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'x',
        STRIPE_KEY: 'x', GITLAB_PAT: 'x', GITHUBTOKEN: 'x', NPM_AUTH: 'x', SENTRY_DSN: 'x', DB_PASSWD: 'x', KEYBOARD: 'x', MONKEY: 'x',
    }, ['MY_KEPT_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']);
    assert.deepEqual(Object.keys(env).sort(), [
        'CLAUDE_CODE_SESSION_ACCESS_TOKEN', 'CLAUDE_CODE_SSE_PORT', 'HOME', 'KEYBOARD', 'MONKEY', 'MY_KEPT_TOKEN', 'PATH', 'XAUTHORITY',
    ]);
});

test('holdsHome is true for the home folder and the folders above it', () => {
    for (const folder of ['/', '/home', '/home/abcd']) assert.equal(holdsHome(folder, '/home/abcd'), true, folder);
    for (const folder of ['/home/abcd/code', '/home/abcde', '/opt', '/home/abcd-x']) assert.equal(holdsHome(folder, '/home/abcd'), false, folder);
});

test('addedFolders reads both forms of --add-dir, and skips relative and missing folders', () => {
    const dir = fs.realpathSync(tempDir());
    const a = path.join(dir, 'a'), b = path.join(dir, 'b');
    fs.mkdirSync(a); fs.mkdirSync(b);
    assert.deepEqual(addedFolders(['claude', '--add-dir', a, `--add-dir=${b}`, '--add-dir', 'rel', '--add-dir', path.join(dir, 'gone'), '-p']), [a, b]);
    fs.rmSync(dir, { recursive: true });
});

test('missingDefaults lists the default entries that the settings lack', () => {
    const defaults = { network: { allowedDomains: ['a.com', 'b.com'] }, filesystem: { denyRead: ['~'], allowWrite: ['.'] } };
    const settings = { network: { allowedDomains: ['a.com', 'c.com'] }, filesystem: { denyRead: ['~'] } };
    assert.deepEqual(missingDefaults(defaults, settings), ['network.allowedDomains: b.com', 'filesystem.allowWrite: .']);
});

test('maskToken hands the token to Anthropic only, and decrypts only that traffic', () => {
    const settings = maskToken({ network: { allowedDomains: ['api.anthropic.com', 'github.com'] }, credentials: { envVars: [{ name: 'X', mode: 'deny' }] } });
    assert.deepEqual(settings.network.tlsTerminate, { excludeDomains: ['github.com'] });
    assert.deepEqual(settings.credentials.envVars, [
        { name: 'X', mode: 'deny' },
        { name: 'CLAUDE_CODE_OAUTH_TOKEN', mode: 'mask', injectHosts: ['api.anthropic.com'] },
    ]);
    const own = maskToken({ network: { tlsTerminate: { maxTunnels: 9 } } });
    assert.deepEqual(own.network.tlsTerminate, { maxTunnels: 9 });
});

test('routeSandboxExec puts sandbox-exec-plus in place of sandbox-exec, and refuses sandbox-exec started another way', () => {
    assert.match(routeSandboxExec("/usr/bin/sandbox-exec -p '(version 1)' bash", [{ shell: true }]), /^\/bin\/bash \S+sandbox-exec-plus -p /);
    assert.equal(routeSandboxExec('bash -c true', [{ shell: true }]), undefined);
    assert.equal(routeSandboxExec('/usr/bin/sandbox-exec', [['-p', '(version 1)', 'bash'], {}]), undefined);
    assert.equal(routeSandboxExec('log', [['stream'], {}]), 'log');
});

test('blankComments keeps strings and places, and a commented-out wrapper is not set', () => {
    const text = '{\n  // "a": "x",\n  "b": "// not a comment" /* c */\n}';
    assert.equal(blankComments(text).length, text.length);
    assert.equal(blankComments(text), '{\n              \n  "b": "// not a comment"        \n}');
    const dir = tempDir();
    const file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, `{\n    // "${KEY}": "/old",\n    "a": 1\n}\n`);
    assert.equal(wrapperIn(file), undefined);
    setWrapper(file, '/new');
    assert.equal(wrapperIn(file), '/new');
    assert.match(fs.readFileSync(file, 'utf8'), /\/\/ "claudeCode\.claudeProcessWrapper": "\/old"/);
});

test('objectStart skips comments', () => {
    assert.equal(objectStart('// a { brace\n/* { */ {"a": 1}'), 21);
    assert.equal(objectStart('"no object"'), -1);
});

test('setWrapper adds the setting first, keeps the rest and a backup, and replaces it later', () => {
    const dir = tempDir();
    const file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, '// mine\n{\n    "editor.tabSize": 4, // comment\n}\n');
    setWrapper(file, '/opt/claude "sandbox"');
    assert.equal(wrapperIn(file), '/opt/claude "sandbox"');
    assert.match(fs.readFileSync(file, 'utf8'), /^\/\/ mine\n\{\n {4}"claudeCode\.claudeProcessWrapper": .*,\n {4}"editor\.tabSize": 4, \/\/ comment\n\}\n$/);
    assert.ok(fs.existsSync(`${file}.claude-sandbox.bak`));
    setWrapper(file, '/new/claude-sandbox');
    assert.equal(wrapperIn(file), '/new/claude-sandbox');
    assert.equal(fs.readFileSync(file, 'utf8').match(/claudeProcessWrapper/g).length, 1);
    const empty = path.join(dir, 'new/settings.json');
    setWrapper(empty, '/w');
    assert.deepEqual(JSON.parse(fs.readFileSync(empty, 'utf8')), { [KEY]: '/w' });
});

test('editors are where each system keeps them', () => {
    const find = (list, name) => list.find((e) => e.name === name);
    const mac = editors({ homeDir: '/Users/a', mac: true });
    assert.equal(find(mac, 'VSCodium').userDir, '/Users/a/Library/Application Support/VSCodium/User');
    assert.equal(find(mac, 'VSCodium').extensionsDir, '/Users/a/.vscode-oss/extensions');
    const linux = editors({ homeDir: '/home/a', mac: false });
    assert.equal(find(linux, 'Visual Studio Code').userDir, '/home/a/.config/Code/User');
    assert.equal(find(editors({ homeDir: '/home/a', mac: false, configHome: '/cfg' }), 'Cursor').userDir, '/cfg/Cursor/User');
});

test('settingsFiles lists the profiles with settings of their own', () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, 'globalStorage'));
    fs.writeFileSync(path.join(dir, 'globalStorage/storage.json'), JSON.stringify({
        userDataProfiles: [{ name: 'Agents', location: 'builtin/agents', useDefaultFlags: { settings: true } }, { name: 'Odoo', location: '-7c4' }],
    }));
    assert.deepEqual(settingsFiles({ name: 'VSCodium', userDir: dir }).map(({ name, file }) => [name, path.relative(dir, file)]), [
        ['VSCodium', 'settings.json'], ['VSCodium, profile "Odoo"', 'profiles/-7c4/settings.json'],
    ]);
});

test('claudeFolder is the extension of a Claude binary, or its own folder', () => {
    assert.equal(claudeFolder('/h/.vscode-oss/extensions/anthropic.claude-code-2.1.357-linux-x64/resources/native-binary/claude'),
        '/h/.vscode-oss/extensions/anthropic.claude-code-2.1.357-linux-x64');
    assert.equal(claudeFolder('/opt/bin/claude'), '/opt/bin');
});

test('findGitFiles and repositoryOf find the repository of worktrees, wherever it is', () => {
    const dir = tempDir();
    const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    git('init', '-q', '--bare', 'source/odoo.git');
    git('-C', 'source/odoo.git', '-c', 'user.name=t', '-c', 'user.email=t@t', 'worktree', 'add', '-q', '--orphan', '../../mv/20.0/odoo');
    git('init', '-q', 'mv/20.0/upgrade');
    const gitFiles = findGitFiles(path.join(dir, 'mv'));
    assert.deepEqual(gitFiles, [path.join(dir, 'mv/20.0/odoo/.git')]);
    assert.equal(repositoryOf(gitFiles[0]), fs.realpathSync(path.join(dir, 'source/odoo.git')));
});

test('repositoryOf and recordedRepositories refuse what a session could have redirected', () => {
    const dir = fs.realpathSync(tempDir());
    const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    git('init', '-q', '--bare', 'source/odoo.git');
    git('-C', 'source/odoo.git', '-c', 'user.name=t', '-c', 'user.email=t@t', 'worktree', 'add', '-q', '--orphan', '../../mv/odoo');
    const repo = path.join(dir, 'source/odoo.git');
    const worktreeDir = path.join(repo, 'worktrees/odoo');
    // The worktree's folder in the repository, replaced by a link to the home folder, or to a folder that isn't a repository.
    fs.renameSync(worktreeDir, `${worktreeDir}.moved`);
    fs.symlinkSync(os.homedir(), worktreeDir);
    assert.equal(repositoryOf(path.join(dir, 'mv/odoo/.git')), undefined);
    fs.rmSync(worktreeDir);
    fs.mkdirSync(worktreeDir);
    fs.writeFileSync(path.join(worktreeDir, 'commondir'), path.join(dir, 'mv'));
    assert.equal(repositoryOf(path.join(dir, 'mv/odoo/.git')), undefined);
    // A recorded repository replaced by a link.
    assert.deepEqual(recordedRepositories({ repositories: [repo] }), [repo]);
    fs.renameSync(repo, `${repo}.moved`);
    fs.symlinkSync(`${repo}.moved`, repo);
    assert.deepEqual(recordedRepositories({ repositories: [repo, os.homedir(), '/'] }), []);
    fs.rmSync(dir, { recursive: true });
});
