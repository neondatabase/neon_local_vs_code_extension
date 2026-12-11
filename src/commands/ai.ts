import * as vscode from 'vscode';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loading, type Context } from '../context';
import { NeonError } from '../errors';

const MCP_URL = 'https://mcp.neon.tech/mcp';
const isCursor = () => vscode.env.appName.toLowerCase().includes('cursor');

function mcpUrl(): string {
  const url = new URL(MCP_URL);
  if (vscode.workspace.getConfiguration('neon.mcp').get<boolean>('readOnly', false)) {
    url.searchParams.set('readonly', 'true');
  }
  return url.toString();
}

async function addToCursor(): Promise<void> {
  const path = join(homedir(), '.cursor', 'mcp.json');
  let config: { mcpServers?: Record<string, unknown> } = {};
  try {
    config = JSON.parse(await readFile(path, 'utf8')) as typeof config;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new NeonError(`Couldn’t read ${path}. Fix or remove it, then try again.`, {
        cause: error,
      });
    }
  }
  config.mcpServers = { ...config.mcpServers, Neon: { url: mcpUrl() } };
  await mkdir(join(homedir(), '.cursor'), { recursive: true });
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`);
}

const setEnabled = (enabled: boolean) =>
  vscode.workspace
    .getConfiguration('neon.mcp')
    .update('enabled', enabled, vscode.ConfigurationTarget.Global);

export function registerAiCommands(ctx: Context, context: vscode.ExtensionContext): void {
  const { command, neon } = ctx;
  const changed = new vscode.EventEmitter<void>();
  context.subscriptions.push(
    changed,
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('neon.mcp')) changed.fire();
    }),
  );
  if (typeof vscode.lm?.registerMcpServerDefinitionProvider === 'function') {
    context.subscriptions.push(
      vscode.lm.registerMcpServerDefinitionProvider('neon.mcp', {
        onDidChangeMcpServerDefinitions: changed.event,
        provideMcpServerDefinitions: () =>
          vscode.workspace.getConfiguration('neon.mcp').get<boolean>('enabled', true)
            ? [new vscode.McpHttpServerDefinition('Neon', vscode.Uri.parse(mcpUrl()))]
            : [],
      }),
    );
  }

  command('neon.enableMcpServer', () => setEnabled(true));
  command('neon.disableMcpServer', () => setEnabled(false));

  command('neon.configureMcpServer', async () => {
    if (isCursor()) {
      const add = await vscode.window.showInformationMessage(
        'Add the Neon MCP server to Cursor?',
        {
          modal: true,
          detail: `This adds “Neon” to ~/.cursor/mcp.json. Cursor asks you to sign in to Neon the first time an agent uses it, so no API key is stored.${vscode.workspace.getConfiguration('neon.mcp').get('readOnly') ? ' The server is read-only, per the neon.mcp.readOnly setting.' : ''}`,
        },
        'Add Server',
      );
      if (!add) return;
      await addToCursor();
      void vscode.window.showInformationMessage(
        'Added the Neon MCP server. Turn it on in Cursor Settings → MCP.',
      );
      return;
    }
    await setEnabled(true);
    const action = await vscode.window.showInformationMessage(
      'The Neon MCP server is available to agents in Chat. You sign in to Neon the first time an agent uses it.',
      'Show MCP Servers',
      'Settings',
    );
    if (action === 'Show MCP Servers')
      await vscode.commands.executeCommand('workbench.mcp.listServer');
    if (action === 'Settings')
      await vscode.commands.executeCommand('workbench.action.openSettings', 'neon.mcp');
  });

  command('neon.getStarted', async () => {
    const orgs = await loading('Loading your Neon organizations…', () => neon.user.organizations());
    const org =
      orgs.length > 1
        ? (
            await vscode.window.showQuickPick(
              orgs.map((o) => ({ label: o.name, org: o })),
              { title: 'Get Started: choose an organization' },
            )
          )?.org
        : orgs[0];
    if (!org) return;
    const projects = await loading(`Loading ${org.name}…`, () =>
      neon.projects.list({ org_id: org.id }).all(),
    );
    const pick = await vscode.window.showQuickPick(
      [
        { label: '$(add) Create a new project', alwaysShow: true, project: undefined },
        {
          label: 'Existing projects',
          kind: vscode.QuickPickItemKind.Separator,
          project: undefined,
        },
        ...projects.map((p) => ({ label: p.name, description: p.id, project: p })),
      ],
      { title: 'Get Started: choose a project' },
    );
    if (!pick) return;
    const prompt = pick.project
      ? `Get started with Neon. Use Neon organization ${org.id} and project ${pick.project.id}: connect this app to its database and set up what it needs.`
      : `Get started with Neon. Create a new Neon project in organization ${org.id}, then connect this app to its database and set up what it needs.`;
    await vscode.env.clipboard.writeText(prompt);
    try {
      if (isCursor()) {
        // Cursor's chat takes no prompt argument, so paste it once the chat has focus.
        await vscode.commands.executeCommand('aichat.newchataction');
        await new Promise((resolve) => setTimeout(resolve, 150));
        await vscode.commands.executeCommand('editor.action.clipboardPasteAction');
      } else {
        await vscode.commands.executeCommand('workbench.action.chat.open', {
          query: prompt,
          mode: 'agent',
        });
      }
      return;
    } catch {}
    void vscode.window.showInformationMessage(
      'Copied a Get Started prompt. Paste it into your AI chat.',
    );
  });
}
