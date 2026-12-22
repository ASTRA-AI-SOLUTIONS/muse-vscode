# Muse Chat for VS Code

Use Muse.ai in a VS Code sidebar without an API key. Ask about a selection, review proposed changes in a diff, or run a test and send the result back to Muse.

**[Download the VSIX](https://github.com/ASTRA-AI-SOLUTIONS/muse-vscode/releases/latest/download/muse-chat.vsix)** · [Releases](https://github.com/ASTRA-AI-SOLUTIONS/muse-vscode/releases) · [Report an issue](https://github.com/ASTRA-AI-SOLUTIONS/muse-vscode/issues)

This independent community extension is free to download and use. It requires access to [Muse.ai](https://muse.ai/) and uses your account's web allowance. The extension itself grants no tokens or invitations. Muse controls availability, referral rewards and limits. This project is unaffiliated with Meta or Microsoft.

## Get started

1. Install Google Chrome and desktop VS Code 1.100 or newer. Antigravity IDE also supports the extension.
2. Download `muse-chat.vsix` from the release above. In the Command Palette, choose **Extensions: Install from VSIX…** and select the file.
3. Open **Muse** in the Activity Bar, choose **Sign in / inspect** once and sign in to Muse in the dedicated Chrome window. Wait for the Message field. You can close the window or send from the sidebar to switch to background mode.
4. Start in **Chat**. For **Edit** or **Agent**, open a single trusted local folder. Try this in an empty folder with Node.js installed.

> Create hello.js that prints Hello, run it with Node, and report the output.

Review the diff, approve the command if it looks right, and watch the results in the sidebar. The extension sends prompts, file contents, diagnostics, command output and saved progress to Muse automatically. Common credential patterns in tool results are masked, but this cannot catch every secret. Commands execute with your local permissions. Keep secrets out of the conversation.

## Modes

- **Chat** is the default. Send messages, optionally using **Add selection** to put selected code in the editable draft. No automatic workspace tools run.
- **Edit** adds directory listings, literal searches, text file reading, editor diagnostics, file creation with parent directories, editing, moving and deletion. Use a single trusted local workspace. Inspect proposed file contents in the IDE diff before approving changes.
- **Agent** adds local commands with output capture, so Muse can build, test and iterate. Review the full executable and argument list before choosing **Run once**. Commands run from your project folder with your account permissions, without a sandbox. They can affect other files and access the network. Only run commands and project scripts you trust.

- **Turbo** applies changes including deletions and runs commands without approval. Select it explicitly for trusted projects only. Commands run without a sandbox, can access files outside the workspace and can use the network. Starting a new Turbo task replaces any unfinished task record. Turbo stays selected in the panel until you change modes or reload. After reload, a saved Turbo task resumes as Agent unless you select Turbo again.

Press Enter to submit or Shift+Enter for a new line. In Edit or Agent the extension sends your task with tool instructions. Each step requests a fresh structured reply. Edit and Agent default to Unlimited. Use the budget dropdown for 20, 100, 500 or a custom positive number of steps per run. Each Muse reply counts as a step. Invalid requests never execute. The agent asks for up to two corrections within the step budget. **Decline** stops the task. **Stop** interrupts local waiting or a running command. Use Chrome to cancel any continuing task on Muse.ai. Clear Local Panel only clears the sidebar transcript.

Try Agent in a scratch folder with “Create hello.js that prints Hello, run it using Node, and report the output.” Expect a proposed diff, a command review, then automatic output sharing. You can switch to Chat whenever the task ends.

## Long tasks

Unlimited continues until a final response, intervention, or error. Pause waits for the current step and its reviews. Stop interrupts local execution immediately. The extension pauses before a third identical consecutive request or repeating sequence of up to four actions, or after four consecutive tool failures. These checks cannot detect every unproductive run.

Resume automatically sends the saved progress and uses the selected budget. Choose Turbo to resume unattended. Otherwise the original Edit or Agent permissions apply. The extension keeps one task per workspace, including the prompt, recent actions, model checklist when available, and the last tool result. It sends a compact recap on resume and every 20 steps. This does not trim the website's own chat history. If the conversation fills up, pause and open a new Muse chat before resuming. Check file and command effects after interruptions or undo. The saved record can lag behind those changes.

The task panel shows the model's checklist or recent actions. Token estimates divide the character count of prompts and replies by four and exclude hidden context, browser history and billing adjustments.

## Review and recovery

Task data and undo snapshots may include sensitive code. They are stored locally in IDE workspace state outside the project. Use **Forget task & undo** to remove both from extension state. This does not clear browser history or restore files.

**Undo last edit** rolls back one file operation at a time. The IDE stores up to 50 file operations across restarts in local workspace state. Moves have two operations, destination creation and source deletion. Undo twice to reverse both. Empty folders, metadata and command effects are outside undo. Keep a separate backup or use Git. Unsaved editor changes and unexpected file changes block edits and undo.

Direct file tools skip hidden paths, common credential names, dependency/build folders, symlinks, hard links, binary data and files over 256 KiB. This is not a secret scanner. Check all text before sharing. Command and selection tools are separate from these file filters. Search is bounded, results are capped at 12,000 characters, and command timeouts are 90 seconds. Commands use a limited environment and take arguments directly without an implicit shell.

The browser profile lives in the IDE's local extension storage. The IDE extension host uses Playwright to run Chrome headlessly during Chat, Edit and Agent tasks. No visible terminal or Chrome window opens during normal runs. Only **Sign in / inspect** launches a visible window. Commands run as background child processes and can still open apps if instructed. No cookies are copied from your everyday profile. A website redesign, account prompt, rich media or long pause during a reply may interrupt the workflow. Use **Sign in / inspect** to check the conversation before retrying. If another IDE window owns the dedicated profile, finish that task first. The site retains its own chat history.

## Development

Install Chrome, run `npm ci`, `npm test`, then `npm run package`. Tests use temporary projects and simulated Muse pages in Chrome. Install `muse-chat.vsix` with Extensions → Install from VSIX. Reload the IDE window to activate an update.
