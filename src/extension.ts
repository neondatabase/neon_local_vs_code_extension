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
import { loading, type Context } from './context';
import { Forms } from './form';
import { ResultsView, TableDataPanel } from './panels';
import { pickBranch, pickDatabase, pickDatabaseOn, pickProject, SqlEditor } from './sql';
import {
  BranchTree,
  databaseTarget,
  type BranchNode,
  type DatabaseNode,
  type ObjectNode,
  type SchemaNode,
} from './tree';
import { branchLabel, WorkspaceBranch } from './workspace';

const CONSOLE_URL = 'https://console.neon.tech/app/projects';

const setPhase = (phase: 'restoring' | 'signedOut' | 'signingIn' | 'signedIn') =>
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
  const workspace = new WorkspaceBranch(context.workspaceState, neon, () => sessions.profile?.id);
  const tree = new BranchTree(neon, db, workspace, () => !!sessions.profile);
  const view = vscode.window.createTreeView('neon.branch', { treeDataProvider: tree });
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 60);
  status.command = 'neon.switchBranch';
  const showBranch = () => {
    const ref = workspace.current;
    const detecting = workspace.status === 'detecting';
    view.description = ref ? branchLabel(ref) : undefined;
    status.text = ref
      ? `$(git-branch) ${branchLabel(ref)}`
      : detecting
        ? '$(sync~spin) Finding Neon Branch…'
        : '$(git-branch) Select Neon Branch';
    status.tooltip = ref
      ? `Neon branch for this workspace${workspace.source === 'env' ? ', from .env' : ''}. Click to switch.`
      : detecting
        ? 'Looking for a Neon connection string in this workspace’s .env files.'
        : 'Select the Neon branch this workspace works with.';
    void vscode.commands.executeCommand('setContext', 'neon.detecting', detecting);
    if (sessions.profile) status.show();
    else status.hide();
    void vscode.commands.executeCommand('setContext', 'neon.hasBranch', !!ref);
  };
  let shownBranch = workspace.current?.branchId;
  const results = new ResultsView(context.extensionUri);
  const sql = new SqlEditor(context.workspaceState, neon, db, results, () => workspace.current);

  context.subscriptions.push(
    sessions,
    db,
    workspace,
    tree,
    view,
    status,
    sql,
    workspace.onDidChange(() => {
      showBranch();
      if (workspace.current?.branchId !== shownBranch) {
        shownBranch = workspace.current?.branchId;
        tree.refresh();
      }
    }),
    tree.onDidLoadBranch((node) => {
      void vscode.commands.executeCommand(
        'setContext',
        'neon.branchIsDefault',
        !!node?.branch.default,
      );
      void vscode.commands.executeCommand(
        'setContext',
        'neon.branchHasParent',
        !!node?.branch.parent_id,
      );
    }),
    vscode.window.registerWebviewViewProvider(ResultsView.id, results),
    sql.onDidChangeSchema(() => tree.refresh()),
    vscode.window.onDidChangeWindowState(({ focused }) => {
      if (focused) void sessions.sync();
    }),
    sessions.onDidChange(({ expired }) => {
      showBranch();
      if (sessions.profile) void workspace.detect();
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
          console.error(error);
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

  const signingIn = async (run: () => Thenable<void>) => {
    await setPhase('signingIn');
    try {
      await run();
    } finally {
      if (!sessions.profile) await setPhase('signedOut');
    }
  };

  command('neon.signIn', async () => {
    await signingIn(() =>
      vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Signing in to Neon in your browser…',
          cancellable: true,
        },
        (_, cancellation) => sessions.signIn(cancellation),
      ),
    );
    await vscode.commands.executeCommand('neon.branch.focus');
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
    await signingIn(() =>
      vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Checking the API key…' },
        () => sessions.signInWithApiKey(key.trim()),
      ),
    );
    await vscode.commands.executeCommand('neon.branch.focus');
  });

  command('neon.signOut', () => sessions.signOut());

  command('neon.refresh', () => {
    sql.reset();
    tree.refresh();
    return workspace.detect();
  });

  command('neon.switchBranch', async () => {
    const detected = workspace.fromEnv;
    const useEnv =
      detected[0] && workspace.source === 'manual'
        ? [
            {
              label: `$(sync) Use the branch from .env: ${branchLabel(detected[0])}`,
              value: undefined,
            },
          ]
        : [];
    const project = await pickProject(neon, useEnv);
    if (project === undefined) {
      if (detected[0] && useEnv.length) await workspace.select(detected[0], 'env');
      return;
    }
    const current = workspace.current?.branchId;
    const branch = await pickBranch(
      neon,
      project,
      (b) =>
        [
          b.id === current && 'current',
          b.default && 'default',
          detected.some((d) => d.branchId === b.id) && 'from .env',
        ]
          .filter(Boolean)
          .join(' · ') || undefined,
    );
    if (!branch) return;
    await workspace.select({
      projectId: project.id,
      projectName: project.name,
      branchId: branch.id,
      branchName: branch.name,
    });
    await vscode.commands.executeCommand('neon.branch.focus');
  });

  command('neon.createBranch', async (node?: BranchNode) => {
    const { project, branch: parent } = node?.kind === 'branch' ? node : await tree.branch();
    const name = await vscode.window.showInputBox({
      title: `Create a branch in ${project.name}`,
      prompt: `Branch from ${parent.name}. You’ll switch to the new branch.`,
      placeHolder: 'Leave empty for a generated name',
    });
    if (name === undefined) return;
    const branch = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Creating branch…' },
      () =>
        neon.branches.create({
          projectId: project.id,
          name: name.trim() || undefined,
          parent_id: parent.id,
        }),
    );
    await workspace.select({
      projectId: project.id,
      projectName: project.name,
      branchId: branch.id,
      branchName: branch.name,
    });
    vscode.window.setStatusBarMessage(`$(check) Created and switched to ${branch.name}`, 4000);
  });

  command('neon.deleteBranch', async (node?: BranchNode) => {
    const { project, branch } = node?.kind === 'branch' ? node : await tree.branch();
    if (branch.default) throw new NeonError('The default branch can’t be deleted.');
    const confirmed = await vscode.window.showWarningMessage(
      `Delete branch “${branch.name}”?`,
      {
        modal: true,
        detail: `Its compute and data will be deleted from ${project.name}. This workspace switches to the default branch.`,
      },
      'Delete Branch',
    );
    if (!confirmed) return;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Deleting ${branch.name}…` },
      () => neon.branches.delete({ projectId: project.id, branchId: branch.id }),
    );
    void db.close(branch.id);
    const { data: fallback, error } = await neon.branches.getDefault(
      { projectId: project.id },
      { throwOnError: false },
    );
    if (error && error.kind !== 'client') throw error;
    if (fallback) {
      await workspace.select({
        projectId: project.id,
        projectName: project.name,
        branchId: fallback.id,
        branchName: fallback.name,
      });
    } else {
      await workspace.clear();
    }
  });

  command('neon.copyConnectionString', async (from?: BranchNode | DatabaseNode) => {
    const node = from?.kind === 'branch' || from?.kind === 'database' ? from : await tree.branch();
    const { project, branch } = node;
    let database: Database | undefined;
    if (node.kind === 'database') {
      database = node.database;
    } else {
      const databases = await loading(`Loading ${branch.name}…`, () =>
        neon.postgres.databases.list({ projectId: project.id, branchId: branch.id }),
      );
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
    const { name, owner_name } = database;
    const uri = await loading(`Loading the connection string for ${name}…`, () =>
      neon.postgres.connectionString({
        projectId: project.id,
        branchId: branch.id,
        databaseName: name,
        roleName: owner_name,
        pooled,
      }),
    );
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
      : workspace.current
        ? await tree.branch().then(({ project, branch }) => pickDatabaseOn(neon, project, branch))
        : await pickDatabase(neon, workspace.current);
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
      await loading(`Loading the connection string for ${target.database}…`, () =>
        neon.postgres.connectionString({
          projectId: target.projectId,
          branchId: target.branchId,
          databaseName: target.database,
          roleName: target.role,
          pooled: false,
        }),
      ),
    );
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

  command('neon.openInConsole', async (node?: BranchNode) => {
    const { project, branch } = node?.kind === 'branch' ? node : await tree.branch();
    await vscode.env.openExternal(
      vscode.Uri.parse(`${CONSOLE_URL}/${project.id}/branches/${branch.id}`),
    );
  });

  try {
    await sessions.restore();
  } catch (error) {
    void vscode.window.showErrorMessage(userMessage(error));
  }
  showBranch();
  await setPhase(sessions.profile ? 'signedIn' : 'signedOut');
}
