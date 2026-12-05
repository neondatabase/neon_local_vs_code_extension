import * as vscode from 'vscode';
import type { Database } from '@neon/sdk';
import { createApi } from './api';
import { SessionManager } from './auth/session';
import { Connections, qualified, targetLabel } from './db/connections';
import { isCancellation, isNotFound, isSessionExpired, NeonError, userMessage } from './errors';
import { removeLegacyData } from './legacy';
import { registerAiCommands } from './commands/ai';
import { registerDataCommands } from './commands/data';
import { registerNeonCommands } from './commands/neon';
import { registerSchemaCommands } from './commands/schema';
import type { Context } from './context';
import { Forms } from './form';
import { ResultsView, TableDataPanel } from './panels';
import { pickDatabase, SqlEditor } from './sql';
import {
  databaseTarget,
  ProjectsTree,
  type BranchNode,
  type DatabaseNode,
  type ObjectNode,
  type ProjectNode,
  type SchemaNode,
} from './tree';

const CONSOLE_URL = 'https://console.neon.tech/app/projects';

const setPhase = (phase: 'restoring' | 'signedOut' | 'signedIn') =>
  vscode.commands.executeCommand('setContext', 'neon.phase', phase);

const promptSignIn = async () => {
  const action = await vscode.window.showWarningMessage(
    'Your Neon session has expired. Please sign in again.',
    'Sign In',
  );
  if (action) await vscode.commands.executeCommand('neon.signIn');
};

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  await setPhase('restoring');
  await removeLegacyData(context).catch(() => undefined);

  const sessions = new SessionManager(context.secrets);
  const neon = createApi((force) => sessions.accessToken(force));
  const db = new Connections(neon);
  const tree = new ProjectsTree(neon, db, () => !!sessions.profile);
  const view = vscode.window.createTreeView('neon.projects', { treeDataProvider: tree });
  const results = new ResultsView(context.extensionUri);
  const sql = new SqlEditor(context.workspaceState, neon, db, results);

  context.subscriptions.push(
    sessions,
    db,
    tree,
    view,
    sql,
    vscode.window.registerWebviewViewProvider(ResultsView.id, results),
    sql.onDidChangeSchema(() => tree.refresh()),
    sessions.onDidChange(({ expired }) => {
      view.description = sessions.profile?.email;
      void setPhase(sessions.profile ? 'signedIn' : 'signedOut');
      if (!sessions.profile) {
        TableDataPanel.closeAll();
        results.clear();
        sql.reset();
        void db.closeAll();
      }
      tree.refresh();
      if (expired) void promptSignIn();
    }),
  );

  const command = <A extends unknown[]>(id: string, run: (...args: A) => unknown) =>
    context.subscriptions.push(
      vscode.commands.registerCommand(id, async (...args: A) => {
        try {
          await run(...args);
        } catch (error) {
          if (isCancellation(error) || isSessionExpired(error)) return;
          if (isNotFound(error)) tree.refresh();
          void vscode.window.showErrorMessage(userMessage(error));
        }
      }),
    );

  const changed = () => {
    sql.reset();
    tree.refresh();
  };
  const forms = new Forms(context.extensionUri, db, sql, changed);
  const ctx: Context = {
    extensionUri: context.extensionUri,
    neon,
    db,
    tree,
    sql,
    forms,
    results,
    command,
    changed,
  };
  registerNeonCommands(ctx);
  registerSchemaCommands(ctx);
  registerDataCommands(ctx);
  registerAiCommands(ctx, context);

  command('neon.signIn', async () => {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Signing in to Neon in your browser…',
        cancellable: true,
      },
      (_, cancellation) => sessions.signIn(cancellation),
    );
    await vscode.commands.executeCommand('neon.projects.focus');
  });

  command('neon.signInWithApiKey', async () => {
    const key = await vscode.window.showInputBox({
      title: 'Sign in with a Neon API key',
      prompt: 'Create one in the Neon Console under Account settings → API keys.',
      placeHolder: 'napi_…',
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) => (v.trim() ? undefined : 'Paste an API key.'),
    });
    if (!key) return;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Checking the API key…' },
      () => sessions.signInWithApiKey(key.trim()),
    );
    await vscode.commands.executeCommand('neon.projects.focus');
  });

  command('neon.signOut', () => sessions.signOut());

  command('neon.refresh', (node?: ProjectNode) => {
    if (!node) sql.reset();
    tree.refresh(node);
  });

  command('neon.createBranch', async (node: ProjectNode | BranchNode) => {
    const parent = node.kind === 'branch' ? node.branch : undefined;
    const name = await vscode.window.showInputBox({
      title: `Create branch in ${node.project.name}`,
      prompt: parent ? `Branch from ${parent.name}` : 'Branch from the default branch',
      placeHolder: 'Leave empty for a generated name',
    });
    if (name === undefined) return;
    const branch = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Creating branch…' },
      () =>
        neon.branches.create({
          projectId: node.project.id,
          name: name.trim() || undefined,
          parent_id: parent?.id,
        }),
    );
    tree.refreshProject(node.project.id);
    void vscode.window.showInformationMessage(`Created branch ${branch.name}.`);
  });

  command('neon.deleteBranch', async (node: BranchNode) => {
    const confirmed = await vscode.window.showWarningMessage(
      `Delete branch “${node.branch.name}”?`,
      { modal: true, detail: `Its compute and data will be deleted from ${node.project.name}.` },
      'Delete Branch',
    );
    if (!confirmed) return;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Deleting ${node.branch.name}…` },
      () => neon.branches.delete({ projectId: node.project.id, branchId: node.branch.id }),
    );
    void db.close(node.branch.id);
    tree.branchDeleted(node);
  });

  command('neon.copyConnectionString', async (node: BranchNode | DatabaseNode) => {
    const { project, branch } = node;
    let database: Database | undefined;
    if (node.kind === 'database') {
      database = node.database;
    } else {
      const databases = await neon.postgres.databases.list({
        projectId: project.id,
        branchId: branch.id,
      });
      if (!databases.length) throw new NeonError(`${branch.name} has no databases.`);
      database =
        databases.length === 1
          ? databases[0]
          : (
              await vscode.window.showQuickPick(
                databases.map((d) => ({ label: d.name, description: d.owner_name, database: d })),
                { title: `Select a database on ${branch.name}` },
              )
            )?.database;
    }
    if (!database) return;
    const pooled = vscode.workspace
      .getConfiguration('neon')
      .get<boolean>('connectionString.pooled', true);
    const uri = await neon.postgres.connectionString({
      projectId: project.id,
      branchId: branch.id,
      databaseName: database.name,
      roleName: database.owner_name,
      pooled,
    });
    await vscode.env.clipboard.writeText(uri);
    vscode.window.setStatusBarMessage(
      `$(check) Copied connection string for ${database.name}`,
      3000,
    );
  });

  command('neon.newQuery', async (node?: DatabaseNode | SchemaNode) => {
    const target = node
      ? node.kind === 'database'
        ? databaseTarget(node)
        : node.target
      : await pickDatabase(neon);
    if (target) await sql.open(target);
  });

  command('neon.runQuery', () => {
    const editor = vscode.window.activeTextEditor;
    if (editor?.document.languageId === 'sql') return sql.run(editor);
  });

  command('neon.selectDatabase', () => {
    const doc = vscode.window.activeTextEditor?.document;
    if (doc?.languageId === 'sql') return sql.selectDatabase(doc);
  });

  command('neon.queryTable', ({ target, schema, object }: ObjectNode) =>
    sql.open(target, `SELECT * FROM ${qualified(schema, object.name)} LIMIT 100;\n`, true),
  );

  command('neon.viewTableData', ({ target, schema, object }: ObjectNode) =>
    TableDataPanel.show(context.extensionUri, db, target, schema, object),
  );

  command('neon.launchPsql', async (node: DatabaseNode) => {
    const target = databaseTarget(node);
    const url = new URL(
      await neon.postgres.connectionString({
        projectId: target.projectId,
        branchId: target.branchId,
        databaseName: target.database,
        roleName: target.role,
        pooled: false,
      }),
    );
    // Credentials go in the environment, never in typed text or shell history.
    vscode.window
      .createTerminal({
        name: `psql: ${targetLabel(target)}`,
        shellPath: 'psql',
        iconPath: new vscode.ThemeIcon('database'),
        env: {
          PGHOST: url.hostname,
          PGPORT: url.port || '5432',
          PGUSER: decodeURIComponent(url.username),
          PGPASSWORD: decodeURIComponent(url.password),
          PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
          PGSSLMODE: url.searchParams.get('sslmode') ?? 'require',
          PGCHANNELBINDING: url.searchParams.get('channel_binding') ?? undefined,
          PGAPPNAME: 'Neon for VS Code',
        },
      })
      .show();
  });

  command('neon.openInConsole', (node: ProjectNode | BranchNode) => {
    const path =
      node.kind === 'branch' ? `${node.project.id}/branches/${node.branch.id}` : node.project.id;
    return vscode.env.openExternal(vscode.Uri.parse(`${CONSOLE_URL}/${path}`));
  });

  try {
    await sessions.restore();
  } catch (error) {
    void vscode.window.showErrorMessage(userMessage(error));
  }
  view.description = sessions.profile?.email;
  await setPhase(sessions.profile ? 'signedIn' : 'signedOut');
}
