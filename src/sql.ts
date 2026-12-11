import * as vscode from 'vscode';
import type { Branch, ProjectListItem } from '@neon/sdk';
import pg from 'pg';
import type { Neon } from './api';
import { catalog, type CatalogColumn } from './db/catalog';
import {
  quoteIdent,
  rawText,
  targetLabel,
  type Connections,
  type DatabaseTarget,
} from './db/connections';
import { loading } from './context';
import { NeonError } from './errors';
import type { ResultsView } from './panels';
import type { Value } from './webview/protocol';

const TARGETS_KEY = 'neon.sqlTargets';
const SCHEMA_CHANGES = new Set(['CREATE', 'ALTER', 'DROP', 'COMMENT', 'GRANT', 'REVOKE']);
const KEYWORDS =
  `SELECT FROM WHERE AND OR NOT NULL IS IN AS ON JOIN LEFT RIGHT INNER FULL OUTER CROSS
  GROUP BY ORDER HAVING LIMIT OFFSET DISTINCT INSERT INTO VALUES UPDATE SET DELETE RETURNING WITH
  CASE WHEN THEN ELSE END LIKE ILIKE BETWEEN EXISTS UNION ALL CREATE ALTER DROP TABLE VIEW INDEX
  SCHEMA EXPLAIN ANALYZE BEGIN COMMIT ROLLBACK TRUNCATE`.split(/\s+/);

const KEEP_ROWS = 10_000;
const KEEP_CHARS = 50_000_000;

export interface Statement {
  result: pg.QueryResult<Value[]>;
  kept: 'all' | 'first';
}

function runAll(client: pg.PoolClient, text: string): Promise<Statement[]> {
  const query = new pg.Query<Value[]>({ text, rowMode: 'array', types: rawText } as pg.QueryConfig);
  const partial = new Set<unknown>();
  let chars = 0;
  return new Promise((resolve, reject) => {
    query.on('row', (row, result) => {
      if (!result) return;
      if (partial.has(result)) return;
      const size = row.reduce((sum, value) => sum + (value?.length ?? 0), 0);
      if (result.rows.length >= KEEP_ROWS || chars + size > KEEP_CHARS) return partial.add(result);
      chars += size;
      result.rows.push(row);
    });
    query.on('error', reject);
    query.on('end', (ended) => {
      const results = (Array.isArray(ended) ? ended : [ended]) as pg.QueryResult<Value[]>[];
      resolve(results.map((result) => ({ result, kept: partial.has(result) ? 'first' : 'all' })));
    });
    client.query(query);
  });
}

const targetKey = (t: DatabaseTarget) => `${t.branchId}/${t.database}`;
const ident = (name: string) => (/^[a-z_][a-z0-9_$]*$/.test(name) ? name : quoteIdent(name));
const unquote = (name: string) =>
  name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name.toLowerCase();

const pick = <T>(title: string, items: Promise<(vscode.QuickPickItem & { value: T })[]>) =>
  vscode.window.showQuickPick(items, { title, matchOnDescription: true }).then((i) => i?.value);

type Current = { projectId: string; branchId: string } | undefined;

export const pickProject = (
  neon: Neon,
  extra: (vscode.QuickPickItem & { value: undefined })[] = [],
  current?: string,
) =>
  pick(
    'Select a Neon project',
    neon.user.organizations().then(async (orgs) => {
      const lists = await Promise.all(
        orgs.map(async (org) =>
          (await neon.projects.list({ org_id: org.id }).all()).map((p) => ({ org, p })),
        ),
      );
      return [
        ...extra,
        ...lists
          .flat()
          .toSorted((a, b) => Number(b.p.id === current) - Number(a.p.id === current))
          .map(({ org, p }) => ({
            label: p.name,
            description:
              [p.id === current && 'current', orgs.length > 1 && org.name]
                .filter(Boolean)
                .join(' · ') || undefined,
            value: p as Pick<ProjectListItem, 'id' | 'name'> | undefined,
          })),
      ];
    }),
  );

export const pickBranch = (
  neon: Neon,
  project: Pick<ProjectListItem, 'id' | 'name'>,
  describe: (branch: Branch) => string | undefined = (b) => (b.default ? 'default' : undefined),
) =>
  pick(
    `Select a branch of ${project.name}`,
    neon.branches
      .list({ projectId: project.id })
      .all()
      .then((branches) =>
        branches
          .toSorted((a, b) => Number(b.default) - Number(a.default) || a.name.localeCompare(b.name))
          .map((b) => ({ label: b.name, description: describe(b), value: b })),
      ),
  );

export async function pickDatabaseOn(
  neon: Neon,
  project: Pick<ProjectListItem, 'id'>,
  branch: Pick<Branch, 'id' | 'name'>,
): Promise<DatabaseTarget | undefined> {
  const databases = await loading(`Loading ${branch.name}…`, () =>
    neon.postgres.databases.list({ projectId: project.id, branchId: branch.id }),
  );
  if (!databases.length) throw new NeonError(`${branch.name} has no databases.`);
  const database =
    databases.length === 1
      ? databases[0]
      : await pick(
          `Select a database on ${branch.name}`,
          Promise.resolve(
            databases.map((d) => ({ label: d.name, description: d.owner_name, value: d })),
          ),
        );
  if (!database) return;
  return {
    projectId: project.id,
    branchId: branch.id,
    branchName: branch.name,
    database: database.name,
    role: database.owner_name,
  };
}

export async function pickDatabase(
  neon: Neon,
  current?: Current,
): Promise<DatabaseTarget | undefined> {
  const project = await pickProject(neon, [], current?.projectId);
  if (!project) return;
  const branches = await loading(`Loading ${project.name}…`, () =>
    neon.branches.list({ projectId: project.id }).all(),
  );
  const branch =
    branches.length === 1
      ? branches[0]
      : await pickBranch(neon, project, (b) =>
          [b.id === current?.branchId && 'current', b.default && 'default']
            .filter(Boolean)
            .join(' · '),
        );
  return branch && pickDatabaseOn(neon, project, branch);
}

function howToRun(): string {
  const keys = process.platform === 'darwin' ? 'Cmd+Enter' : 'Ctrl+Enter';
  return [
    `-- Run with ${keys} or the Run SQL button (▶) at the top right of the editor.`,
    '-- Select part of the text to run only that part.',
    '-- Results appear in the Query Results panel at the bottom of the window.',
    '-- The status bar shows which database this runs on; click it to switch.',
    '',
    '',
  ].join('\n');
}

export class SqlEditor implements vscode.Disposable {
  private readonly untitled = new Map<string, DatabaseTarget>();
  private readonly catalogs = new Map<string, Promise<CatalogColumn[]>>();
  private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  private readonly diagnostics = vscode.languages.createDiagnosticCollection('neon');
  private readonly schemaChanged = new vscode.EventEmitter<DatabaseTarget>();
  readonly onDidChangeSchema = this.schemaChanged.event;
  private readonly disposables: vscode.Disposable[];

  constructor(
    private readonly state: vscode.Memento,
    private readonly neon: Neon,
    private readonly db: Connections,
    private readonly results: ResultsView,
    private readonly current: () => Current,
  ) {
    this.status.command = 'neon.selectDatabase';
    this.disposables = [
      this.status,
      this.diagnostics,
      this.schemaChanged,
      vscode.window.onDidChangeActiveTextEditor(() => this.updateStatus()),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        this.untitled.delete(doc.uri.toString());
        this.diagnostics.delete(doc.uri);
      }),
      vscode.workspace.onDidChangeTextDocument((e) => this.diagnostics.delete(e.document.uri)),
      vscode.languages.registerCompletionItemProvider(
        { language: 'sql' },
        { provideCompletionItems: (doc, position) => this.complete(doc, position) },
        '.',
      ),
    ];
    this.updateStatus();
  }

  async open(target: DatabaseTarget, sql = '', run = false): Promise<void> {
    const content = sql ? `${sql}\n${howToRun().trimEnd()}\n` : howToRun();
    const doc = await vscode.workspace.openTextDocument({ language: 'sql', content });
    this.untitled.set(doc.uri.toString(), target);
    const editor = await vscode.window.showTextDocument(doc);
    const end = doc.positionAt(sql ? sql.length : content.length);
    editor.selection = new vscode.Selection(end, end);
    this.updateStatus();
    if (run) await this.run(editor);
  }

  target(doc: vscode.TextDocument): DatabaseTarget | undefined {
    const uri = doc.uri.toString();
    return (
      this.untitled.get(uri) ?? this.state.get<Record<string, DatabaseTarget>>(TARGETS_KEY)?.[uri]
    );
  }

  async setTarget(doc: vscode.TextDocument, target: DatabaseTarget): Promise<void> {
    const uri = doc.uri.toString();
    if (doc.isUntitled) {
      this.untitled.set(uri, target);
    } else {
      const saved = this.state.get<Record<string, DatabaseTarget>>(TARGETS_KEY) ?? {};
      await this.state.update(TARGETS_KEY, { ...saved, [uri]: target });
    }
    this.updateStatus();
  }

  async selectDatabase(doc: vscode.TextDocument): Promise<DatabaseTarget | undefined> {
    const target = await pickDatabase(this.neon, this.current());
    if (target) await this.setTarget(doc, target);
    return target;
  }

  async run(editor: vscode.TextEditor): Promise<void> {
    const doc = editor.document;
    const target = this.target(doc) ?? (await this.selectDatabase(doc));
    if (!target) return;
    const range = editor.selection.isEmpty
      ? new vscode.Range(0, 0, doc.lineCount, 0)
      : new vscode.Range(editor.selection.start, editor.selection.end);
    const text = doc.getText(range);
    if (!text.trim()) return;

    this.diagnostics.delete(doc.uri);
    const title = targetLabel(target);
    const stop = new vscode.CancellationTokenSource();
    const run = this.results.running(title, () => stop.cancel());
    const started = performance.now();
    let leftOpen = false;
    const notices: string[] = [];
    const notice = (message: { severity?: string; message?: string }) =>
      notices.push(`${message.severity}: ${message.message}`);
    try {
      const results = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Running on ${title}…`,
          cancellable: true,
        },
        (_, cancellation) => {
          cancellation.onCancellationRequested(() => stop.cancel());
          return this.db.session(target, async (client) => {
            if (stop.token.isCancellationRequested) throw new vscode.CancellationError();
            const cancel = stop.token.onCancellationRequested(() => {
              void this.db.cancel(client).catch(() => undefined);
            });
            client.on('notice', notice);
            try {
              const statements = await runAll(client, text);
              leftOpen = client.getTransactionStatus() !== 'I';
              return statements;
            } finally {
              client.off('notice', notice);
              cancel.dispose();
            }
          });
        },
      );
      this.results.succeeded(run, title, performance.now() - started, results, notices);
      if (leftOpen) {
        void vscode.window.showWarningMessage(
          'The query left a transaction open, so it was rolled back. End it with COMMIT to keep its changes.',
        );
      }
      if (results.some(({ result }) => SCHEMA_CHANGES.has(result.command))) {
        this.catalogs.delete(targetKey(target));
        this.schemaChanged.fire(target);
      }
    } catch (error) {
      if (stop.token.isCancellationRequested) return this.results.cancelled(run, title);
      this.results.failed(run, title, error, notices);
      if (error instanceof pg.DatabaseError && error.position) {
        const at = doc.positionAt(doc.offsetAt(range.start) + Number(error.position) - 1);
        const word = doc.getWordRangeAtPosition(at) ?? new vscode.Range(at, at.translate(0, 1));
        this.diagnostics.set(doc.uri, [
          new vscode.Diagnostic(word, error.message, vscode.DiagnosticSeverity.Error),
        ]);
      }
    } finally {
      stop.dispose();
    }
  }

  reset(): void {
    this.catalogs.clear();
  }

  private catalog(target: DatabaseTarget): Promise<CatalogColumn[]> {
    const key = targetKey(target);
    let columns = this.catalogs.get(key);
    if (!columns) {
      columns = catalog(this.db, target);
      columns.catch(() => this.catalogs.delete(key));
      this.catalogs.set(key, columns);
    }
    return columns;
  }

  private async complete(
    doc: vscode.TextDocument,
    position: vscode.Position,
  ): Promise<vscode.CompletionItem[] | undefined> {
    const target = this.target(doc);
    if (!target) return;
    const columns = await this.catalog(target).catch(() => []);
    const Kind = vscode.CompletionItemKind;
    const item = (label: string, kind: vscode.CompletionItemKind, detail?: string) => {
      const completion = new vscode.CompletionItem(label, kind);
      completion.insertText = kind === Kind.Keyword ? label : ident(label);
      completion.detail = detail;
      return completion;
    };
    const tables = new Map(columns.map((c) => [`${c.schema}.${c.table}`, c]));

    const before = doc.lineAt(position).text.slice(0, position.character);
    const dotted = /("(?:[^"]|"")+"|[\w$]+)\.[\w$]*$/.exec(before);
    if (dotted?.[1]) {
      const name = unquote(dotted[1]);
      const table = aliases(doc.getText()).get(name) ?? name;
      return [
        ...[...tables.values()]
          .filter((c) => c.schema === name)
          .map((c) => item(c.table, Kind.Class, c.schema)),
        ...columns.filter((c) => c.table === table).map((c) => item(c.column, Kind.Field, c.type)),
      ];
    }
    const seen = new Set<string>();
    return [
      ...KEYWORDS.map((keyword) => item(keyword, Kind.Keyword)),
      ...[...new Set(columns.map((c) => c.schema))].map((schema) =>
        item(schema, Kind.Module, 'schema'),
      ),
      ...[...tables.values()].map((c) => {
        const completion = item(c.table, Kind.Class, c.schema);
        if (c.schema !== 'public') completion.insertText = `${ident(c.schema)}.${ident(c.table)}`;
        return completion;
      }),
      ...columns
        .filter((c) => !seen.has(c.column) && seen.add(c.column))
        .map((c) => item(c.column, Kind.Field, `${c.table}.${c.column} ${c.type}`)),
    ];
  }

  private updateStatus(): void {
    const doc = vscode.window.activeTextEditor?.document;
    if (doc?.languageId !== 'sql') return this.status.hide();
    const target = this.target(doc);
    this.status.text = `$(database) ${target ? targetLabel(target) : 'Select Neon Database'}`;
    this.status.tooltip = target ? 'Neon database for this file. Click to change.' : undefined;
    this.status.show();
  }

  dispose(): void {
    for (const disposable of this.disposables) disposable.dispose();
  }
}

function aliases(text: string): Map<string, string> {
  const map = new Map<string, string>();
  const name = String.raw`(?:"(?:[^"]|"")+"|[\w$]+)`;
  const pattern = new RegExp(
    String.raw`\b(?:from|join|update|into)\s+(?:${name}\.)?(${name})(?:\s+(?:as\s+)?(${name}))?`,
    'gi',
  );
  for (const [, table = '', alias] of text.matchAll(pattern)) {
    if (
      alias &&
      !/^(where|join|on|left|right|inner|full|cross|natural|group|order|limit|set|using|values)$/i.test(
        alias,
      )
    ) {
      map.set(unquote(alias), unquote(table));
    }
  }
  return map;
}
