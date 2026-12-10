import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';

const extension = vscode.extensions.getExtension('databricks.neon-local-connect')!;
const mcpEnabled = () => vscode.workspace.getConfiguration('neon.mcp').get<boolean>('enabled');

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

  test('turns the MCP server off and on', async () => {
    await vscode.commands.executeCommand('neon.disableMcpServer');
    assert.equal(mcpEnabled(), false);
    await vscode.commands.executeCommand('neon.enableMcpServer');
    assert.equal(mcpEnabled(), true);
  });
});
