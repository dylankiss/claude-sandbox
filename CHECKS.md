# Checks

What has been verified, and what is still open. `npm test` and `npm run probe` cover what can be automated; the rest
needs a real session in an editor.

## Open

### Not verified yet

- [ ] **Multi-root workspaces**: the other folders, which the extension passes with `--add-dir`, are opened in the
      sandbox. Tried with `--add-dir` from the command line, not yet in a window with several folders.
- [ ] **Claude in Chrome**: the extension starts its helper from `/` when no folder is open, so it now starts in an
      empty folder. Not tried with Chrome.
- [ ] **Editors other than VS Code** (VSCodium, Cursor, Windsurf, Insiders): only their paths are tested.
- [ ] **Linux with a desktop**: the token in the keyring (`secret-tool`), masking it, an editor, and Claude itself.

### Not supported

- Windows: srt's Windows sandbox works differently, and claude-sandbox doesn't handle it.
- API keys: the token comes from `claude setup-token`, which needs a Claude subscription.
- Editors installed as Flatpak: their own sandbox can't start srt. Snap installs of VS Code use the usual folders.
- A profile or editor added after `setup` runs Claude unsandboxed until `setup` runs again; `doctor` names it.
- Fetching and pushing from the sandbox: the SSH agent and git's credentials stay hidden, on purpose.

### Accepted

- **Secrets in the environment** are recognized by their name only (`TOKEN`, `SECRET`, `PASSWORD`, `API_KEY`, ...).
  A secret under another name, like a password inside `DATABASE_URL`, still passes into the sandbox. The README lists
  the names.

## Verified

### The sandbox

- Paths: `.` follows the folder the wrapper starts in, `~` expands, `allowRead` on `.` overrides `denyRead` on `~`,
  and `denyWrite` inside an `allowWrite` folder holds.
- The temporary folders are allowed by their real path, which the launcher adds: on macOS `/tmp` and `$TMPDIR` are
  links into `/private`, which srt doesn't follow.
- Nothing secret is in `~/.claude`, which the sandbox can read (no credentials file on macOS; the login is in the
  Keychain).
- Secrets in the environment (like `GITHUB_TOKEN`) are dropped, except `CLAUDE_CODE_*` and `keepEnv` in `config.json`.

### Claude Code

- **Login**: Claude can't read the Keychain from the sandbox (`denyRead ~` hides it), and opening it would expose other
  secrets. Claude gets its own token from `claude setup-token` in `CLAUDE_CODE_OAUTH_TOKEN`, which it uses without
  trying the Keychain. `login` keeps the last token of a paste, and checks it with Claude before saving it.
- **Claude Code's own sandbox** can't start inside this one (Seatbelt doesn't nest) and failed the first Bash command:
  the wrapper turns it off with `--settings`. The extension passes no `--settings` of its own (extension 2.1.353).
- **The token stays out of the sandbox**: srt masks `CLAUDE_CODE_OAUTH_TOKEN` (`credentials.envVars`, `mode: "mask"`)
  and puts the real one back on requests to `api.anthropic.com`, which only it decrypts. Probed: the sandbox's
  environment holds a stand-in, no process shows the real one, and Claude answers and runs tools that reach other hosts.
- **Auto-update** is off in the sandbox (`DISABLE_AUTOUPDATER`): the editor brings its own Claude.
- **`~/.claude.json`** is saved in place; a temporary file next to it in `~` would be refused, and no errors showed up
  in Claude's debug output. If Claude ever forgets its settings between sessions, look here first.
- **Fail closed**: a commented-out wrapper setting doesn't count as set; sandbox-exec started any other way than srt's
  shell command stops the launch; a token in the editor's environment never passes; a settings file named by
  `CLAUDE_SANDBOX_SETTINGS` is out of reach like the default one. Unit tests and probes cover each.
- **Session settings** in `~/.local/state/claude-sandbox/` that no session used for a week are removed.
- **The workspace never holds the home folder**: a window on `/`, `/Users` or `~` starts in an empty folder. Probed
  from `/` and `~`.
- **Refusals**: domains show as `403` in Claude's output, paths in the macOS system log (README). A `blocked` command
  wasn't worth it: the log is noisy, and srt only logs refused domains in its debug output.
- **Hooks, tools in the home folder, MCP servers, WebFetch**: they run in the sandbox, so they need `allowRead` and
  `allowedDomains` entries. Documented in the README under Common additions.
- **Updates**: `doctor` lists the defaults of the installed version that the user's settings lack.

### Editors

- Each profile has its own user settings, and the extension only reads the wrapper from there: a profile without it ran
  Claude unsandboxed (found with a second profile). `setup` sets it in every profile of every installed editor (VS
  Code, Insiders, VSCodium, Cursor, Windsurf), and `doctor` names the ones missing it.
- The extension starts the wrapper in the window's folder, for every conversation.
- Diffs, the selection, @-mentions and opening files work.
- The sandbox reads the Claude binary of whichever editor starts it. The extension is on Open VSX, for VSCodium.

### Git

- Commits, tags, branches and stashes work. Signing is turned off in the sandbox (`~/.gnupg` is hidden), and so is
  `core.fsmonitor`, through `GIT_CONFIG_*`: your own commits stay signed.
- `git init`, `git clone`, `git config` and hooks are refused.
- On macOS, `lib/sandbox-exec-plus` refuses new, renamed and removed `.git`, changes to `.git` files and links, and
  `commondir`, `gitdir` and `config.worktree`. Its rules name single operations: srt allows `file-write-create` and
  `file-write-unlink` in the workspace, and a rule for a single operation beats one for `file-write*`, whatever the
  order. `doctor` checks that the rules apply.
- Worktrees whose repository is elsewhere: `claude-sandbox repos add <folder>` records their repositories, outside
  the sandbox; a session opens only recorded ones that still resolve to themselves. Probed: refs and the index can be
  written; config, hooks, info and the worktree links are refused.

### Linux

- Ubuntu 26.04 (arm64, OrbStack), Node 22.22, bubblewrap 0.11: install, unit tests and probes pass, apart from the
  extra git rules, which are macOS only. srt runs its seccomp helper inside the sandbox, so the launcher allows reading
  it. The denied home folder is an empty folder in memory there: writes to it succeed but never reach the disk.
