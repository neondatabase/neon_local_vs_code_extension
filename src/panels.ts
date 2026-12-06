import * as vscode from 'vscode';
import { homedir } from 'node:os';
import pg from 'pg';
import * as catalog from './db/catalog';
import {
  qualified,
  quoteIdent,
  rawText,
  targetLabel,
  type Connections,
  type DatabaseTarget,
} from './db/connections';
import { NeonError } from './errors';
import type {
  FromWebview,
  QueryError,
  ResultSet,
  Row,
  TableData,
  TableState,
  ToWebview,
  Value,
} from './webview/protocol';

const MAX_ROWS = 1000;

export function html(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
  view: 'results' | 'table' | 'form',
) {
  const nonce = crypto.randomUUID().replaceAll('-', '');
  const asset = (name: string) =>
    webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist', 'webview', name));
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `font-src ${webview.cspSource}`,
    `script-src 'nonce-${nonce}'`,
  ].join('; ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<link rel="stylesheet" id="vscode-codicon-stylesheet" href="${asset('main.css')}">
</head>
<body data-view="${view}"><script type="module" nonce="${nonce}" src="${asset('main.js')}"></script></body>
</html>`;
}

export const webviewOptions = (extensionUri: vscode.Uri): vscode.WebviewOptions => ({
  enableScripts: true,
  localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist', 'webview')],
});

export function queryError(error: unknown): QueryError {
  if (error instanceof pg.DatabaseError) {
    return { message: error.message, detail: error.detail, hint: error.hint };
  }
  return { message: error instanceof Error ? error.message : String(error) };
}

export class ResultsView implements vscode.WebviewViewProvider {
  static readonly id = 'neon.results';
  private view?: vscode.WebviewView;
  private state: ToWebview = { type: 'idle' };
  private results: pg.QueryResult[] = [];
  private run = 0;

  constructor(private readonly extensionUri: vscode.Uri) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = webviewOptions(this.extensionUri);
    view.webview.html = html(view.webview, this.extensionUri, 'results');
    view.webview.onDidReceiveMessage((message: FromWebview) => {
      if (message.type === 'ready') void view.webview.postMessage(this.state);
      if (message.type === 'export') void this.export(message.set, message.format);
    });
    view.onDidDispose(() => (this.view = undefined));
  }

  running(title: string): number {
    this.results = [];
    this.show({ type: 'running', title });
    return ++this.run;
  }

  failed(run: number, title: string, error: unknown): void {
    if (run === this.run) this.show({ type: 'error', title, error: queryError(error) });
  }

  cancelled(run: number, title: string): void {
    if (run === this.run) this.show({ type: 'cancelled', title });
  }

  succeeded(run: number, title: string, durationMs: number, results: pg.QueryResult[]): void {
    if (run !== this.run) return;
    this.results = results;
    const sets = results.map((result): ResultSet => ({
      command: result.command ?? '',
      rowCount: result.rowCount,
      columns: result.fields.map((field) => field.name),
      rows: result.rows.slice(0, MAX_ROWS) as Value[][],
      hiddenRows: Math.max(0, result.rows.length - MAX_ROWS),
    }));
    this.show({ type: 'results', title, durationMs, sets });
  }

  clear(): void {
    this.run++;
    this.results = [];
    this.show({ type: 'idle' });
  }

  private show(state: ToWebview): void {
    this.state = state;
    if (this.view) {
      void this.view.webview.postMessage(state);
      if (state.type !== 'idle') this.view.show(true);
    } else if (state.type !== 'idle') {
      void vscode.commands.executeCommand(`${ResultsView.id}.focus`, { preserveFocus: true });
    }
  }

  private async export(index: number, format: 'csv' | 'json'): Promise<void> {
    const result = this.results[index];
    if (!result) return;
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.joinPath(
        vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(homedir()),
        `results.${format}`,
      ),
      filters: format === 'csv' ? { CSV: ['csv'] } : { JSON: ['json'] },
    });
    if (!uri) return;
    const names = result.fields.map((field) => field.name);
    const rows = result.rows as Value[][];
    const text =
      format === 'csv'
        ? [names, ...rows].map((row) => row.map(csvField).join(',')).join('\r\n')
        : JSON.stringify(
            rows.map((row) => Object.fromEntries(names.map((name, i) => [name, row[i]]))),
            null,
            2,
          );
    await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(text));
    vscode.window.setStatusBarMessage(`$(check) Exported ${rows.length} rows`, 3000);
  }
}

class StaleRowError extends NeonError {
  constructor() {
    super('That row was changed or deleted since it was loaded.');
  }
}

function csvField(value: Value): string {
  if (value === null) return '';
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

export class TableDataPanel {
  private static readonly open = new Map<string, TableDataPanel>();
  private page = 0;
  private pageSize = 100;
  private columns: catalog.Column[] = [];
  private state: TableState = { status: 'loading', activity: 'Loading rows…' };
  private loads = 0;

  static show(
    extensionUri: vscode.Uri,
    db: Connections,
    target: DatabaseTarget,
    schema: string,
    object: catalog.SchemaObject,
  ): void {
    const id = `${target.branchId}/${target.database}/${schema}/${object.name}`;
    const existing = TableDataPanel.open.get(id);
    if (existing) return existing.panel.reveal();
    const panel = vscode.window.createWebviewPanel(
      'neon.tableData',
      object.name,
      vscode.ViewColumn.Active,
      webviewOptions(extensionUri),
    );
    panel.webview.html = html(panel.webview, extensionUri, 'table');
    TableDataPanel.open.set(id, new TableDataPanel(panel, db, target, schema, object));
    panel.onDidDispose(() => TableDataPanel.open.delete(id));
  }

  static closeAll(): void {
    for (const table of TableDataPanel.open.values()) table.panel.dispose();
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly db: Connections,
    private readonly target: DatabaseTarget,
    private readonly schema: string,
    private readonly object: catalog.SchemaObject,
  ) {
    panel.webview.onDidReceiveMessage((message: FromWebview) => this.handle(message));
  }

  private get table() {
    return qualified(this.schema, this.object.name);
  }

  private get title() {
    return `${targetLabel(this.target)} / ${this.schema}.${this.object.name}`;
  }

  private async handle(message: FromWebview): Promise<void> {
    switch (message.type) {
      case 'ready':
        if (this.loads === 0) return this.load('Loading rows…');
        return this.set(this.state);
      case 'refresh':
        return this.load('Refreshing…');
      case 'page':
        this.page = Math.max(0, message.page);
        this.pageSize = message.pageSize;
        return this.load(`Loading rows ${this.page * this.pageSize + 1}–…`);
      case 'insert':
      case 'update':
        try {
          await this.edit(
            ...(message.type === 'insert'
              ? this.insert(message.values)
              : this.update(message.key, message.values)),
          );
        } catch (error) {
          await this.post({ type: 'saveFailed', error: queryError(error) });
          if (error instanceof StaleRowError) await this.load('Refreshing…');
          return;
        }
        await this.post({ type: 'saved' });
        return this.load('Refreshing…');
      case 'delete': {
        const confirmed = await vscode.window.showWarningMessage(
          `Delete this row from ${this.object.name}?`,
          { modal: true, detail: 'This cannot be undone.' },
          'Delete Row',
        );
        if (!confirmed) return;
        let notice: QueryError | undefined;
        await this.set({ status: 'loading', activity: 'Deleting row…', data: this.data });
        try {
          await this.edit(...this.delete(message.key));
        } catch (error) {
          notice = queryError(error);
        }
        return this.load('Refreshing…', notice);
      }
      default:
        return undefined;
    }
  }

  private get data(): TableData | undefined {
    return this.state.status === 'failed' ? undefined : this.state.data;
  }

  private async set(state: TableState): Promise<void> {
    this.state = state;
    await this.post({ type: 'table', title: this.title, ...state });
  }

  private async load(activity: string, notice?: QueryError): Promise<void> {
    const load = ++this.loads;
    await this.set({ status: 'loading', activity, data: this.data });
    let next: TableState;
    try {
      this.columns = await catalog.columns(this.db, this.target, this.schema, this.object.name);
      const keys = this.columns.filter((column) => column.pk);
      const order = keys.length
        ? ` ORDER BY ${keys.map((c) => quoteIdent(c.name)).join(', ')}`
        : '';
      const rows = await this.db.session(this.target, async (client) => {
        const result = await client.query({
          text: `SELECT * FROM ${this.table}${order} LIMIT $1 OFFSET $2`,
          values: [this.pageSize + 1, this.page * this.pageSize],
          rowMode: 'array',
          types: rawText,
        });
        return result.rows as Value[][];
      });
      next = {
        status: 'ready',
        notice,
        data: {
          columns: this.columns,
          rows: rows.slice(0, this.pageSize),
          page: this.page,
          pageSize: this.pageSize,
          hasMore: rows.length > this.pageSize,
          readOnly: this.readOnly(),
        },
      };
    } catch (error) {
      next = { status: 'failed', error: queryError(error) };
    }
    if (load === this.loads) await this.set(next);
  }

  private readOnly(): string | undefined {
    if (this.object.kind === 'view') return 'Views are read-only.';
    if (this.object.detail === 'foreign') return 'Foreign tables are read-only here.';
    if (!this.columns.some((column) => column.pk)) {
      return 'This table has no primary key, so its rows can’t be edited here.';
    }
    return undefined;
  }

  private post(message: ToWebview) {
    return this.panel.webview.postMessage(message);
  }

  private known(row: Row): [string, Value][] {
    return Object.entries(row).filter(([name]) => this.columns.some((c) => c.name === name));
  }

  private where(key: Row, offset: number): [string, Value[]] {
    const pks = this.columns.filter((column) => column.pk);
    if (!pks.length || pks.some((c) => !(c.name in key)))
      throw new NeonError('Missing primary key.');
    const clause = pks.map((c, i) => `${quoteIdent(c.name)} = $${offset + i + 1}`).join(' AND ');
    return [clause, pks.map((c) => key[c.name] ?? null)];
  }

  private insert(values: Row): [string, Value[]] {
    const entries = this.known(values);
    if (!entries.length) return [`INSERT INTO ${this.table} DEFAULT VALUES`, []];
    const names = entries.map(([name]) => quoteIdent(name)).join(', ');
    const params = entries.map((_, i) => `$${i + 1}`).join(', ');
    return [`INSERT INTO ${this.table} (${names}) VALUES (${params})`, entries.map(([, v]) => v)];
  }

  private update(key: Row, values: Row): [string, Value[]] {
    const entries = this.known(values);
    if (!entries.length) throw new NeonError('Nothing to save.');
    const set = entries.map(([name], i) => `${quoteIdent(name)} = $${i + 1}`).join(', ');
    const [where, keyValues] = this.where(key, entries.length);
    return [
      `UPDATE ${this.table} SET ${set} WHERE ${where}`,
      [...entries.map(([, v]) => v), ...keyValues],
    ];
  }

  private delete(key: Row): [string, Value[]] {
    const [where, values] = this.where(key, 0);
    return [`DELETE FROM ${this.table} WHERE ${where}`, values];
  }

  private async edit(text: string, values: Value[]): Promise<void> {
    const readOnly = this.readOnly();
    if (readOnly) throw new NeonError(readOnly);
    const { rowCount } = await this.db.session(this.target, (client) => client.query(text, values));
    if (rowCount === 0) throw new StaleRowError();
  }
}
