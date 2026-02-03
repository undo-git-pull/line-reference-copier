const vscode = require('vscode');
const path = require('path');

/**
 * Convert a URI to a workspace-relative path when possible.
 */
function toWorkspaceRelativePath(uri) {
  const { workspaceFolders } = vscode.workspace;
  if (!workspaceFolders || workspaceFolders.length === 0) {
    return uri.fsPath;
  }

  const relative = vscode.workspace.asRelativePath(uri, false);
  return relative || uri.fsPath;
}

/**
 * Parse selection text like (@file:10-20) or (@src/app.ts:4-9)
 * into a target identifier and line range.
 */
function parseReference(selectionText) {
  const trimmed = selectionText.trim();
  if (!trimmed) {
    return null;
  }

  const match = trimmed.match(/^\(?@(.+):(\d+)(?:-(\d+))?\)?$/i);
  if (!match) {
    return null;
  }

  const target = match[1].trim();
  const startLine = parseInt(match[2], 10);
  const endLine = parseInt(match[3] ?? match[2], 10);

  if (Number.isNaN(startLine) || Number.isNaN(endLine)) {
    throw new Error('Line numbers must be numeric.');
  }

  if (startLine < 1 || endLine < 1) {
    throw new Error('Line numbers must be positive.');
  }

  return {
    target,
    startLine: Math.min(startLine, endLine),
    endLine: Math.max(startLine, endLine)
  };
}

/**
 * Resolve referenced file into a text document.
 */
async function resolveDocument(target, activeDocument) {
  if (target.toLowerCase() === 'file') {
    if (!activeDocument) {
      throw new Error('No active editor to resolve @file.');
    }
    return activeDocument;
  }

  const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
  if (workspaceFolders.length === 0) {
    throw new Error('No workspace folder open to resolve file reference.');
  }

  let normalized = target.trim();
  let treatAsAbsoluteFsPath = path.isAbsolute(normalized);

  if (normalized.startsWith('/')) {
    normalized = normalized.replace(/^\/+/, '');
    treatAsAbsoluteFsPath = false;
  }

  if (normalized.startsWith('./') || normalized.startsWith('.\\')) {
    normalized = normalized.slice(2);
    treatAsAbsoluteFsPath = false;
  }

  // Try each workspace root until we find a matching file.
  for (const folder of workspaceFolders) {
    const basePath = folder.uri.fsPath;
    const candidate = treatAsAbsoluteFsPath
      ? normalized
      : path.join(basePath, normalized);

    try {
      const uri = vscode.Uri.file(candidate);
      await vscode.workspace.fs.stat(uri);
      return vscode.workspace.openTextDocument(uri);
    } catch (error) {
      // Ignore missing files; we keep looking.
    }
  }

  // Fallback: attempt resolving relative to the active document directory.
  if (activeDocument) {
    const activeDir = path.dirname(activeDocument.uri.fsPath);
    const candidate = path.join(activeDir, target);
    try {
      const uri = vscode.Uri.file(candidate);
      await vscode.workspace.fs.stat(uri);
      return vscode.workspace.openTextDocument(uri);
    } catch (error) {
      // Ignore, we will throw below.
    }
  }

  throw new Error(`Could not resolve file reference "${target}".`);
}

/**
 * Extract requested lines from document as a single string.
 */
function extractLines(document, startLine, endLine) {
  const { lineCount } = document;

  if (startLine > lineCount) {
    throw new Error(`Start line ${startLine} is beyond document line count (${lineCount}).`);
  }

  if (endLine > lineCount) {
    throw new Error(`End line ${endLine} is beyond document line count (${lineCount}).`);
  }

  const lines = [];

  for (let lineNumber = startLine; lineNumber <= endLine; lineNumber += 1) {
    const line = document.lineAt(lineNumber - 1);
    lines.push(line.text);
  }

  return lines.join('\n');
}

/**
 * Register the extension command.
 */
function activate(context) {
  const disposable = vscode.commands.registerCommand('lineReference.copy', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showErrorMessage('Open a file before running this command.');
      return;
    }

    const primarySelection = editor.selections[0] ?? editor.selection;
    const selectedText = editor.document.getText(primarySelection);
    const trimmedSelection = selectedText.trim();
    const reference = parseReference(selectedText);
    const config = vscode.workspace.getConfiguration('lineReference');
    const autoSendToTerminal = config.get('autoSendToTerminal', true);
    const sentToClipboard = config.get('sentToClipboard', false);
    const focusTerminalAfterPaste = config.get('focusTerminalAfterPaste', true);

    try {
      let snippet = selectedText;
      let selectionLabel;
      let fileLabel = path.basename(editor.document.uri.fsPath);
      let referenceText = reference ? trimmedSelection : '';

      if (reference) {
        const document = await resolveDocument(reference.target, editor.document);
        snippet = extractLines(document, reference.startLine, reference.endLine);

        selectionLabel = reference.startLine === reference.endLine
          ? `line ${reference.startLine}`
          : `lines ${reference.startLine}-${reference.endLine}`;
        const relativePath = toWorkspaceRelativePath(document.uri);
        fileLabel = relativePath;

        const suffix = reference.startLine === reference.endLine
          ? `${reference.startLine}`
          : `${reference.startLine}-${reference.endLine}`;
        referenceText = `@${relativePath}:${suffix}`;
      } else {
        if (primarySelection.isEmpty) {
          const activeLine = editor.document.lineAt(primarySelection.active.line);
          snippet = activeLine.text;
        }

        const startLine = primarySelection.isEmpty
          ? primarySelection.active.line + 1
          : primarySelection.start.line + 1;

        let endLine = primarySelection.isEmpty
          ? primarySelection.active.line + 1
          : primarySelection.end.line + 1;

        if (!primarySelection.isEmpty && primarySelection.end.character === 0 && primarySelection.end.line > primarySelection.start.line) {
          endLine -= 1;
        }

        selectionLabel = startLine === endLine
          ? `line ${startLine}`
          : `lines ${startLine}-${endLine}`;

        if (!referenceText) {
          const suffix = startLine === endLine ? `${startLine}` : `${startLine}-${endLine}`;
          const relativePath = toWorkspaceRelativePath(editor.document.uri);
          referenceText = `@${relativePath}:${suffix} `;
        }
      }

      if (sentToClipboard) {
        await vscode.env.clipboard.writeText(referenceText.trim());
      }

      const sendToTerminal = async () => {
        const terminal = vscode.window.activeTerminal ?? vscode.window.createTerminal('Line Reference Snippet');
        terminal.sendText(referenceText, false);
        terminal.show(!focusTerminalAfterPaste);
      };

      if (autoSendToTerminal) {
        await sendToTerminal();
        const message = sentToClipboard
          ? `Copied ${selectionLabel} from ${fileLabel} and sent reference to terminal.`
          : `Sent reference for ${selectionLabel} from ${fileLabel} to terminal.`;
        vscode.window.setStatusBarMessage(message, 2500);
      } else {
        const prompt = sentToClipboard
          ? `Copied ${selectionLabel} from ${fileLabel} to clipboard.`
          : `Reference ready for ${selectionLabel} from ${fileLabel}.`;
        const choice = await vscode.window.showInformationMessage(
          prompt,
          'Send Reference to Terminal'
        );

        if (choice === 'Send Reference to Terminal') {
          await sendToTerminal();
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      vscode.window.showErrorMessage(message);
    }
  });

  context.subscriptions.push(disposable);
}

function deactivate() {}

module.exports = {
  activate,
  deactivate
};
