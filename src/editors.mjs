// The editors the Claude Code extension runs in, and their user settings: one file per profile with settings of its
// own. The extension only reads its process wrapper from there, so every profile of every editor needs it.

import fs from 'node:fs';
import path from 'node:path';

import { home, isMac, run } from './platform.mjs';

export const KEY = 'claudeCode.claudeProcessWrapper';

// Their folder of user data (in `~/Library/Application Support` or `~/.config`), and of extensions (in the home folder).
const EDITORS = [
    { name: 'Visual Studio Code', data: 'Code', extensions: '.vscode/extensions' },
    { name: 'Visual Studio Code Insiders', data: 'Code - Insiders', extensions: '.vscode-insiders/extensions' },
    { name: 'VSCodium', data: 'VSCodium', extensions: '.vscode-oss/extensions' },
    { name: 'Cursor', data: 'Cursor', extensions: '.cursor/extensions' },
    { name: 'Windsurf', data: 'Windsurf', extensions: '.windsurf/extensions' },
];

export const EDITOR_NAMES = EDITORS.map(({ name }) => name).join(', ');

/** The editors, with their folders on this system. */
export function editors({ homeDir = home, mac = isMac, configHome = process.env.XDG_CONFIG_HOME } = {}) {
    const dataRoot = mac ? path.join(homeDir, 'Library/Application Support') : configHome || path.join(homeDir, '.config');
    return EDITORS.map((e) => ({ name: e.name, userDir: path.join(dataRoot, e.data, 'User'), extensionsDir: path.join(homeDir, e.extensions) }));
}

/** The editors that are installed, judging by their folder of user data. */
export const installedEditors = (options) => editors(options).filter((e) => fs.existsSync(e.userDir));

/** An editor's settings files, as `{ name, file }`: the default profile's, then those of profiles with their own. */
export function settingsFiles(editor) {
    const label = (profile) => (profile === 'Default' ? editor.name : `${editor.name}, profile "${profile}"`);
    const files = [{ name: label('Default'), file: path.join(editor.userDir, 'settings.json') }];
    let storage;
    try {
        storage = JSON.parse(fs.readFileSync(path.join(editor.userDir, 'globalStorage/storage.json'), 'utf8'));
    } catch {
        return files;
    }
    for (const profile of storage.userDataProfiles ?? []) {
        if (profile.useDefaultFlags?.settings) continue;
        files.push({ name: label(profile.name ?? profile.location), file: path.join(editor.userDir, 'profiles', profile.location, 'settings.json') });
    }
    return files;
}

/** The settings files of every installed editor. */
export const allSettingsFiles = (options) => installedEditors(options).flatMap(settingsFiles);

/** Claude Code to create the token with: the one on the PATH, or the newest one of an editor's extension. */
export function findClaude() {
    const onPath = run('sh', ['-c', 'command -v claude']);
    if (onPath.status === 0) return onPath.stdout.trim();
    const binaries = editors().flatMap(({ extensionsDir }) => {
        try {
            return fs.readdirSync(extensionsDir)
                .filter((d) => d.startsWith('anthropic.claude-code-'))
                .map((d) => path.join(extensionsDir, d, 'resources/native-binary/claude'));
        } catch {
            return [];
        }
    });
    return binaries.filter((b) => fs.existsSync(b)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
}

/** The folder the sandbox needs to read to run a Claude binary: its extension's, or else its own. */
export function claudeFolder(binary) {
    let real = binary;
    try {
        real = fs.realpathSync(binary);
    } catch {}
    return /^(.*[/\\]anthropic\.claude-code-[^/\\]+)[/\\]/.exec(real)?.[1] ?? path.dirname(real);
}

const WRAPPER = new RegExp(`("${KEY.replaceAll('.', '\\.')}"\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*")`);

/** The text with its comments blanked out, so that what's left keeps its place: a commented-out setting isn't set. */
export function blankComments(text) {
    let out = '';
    for (let i = 0; i < text.length; ) {
        if (text[i] === '"') {
            let j = i + 1;
            while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
            out += text.slice(i, j + 1);
            i = j + 1;
        } else if (text.startsWith('//', i) || text.startsWith('/*', i)) {
            const line = text.startsWith('//', i);
            const end = line ? (text.indexOf('\n', i) === -1 ? text.length : text.indexOf('\n', i)) : (text.indexOf('*/', i + 2) === -1 ? text.length : text.indexOf('*/', i + 2) + 2);
            out += text.slice(i, end).replace(/[^\n]/g, ' ');
            i = end;
        } else out += text[i++];
    }
    return out;
}

/** The wrapper a settings file names, if any. */
export function wrapperIn(file) {
    try {
        const match = WRAPPER.exec(blankComments(fs.readFileSync(file, 'utf8')));
        return match ? JSON.parse(match[2]) : undefined;
    } catch {
        return undefined;
    }
}

/** Where the object of a settings file opens: the first `{` outside comments and strings. */
export function objectStart(text) {
    for (let i = 0; i < text.length; i++) {
        if (text.startsWith('//', i)) i = text.indexOf('\n', i) === -1 ? text.length : text.indexOf('\n', i);
        else if (text.startsWith('/*', i)) i = text.indexOf('*/', i + 2) === -1 ? text.length : text.indexOf('*/', i + 2) + 1;
        else if (text[i] === '{') return i;
        else if (text[i] === '"') return -1;
    }
    return -1;
}

/**
 * Set the wrapper in a settings file, keeping a backup: replace the one it names, or add it as the first setting.
 * Settings files allow comments and a comma after the last setting, so this doesn't need to read the rest.
 */
export function setWrapper(file, wrapper) {
    let text = '';
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch {}
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!text.trim()) {
        fs.writeFileSync(file, `{\n    "${KEY}": ${JSON.stringify(wrapper)}\n}\n`);
        return;
    }
    fs.copyFileSync(file, `${file}.claude-sandbox.bak`);
    const match = WRAPPER.exec(blankComments(text));
    if (match) {
        fs.writeFileSync(file, `${text.slice(0, match.index)}${match[1]}${JSON.stringify(wrapper)}${text.slice(match.index + match[0].length)}`);
        return;
    }
    const start = objectStart(text);
    if (start === -1) throw new Error(`${file} doesn't look like a settings file`);
    fs.writeFileSync(file, `${text.slice(0, start + 1)}\n    "${KEY}": ${JSON.stringify(wrapper)},${text.slice(start + 1)}`);
}
