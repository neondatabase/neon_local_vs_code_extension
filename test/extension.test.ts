import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';

const extension = vscode.extensions.getExtension('databricks.neon-local-connect')!;
const mcpEnabled = () => vscode.workspace.getConfiguration('neon.mcp').get<boolean>('enabled');
const mcpEnabledGlobally = () =>
  vscode.workspace.getConfiguration('neon.mcp').inspect<boolean>('enabled')?.globalValue;

const openPlainText = async (content: string) => {
  const document = await vscode.workspace.openTextDocument({ language: 'plaintext', content });
  await vscode.window.showTextDocument(document);
  return document;
};

suite('Neon extension', () => {
  suiteSetup(() => extension.activate());

  test('activates', () => {
    assert.ok(extension.isActive);
  });

  test('registers every contributed command', async () => {
    const registered = new Set(await vscode.commands.getCommands(true));
    const contributed: { command: string }[] = extension.packageJSON.contributes.commands;
    const missing = contributed.map((c) => c.command).filter((id) => !registered.has(id));
    assert.deepEqual(missing, []);
  });

  test('opens the Query Results view', async () => {
    await vscode.commands.executeCommand('neon.results.focus');
  });

  test('opens the Branch view', async () => {
    await vscode.commands.executeCommand('neon.branch.focus');
  });

  test('signs out cleanly when no one is signed in', async () => {
    await vscode.commands.executeCommand('neon.signOut');
    await vscode.commands.executeCommand('neon.signOut');
  });

  test('ignores Run SQL and Select Database without an editor', async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.commands.executeCommand('neon.runQuery');
    await vscode.commands.executeCommand('neon.selectDatabase');
    assert.equal(vscode.window.activeTextEditor, undefined);
  });

  test('leaves editors that are not SQL untouched', async () => {
    const content = 'SELECT 1;';
    const document = await openPlainText(content);
    await vscode.commands.executeCommand('neon.runQuery');
    await vscode.commands.executeCommand('neon.selectDatabase');
    assert.equal(document.getText(), content);
    assert.equal(vscode.window.activeTextEditor?.document, document);
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  });

  test('stores the MCP setting for every workspace', async () => {
    await vscode.commands.executeCommand('neon.disableMcpServer');
    assert.equal(mcpEnabledGlobally(), false);
    await vscode.commands.executeCommand('neon.enableMcpServer');
    assert.equal(mcpEnabledGlobally(), true);
  });

  test('turns the MCP server off and on', async () => {
    await vscode.commands.executeCommand('neon.disableMcpServer');
    assert.equal(mcpEnabled(), false);
    await vscode.commands.executeCommand('neon.enableMcpServer');
    assert.equal(mcpEnabled(), true);
  });
});
