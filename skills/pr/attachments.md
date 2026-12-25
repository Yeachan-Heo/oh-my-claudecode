# Evidence attachments on a pull request

Load this file when a PR needs screenshots or logs as evidence. The upload is done by `scripts/pr-evidence-upload.mjs`.

**Status: experimental.** The upload flow has not been run against live GitHub. Its request headers, its policy shape and the asset URL form are unverified. Run the probe on a live PR first, and do not report an uploaded URL as working until an upload has succeeded end to end.

## Rules

- Evidence files stay in an untracked directory of the project or in the OMC state directory. The script refuses any other location, a file under a dot directory of the project unless it lies in the OMC state directory (the default one is `<project>/.omc`), and a symlink whose target leaves those places. A link must keep the extension of its name. The OMC state directory must not hold the project or the home directory. Never commit screenshots, logs with secrets, cookies or tokens.
- Attach files through the GitHub web upload only. Do not use GitHub Releases or any external file host.
- The upload needs a logged-in github.com browser session. A token from `gh` is not enough: GitHub's attachment endpoints accept the web session cookie.
- Text files (`.txt`, `.log`, `.md`, `.json`) are masked for secrets before they leave the machine. The text is read as UTF-8, or as UTF-16 with a byte order mark. Text with NUL bytes and no byte order mark, text with NUL characters after decoding (UTF-32 with a byte order mark is one), or text that is not valid UTF-8, is refused, so nothing unmasked leaves the machine. A UTF-16 file with ASCII appended to it is refused when that ASCII holds a secret the mask recognizes; other appended ASCII is not recovered, so keep a log in one encoding. A file larger than 25 MiB is refused. A file name with control characters is refused.
- An off-record session (`omc: off-record`) sends nothing: the upload and the probe exit 1 before the first request. Keep the local paths in the PR body and name that as the blocker.
- Images cannot be scanned. Open each image with the Read tool first, check it, then pass `--reviewed`. Without it the script refuses. The content must start with the signature of its extension (PNG, JPEG, GIF or WEBP).
- When the web session is missing, keep the local evidence paths in the PR body, name the blocker there and in the report, and stop. Do not work around it.

## Switches and inputs

- `OMC_PR_EVIDENCE_UPLOAD=1` turns the upload on. Without it the script prints a message and exits 2.
- `OMC_GH_WEB_COOKIE_FILE` names a file holding one line of the session cookies (`name=value; name=value`). A copied `Cookie:` header line, with its name, is accepted too. The file must be readable and writable by its owner only (mode 0600). A broader mode exits 4. On Windows the script does not check the permissions of this file, so keep it where only your account can read it.

## Commands

The scripts are in the installed plugin, so run them by `${CLAUDE_PLUGIN_ROOT}` and keep the working directory at the project, where the evidence files are.

Check the page and the upload policy first. The probe prints field names and the host of the upload URL, never values, and uploads nothing; it also needs the switch:

```
OMC_PR_EVIDENCE_UPLOAD=1 OMC_GH_WEB_COOKIE_FILE=<cookie file> node "${CLAUDE_PLUGIN_ROOT}/scripts/pr-evidence-probe.mjs" <pr-url>
```

Upload:

```
OMC_PR_EVIDENCE_UPLOAD=1 OMC_GH_WEB_COOKIE_FILE=<cookie file> node "${CLAUDE_PLUGIN_ROOT}/scripts/pr-evidence-upload.mjs" <pr-url> <file>... [--reviewed]
```

Stdout has one line per uploaded file: the attachment URL (`https://github.com/user-attachments/assets/<uuid>` for an image, `https://github.com/user-attachments/files/<number>/<name>` for a text file), the file name, the size in bytes and the content type, separated by tabs. Put the URL in the PR body as a Markdown image (for an image) or a link (for a log).

## Exit codes

- 0: all files uploaded.
- 1: a failure. Usage, network, an unexpected answer, no web session (the PR page shows no login, redirects to sign-in, or answers 404), a file outside the project and the OMC state directory (also a symlink that leaves them, or a file under a dot directory of the project), an off-record session, or a file the script refuses to upload (see Rules). The checks run before any byte is sent. A failure after a file was sent is described below.
- 2: `OMC_PR_EVIDENCE_UPLOAD` is not set to 1 (both the upload and the probe).
- 3: an image was passed without `--reviewed`. Nothing was sent.
- 4: the cookie file is readable by others. Nothing was sent.

## After a failure

The files are sent one at a time, and each one's line is written to stdout when it is done. After exit code 1, the files with a line on stdout are uploaded: do not send them again. The file that failed may already have reached the storage without an asset URL, so repeat the command with the files after the last printed line, starting with the failed one. Do not repeat the whole list. The exception is the URL-form failure below.

If stderr says `the asset finish gave no user-attachments URL`, the finish request succeeded and GitHub answered with an address of another form, which is not verified. Do not repeat the command: the failed file and the files after it are not sent again, because each repeat stores another asset with the same unusable answer. Keep the local paths in the PR body, name the blocker and the href shape from the stderr line (origin and path, without the query) in the report, and stop.

Cookies, CSRF tokens and form fields are never printed. When a command fails, report the exit code and the one-line reason, not the output of a request.
