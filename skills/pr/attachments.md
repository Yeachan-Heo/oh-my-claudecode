# Evidence attachments on a pull request

Load this file when a PR needs screenshots or logs as evidence. The upload is done by `scripts/pr-evidence-upload.mjs`.

**Status: experimental.** The upload flow has not been run against live GitHub. Its request headers, its policy shape and the asset URL form are unverified. Run the probe on a live PR first, and do not report an uploaded URL as working until an upload has succeeded end to end.

## Rules

- Evidence files stay in an untracked directory of the project or in the OMC state directory. The script refuses any other location, a file under a dot directory of the project unless it lies in the OMC state directory (the default one is `<project>/.omc`), and a symlink whose target leaves those places. Never commit screenshots, logs with secrets, cookies or tokens.
- Attach files through the GitHub web upload only. Do not use GitHub Releases or any external file host.
- The upload needs a logged-in github.com browser session. A token from `gh` is not enough: GitHub's attachment endpoints accept the web session cookie.
- Text files (`.txt`, `.log`, `.md`, `.json`) are masked for secrets before they leave the machine.
- Images cannot be scanned. Open each image with the Read tool first, check it, then pass `--reviewed`. Without it the script refuses.
- When the web session is missing, keep the local evidence paths in the PR body, name the blocker there and in the report, and stop. Do not work around it.

## Switches and inputs

- `OMC_PR_EVIDENCE_UPLOAD=1` turns the upload on. Without it the script prints a message and exits 2.
- `OMC_GH_WEB_COOKIE_FILE` names a file holding one line of the session cookies (`name=value; name=value`). A copied `Cookie:` header line, with its name, is accepted too. The file must be readable and writable by its owner only (mode 0600). A broader mode exits 4.

## Commands

The scripts are in the installed plugin, so run them by `${CLAUDE_PLUGIN_ROOT}` and keep the working directory at the project, where the evidence files are.

Check the page and the upload policy first. The probe prints field names only and uploads nothing; it also needs the switch:

```
OMC_PR_EVIDENCE_UPLOAD=1 OMC_GH_WEB_COOKIE_FILE=<cookie file> node "${CLAUDE_PLUGIN_ROOT}/scripts/pr-evidence-probe.mjs" <pr-url>
```

Upload:

```
OMC_PR_EVIDENCE_UPLOAD=1 OMC_GH_WEB_COOKIE_FILE=<cookie file> node "${CLAUDE_PLUGIN_ROOT}/scripts/pr-evidence-upload.mjs" <pr-url> <file>... [--reviewed]
```

Stdout has one line per uploaded file: the attachment URL `https://github.com/user-attachments/assets/<uuid>`, the file name, the size in bytes and the content type, separated by tabs. Put the URL in the PR body as a Markdown image (for an image) or a link (for a log).

## Exit codes

- 0: all files uploaded.
- 1: a failure. Usage, network, an unexpected answer, no web session (the PR page shows no login or redirects to sign-in), or a file outside the project and the OMC state directory (also a symlink that leaves them, or a file under a dot directory of the project). Nothing was sent.
- 2: `OMC_PR_EVIDENCE_UPLOAD` is not set to 1 (both the upload and the probe).
- 3: an image was passed without `--reviewed`. Nothing was sent.
- 4: the cookie file is readable by others. Nothing was sent.

Cookies, CSRF tokens and form fields are never printed. When a command fails, report the exit code and the one-line reason, not the output of a request.
