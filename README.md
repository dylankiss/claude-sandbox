# claude-sandbox

Run every Claude Code session that the extension starts in your editor (Visual Studio Code, Insiders, VSCodium,
Cursor, Windsurf) inside
[sandbox-runtime](https://github.com/anthropics/sandbox-runtime) (`srt`), on macOS or Linux. Claude, its tools, hooks,
MCP servers and everything they start share one sandbox:

- it writes only in the workspace, Claude's own state and the temporary folders;
- it reads nothing else in your home folder, unless your settings allow it;
- it reaches only the domains your settings allow;
- secrets in the environment of Visual Studio Code, like `GITHUB_TOKEN`, don't go in.

Its rules come from one settings file that the sandbox can't read or change. If anything it needs is missing, Claude
doesn't start: it never runs without the sandbox.

## Install

Needs Node.js 22.12 or newer. On Linux, also what srt needs: `bubblewrap`, `socat` and `ripgrep`.

```sh
npm install -g github:<owner>/claude-sandbox#v0.1.0
claude-sandbox setup
```

npm installs claude-sandbox straight from GitHub, with a pinned `srt`; nothing comes from npm's registry but `srt`.
`claude-sandbox setup` walks you through the rest:

1. It writes the sandbox settings to `~/.config/claude-sandbox/srt-settings.json`, if you have none yet.
2. It offers to set `claudeCode.claudeProcessWrapper` in every profile of every editor it finds, since each profile
   has its own user settings. Run it again after installing an editor or creating a profile.
3. It asks for a folder with git worktrees whose repository is elsewhere, if you have one (see Git).
4. It creates Claude's token (see below): your browser opens, you approve, and you paste the token it prints.
5. It checks that everything works, with one short request to Claude from inside the sandbox.

Reload open editor windows afterward. To update, run the `npm install` again with a newer tag, then
`claude-sandbox doctor`. To uninstall, run `npm uninstall -g claude-sandbox` and remove `claudeCode.claudeProcessWrapper`
from your editors' settings.

| Command | What it does |
|---|---|
| `claude-sandbox setup` | Set everything up, step by step. Safe to run again. |
| `claude-sandbox doctor` | Check that everything is in place, and say how to fix what isn't. |
| `claude-sandbox login` / `logout` | Create a new token, or remove it. |
| `claude-sandbox repos [add\|remove <folder>]` | Folders with git worktrees whose repository is elsewhere. |
| `claude-sandbox <command> [args...]` | Run a command in the sandbox, like `claude-sandbox claude` in a terminal. |

## The token

Claude Code keeps your usual login where the sandbox can't read it: in the macOS Keychain or the Linux keyring. Opening
those to the sandbox would let it ask for your other secrets too. So Claude in the sandbox gets its own token, from
`claude setup-token`: it lasts a year and can only be used to talk to Claude. claude-sandbox keeps it in the Keychain,
the keyring (`secret-tool`), or else `~/.config/claude-sandbox/token`.

The sandbox never sees that token either. Claude gets a stand-in, and srt's proxy, outside the sandbox, puts the real
token in its place on requests to `api.anthropic.com` only. To do that, srt decrypts the traffic to Anthropic's API
(`network.tlsTerminate`); traffic to other hosts passes through untouched. Setting `network.tlsTerminate` yourself
replaces that choice.

## Settings

`~/.config/claude-sandbox/srt-settings.json` is srt's settings file: see srt's README for what it takes. Paths
starting with `.` are the workspace. claude-sandbox adds, for each session: the temporary folders, the repositories of
your worktree folders (see Git), and its own files, out of reach.

`~/.config/claude-sandbox/config.json` is claude-sandbox's own:

```json
{
  "gitRoots": ["~/code/worktrees"],
  "keepEnv": ["MY_SERVICE_TOKEN"]
}
```

`keepEnv` lists environment variables to pass into the sandbox even though their name looks like a secret: one that
contains `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD` or `CREDENTIAL`, or has `KEY`, `API_KEY`, `PAT`, `AUTH`, `BEARER`,
`COOKIE` or `DSN` as a word (`STRIPE_KEY`, `NPM_AUTH`, but not `KEYBOARD`). The ones the extension passes Claude Code
(`CLAUDE_CODE_*`, `CLAUDE_AGENT_*`) pass too, except a token: the only token in the sandbox is the masked one. A
secret under another name, like a password inside `DATABASE_URL`, isn't recognized.

After an update, `claude-sandbox doctor` lists the defaults of the new version that your settings lack.

### Common additions

- **Tools in your home folder**: allow reading where they live, for example `~/.local/share/uv`, `~/.cargo/bin`,
  `~/.nvm` or `~/.pyenv`, and the domains they download from: `pypi.org` and `files.pythonhosted.org` for Python,
  `registry.npmjs.org` for Node.js.
- **Hooks in your Claude settings** run in the sandbox too. If one runs a program in your home folder, allow that
  program's own file in `allowRead`, like `~/.config/iterm2/cc-status`, rather than its folder.
- **MCP servers** started by Claude run in the sandbox: their program has to be readable, and the hosts they reach in
  `allowedDomains`. WebFetch reaches only those domains too, so add the sites Claude should read, like `github.com`.
- **Running a server and its database**, like a web app with PostgreSQL. On macOS, `"allowLocalBinding": true` (in
  `network`) lets the server listen on a port and connect to any `localhost` port; to reach only the database, use
  `"allowLocalPorts": [5432]`, or its socket with `"allowUnixSockets": ["/tmp/.s.PGSQL.5432"]`. On Linux, the sandbox
  has a network of its own: a server in it can't be reached from your browser, and the database only through its
  socket, with `"allowAllUnixSockets": true`. Whatever listens on a port you allow runs outside the sandbox.

### Which folder is the workspace

The folder of the editor window. In a window with several folders, the others are opened as well (the extension passes
them with `--add-dir`). A window on a folder that holds your home folder (`/`, `/Users`, `~`) gets an empty folder
instead, since that would open everything the sandbox hides.

### Seeing what was refused

A refused domain shows up as `403` for that host in Claude's output. A refused path shows up as `Operation not
permitted`, and on macOS also in the system log:

```sh
/usr/bin/log show --last 10m --style compact --predicate 'sender == "Sandbox"' | grep -E 'deny\(1\) file-(read|write)' | grep -v /Library/
```

Other apps' sandboxes show up there too: look for the programs Claude ran.

## Git

Claude can use git in its workspace: commit, switch branches, stash. Commits aren't signed, since the sandbox hides
your keys. Fetching and pushing are left to you: the sandbox hides your SSH agent and your credentials, and that's on
purpose.

Git's hooks and config stay out of Claude's reach. On macOS, in the sandbox, also:

- no `.git` is created, renamed or removed, be it a file, a link or a folder: `git init` and `git clone` don't work;
- a `.git` that is a file or a link, like a worktree's, can't be changed;
- the files that link worktrees to their repository (`commondir`, `gitdir`, `config.worktree`) can't be changed.

Run `git init` and `git clone` yourself. `lib/sandbox-exec-plus` adds these rules to the profile srt generates.

### Worktrees whose repository is elsewhere, like a multiverse

A worktree's `.git` file points to its repository, which may be outside the workspace, and so outside the sandbox: git
then fails, even `git status`. Name the folder that holds the worktrees:

```sh
claude-sandbox repos add ~/code/worktrees
```

This looks for worktrees in it, up to three levels down, and records their repositories: Claude can read and write
those, except their `config`, `hooks` and `info`. A new worktree of a recorded repository needs nothing more. For a
worktree of a new repository, run `claude-sandbox repos refresh`; `claude-sandbox repos` lists what is recorded, and
what was found but isn't yet.

## Development

- `npm install`, then `npm test` runs the unit tests.
- To try a change, install a copy: `npm install -g "$(npm pack)"`. `npm link` would point the installed claude-sandbox at
  your clone, which the sandbox then can't change, since it protects its own files.
- `npm run probe` runs commands under the installed claude-sandbox, and checks what's allowed and what's refused.
- Open questions are in [CHECKS.md](CHECKS.md).
- On macOS, `CLAUDE_SANDBOX_PROFILE_DUMP=<file>` writes the whole Seatbelt profile of a session there, for debugging.

### Releasing

- After changing the pinned srt version, run `npm run probe` on macOS. `lib/sandbox-exec-plus` relies on how srt calls
  `sandbox-exec` and on the operations its profile allows; claude-sandbox refuses to run if the call changes, but only
  the probes show that the rules still hold.
- Tag the release (`v0.1.0`), which is what users install.

## License

[MIT](LICENSE)
