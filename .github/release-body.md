# oh-my-claudecode v5.30.1: refresh the plugin build with the current source

## Release Notes

Claude Code plugin and marketplace installs now contain the build of the current source. The committed `dist/` and `bridge/` files were still the v5.24.0 build; plugin installs now ship the build of the v5.30.0 source tree.

npm users already had this build: the release workflow has built the npm package from source since #5843.

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.30.1
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.30.0...v5.30.1
