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
import { emptyView, Grid, kindOf, likePattern, validView } from './grid';
import type { Statement } from './sql';
import type {
  FromWebview,
  GridView,
  QueryError,
  ResultSet,
  Row,
  TableData,
  TableState,
  ToWebview,
  Value,
} from './webview/protocol';

const MAX_ROWS = 1000;
const UNDEFINED_FUNCTION = '42883';
const BACKSLASH = "E'\\\\'";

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

interface ShownSet {
  result: pg.QueryResult;
  kept: Statement['kept'];
  grid: Grid;
}

type Shown =
  | {
      status: 'message';
      message: Extract<ToWebview, { type: 'idle' | 'error' | 'cancelled' }>;
      lastGrids: Grid[];
    }
  | {
      status: 'running';
      message: Extract<ToWebview, { type: 'running' }>;
      lastGrids: Grid[];
      cancel: () => void;
    }
  | { status: 'results'; message: Extract<ToWebview, { type: 'results' }>; sets: ShownSet[] };

const sameColumns = (a: string[], b: string[]) =>
  a.length === b.length && a.every((name, i) => name === b[i]);

export class ResultsView implements vscode.WebviewViewProvider {
  static readonly id = 'neon.results';
  private view?: vscode.WebviewView;
  private shown: Shown = { status: 'message', message: { type: 'idle' }, lastGrids: [] };
  private run = 0;

  constructor(private readonly extensionUri: vscode.Uri) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = webviewOptions(this.extensionUri);
    view.webview.html = html(view.webview, this.extensionUri, 'results');
    view.webview.onDidReceiveMessage((message: FromWebview) => {
      if (message.type === 'ready') void view.webview.postMessage(this.shown.message);
      if (message.type === 'cancel' && this.shown.status === 'running') this.shown.cancel();
      if (message.type === 'export') void this.export(message.set, message.format);
      if (message.type === 'filter') {
        this.changeView(message.run, message.set, { filter: message.filter });
      }
      if (message.type === 'sort')
        this.changeView(message.run, message.set, { sort: message.sort });
      if (message.type === 'columns') void this.pickColumns(message.run, message.set);
    });
    view.onDidDispose(() => (this.view = undefined));
  }

  running(title: string, cancel: () => void): number {
    this.show({
      status: 'running',
      message: { type: 'running', title },
      lastGrids: this.lastGrids(),
      cancel,
    });
    return ++this.run;
  }

  failed(run: number, title: string, error: unknown, notices: string[] = []): void {
    if (run !== this.run) return;
    this.show({
      status: 'message',
      message: { type: 'error', title, error: queryError(error), notices },
      lastGrids: this.lastGrids(),
    });
  }

  cancelled(run: number, title: string): void {
    if (run !== this.run) return;
    this.show({
      status: 'message',
      message: { type: 'cancelled', title },
      lastGrids: this.lastGrids(),
    });
  }

  succeeded(
    run: number,
    title: string,
    durationMs: number,
    results: Statement[],
    notices: string[] = [],
  ): void {
    if (run !== this.run) return;
    const lastGrids = this.lastGrids();
    const shown = results.map(({ result, kept }, i): ShownSet => {
      const columns = result.fields.map((field) => field.name);
      const last = lastGrids[i];
      const view = last && sameColumns(last.columns, columns) ? last.view : emptyView();
      const kinds = result.fields.map((field) => kindOf(field.dataTypeID));
      return { result, kept, grid: new Grid(columns, result.rows, kinds, view) };
    });
    const sets = shown.map((set) => this.resultSet(set));
    this.show({
      status: 'results',
      message: { type: 'results', run, title, durationMs, sets, notices },
      sets: shown,
    });
  }

  clear(): void {
    this.run++;
    this.show({ status: 'message', message: { type: 'idle' }, lastGrids: this.lastGrids() });
  }

  private lastGrids(): Grid[] {
    return this.shown.status === 'results'
      ? this.shown.sets.map((set) => set.grid)
      : this.shown.lastGrids;
  }

  private shownSet(index: number | undefined, run = this.run): ShownSet | undefined {
    if (this.shown.status !== 'results' || this.shown.message.run !== run || index === undefined) {
      return undefined;
    }
    return this.shown.sets[index];
  }

  private resultSet({ result, kept, grid }: ShownSet): ResultSet {
    const shown = grid.apply();
    return {
      command: result.command ?? '',
      rowCount: result.rowCount,
      kept,
      columns: grid.columns,
      numeric: result.fields.map((field) => /decimal|float/.test(kindOf(field.dataTypeID))),
      rows: shown.slice(0, MAX_ROWS).map((row) => grid.rows[row]!),
      total: grid.rows.length,
      matched: shown.length,
      view: grid.view,
    };
  }

  private changeView(
    run: number | undefined,
    index: number | undefined,
    change: Partial<GridView>,
  ): void {
    const shown = this.shownSet(index, run);
    if (!shown || index === undefined || this.shown.status !== 'results') return;
    shown.grid.view = validView({ ...shown.grid.view, ...change }, shown.grid.columns.length);
    const set = this.resultSet(shown);
    const { message } = this.shown;
    this.shown = { ...this.shown, message: { ...message, sets: message.sets.with(index, set) } };
    void this.view?.webview.postMessage({ type: 'resultSet', run: this.run, index, set });
  }

  private async pickColumns(run: number | undefined, index: number | undefined): Promise<void> {
    const shown = this.shownSet(index, run);
    if (!shown?.grid.columns.length) return;
    const { grid } = shown;
    const hidden = await pickVisible(
      grid.columns.map((name, i) => ({
        name,
        detail:
          grid.columns.indexOf(name) !== grid.columns.lastIndexOf(name) ? `column ${i + 1}` : '',
      })),
      grid.view.hidden,
    );
    if (hidden && this.shownSet(index, run) === shown) this.changeView(run, index, { hidden });
  }

  private show(shown: Shown): void {
    this.shown = shown;
    const { message } = shown;
    if (this.view) {
      void this.view.webview.postMessage(message);
      if (message.type !== 'idle') this.view.show(true);
    } else if (message.type !== 'idle') {
      void vscode.commands.executeCommand(`${ResultsView.id}.focus`, { preserveFocus: true });
    }
  }

  private async export(index: number, format: 'csv' | 'json'): Promise<void> {
    const shown = this.shownSet(index);
    if (!shown) return;
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.joinPath(
        vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(homedir()),
        `results.${format}`,
      ),
      filters: format === 'csv' ? { CSV: ['csv'] } : { JSON: ['json'] },
    });
    if (!uri) return;
    try {
      const count = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: `Exporting ${format.toUpperCase()}…` },
        () => writeExport(uri, format, shown),
      );
      const which = shown.kept === 'first' ? ' (only the first rows were kept)' : '';
      vscode.window.setStatusBarMessage(`$(check) Exported ${count} rows${which}`, 3000);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(`Couldn’t export the results. ${reason}`);
    }
  }
}

async function writeExport(
  uri: vscode.Uri,
  format: 'csv' | 'json',
  { grid, result }: ShownSet,
): Promise<number> {
  const columns = grid.visible;
  const names = columns.map((c) => grid.columns[c]!);
  const rows = grid.apply().map((r) => columns.map((c) => grid.rows[r]![c] ?? null));
  const text =
    format === 'csv'
      ? [names, ...rows].map((row) => row.map(csvField).join(',')).join('\r\n')
      : JSON.stringify(
          rows.map((row) =>
            Object.fromEntries(
              names.map((name, i) => [
                name,
                jsonValue(row[i] ?? null, result.fields[columns[i]!]!.dataTypeID),
              ]),
            ),
          ),
          null,
          2,
        );
  await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(text));
  return rows.length;
}

async function pickVisible(
  columns: { name: string; detail: string }[],
  hidden: number[],
): Promise<number[] | undefined> {
  const items = columns.map((column, index) => ({
    label: column.name,
    description: column.detail,
    picked: !hidden.includes(index),
    index,
  }));
  const picked = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    title: 'Columns',
    placeHolder: 'Choose the columns to show',
    matchOnDescription: true,
  });
  if (!picked) return undefined;
  if (!picked.length) {
    void vscode.window.showWarningMessage('Choose at least one column to show.');
    return undefined;
  }
  const shown = new Set(picked.map((item) => item.index));
  const next = items.flatMap((item) => (shown.has(item.index) ? [] : [item.index]));
  return next.length === hidden.length && next.every((i) => hidden.includes(i)) ? undefined : next;
}

interface NamedView {
  sort?: { column: string; desc: boolean };
  filter: string;
  hidden: Set<string>;
}

const sameSet = <T>(a: Set<T>, b: Set<T>) => a.size === b.size && [...a].every((x) => b.has(x));

class StaleRowError extends NeonError {
  constructor() {
    super('That row was changed or deleted since it was loaded.');
  }
}

const { BOOL, JSON: JSON_TYPE, JSONB, INT2, INT4, FLOAT4, FLOAT8 } = pg.types.builtins;
const JSON_NUMBERS = new Set<number>([INT2, INT4, FLOAT4, FLOAT8]);

function jsonValue(value: Value, type: number): unknown {
  if (value === null) return null;
  if (type === BOOL) return value === 't';
  if (type === JSON_TYPE || type === JSONB) return JSON.parse(value);
  if (JSON_NUMBERS.has(type) && Number.isFinite(Number(value))) return Number(value);
  return value;
}

function csvField(value: Value): string {
  if (value === null) return '';
  if (value === '') return '""';
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

export class TableDataPanel {
  private static readonly open = new Map<string, TableDataPanel>();
  private page = 0;
  private pageSize = 100;
  private columns: catalog.Column[] = [];
  private state: TableState = { status: 'loading', activity: 'Loading rows…' };
  private loads = 0;
  private named: NamedView = { filter: '', hidden: new Set() };
  private readonly sortAsText = new Set<string>();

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
      { ...webviewOptions(extensionUri), retainContextWhenHidden: true },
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
        const first = this.page * this.pageSize + 1;
        return this.load(`Loading rows ${first}–${first + this.pageSize - 1}…`);
      case 'filter':
        return this.setView({ ...this.view, filter: message.filter });
      case 'sort':
        return this.setView({ ...this.view, sort: message.sort });
      case 'columns': {
        if (!this.columns.length) return;
        const columns = this.columns;
        const hidden = await pickVisible(
          columns.map((c) => ({ name: c.name, detail: c.type })),
          this.view.hidden,
        );
        if (!hidden) return;
        const names = new Set(hidden.map((i) => columns[i]!.name));
        const view = this.view;
        return this.setView({
          ...view,
          hidden: this.columns.flatMap((c, i) => (names.has(c.name) ? [i] : [])),
        });
      }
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
          `Delete the row where ${Object.entries(message.key)
            .map(([name, value]) => `${name} = ${value ?? 'NULL'}`)
            .join(', ')} from ${this.object.name}?`,
          { modal: true, detail: 'This cannot be undone.' },
          'Delete Row',
        );
        if (!confirmed) return;
        let notice: QueryError | undefined;
        this.loads++;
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
    return this.state.data;
  }

  private get view(): GridView {
    const { sort, filter, hidden } = this.named;
    const column = sort ? this.columns.findIndex((c) => c.name === sort.column) : -1;
    return {
      filter,
      hidden: this.columns.flatMap((c, i) => (hidden.has(c.name) ? [i] : [])),
      ...(sort && column >= 0 && { sort: { column, desc: sort.desc } }),
    };
  }

  private async setView(next: GridView): Promise<void> {
    const view = validView(next, this.columns.length);
    const column = view.sort && this.columns[view.sort.column];
    const before = this.named;
    const after: NamedView = {
      filter: view.filter,
      hidden: new Set(view.hidden.map((i) => this.columns[i]!.name)),
      ...(column && { sort: { column: column.name, desc: view.sort!.desc } }),
    };
    this.named = after;
    const sorted =
      after.sort?.column !== before.sort?.column || after.sort?.desc !== before.sort?.desc;
    const filtered =
      after.filter !== before.filter || (!!after.filter && !sameSet(after.hidden, before.hidden));
    if (sorted || filtered) {
      this.page = 0;
      return this.load(filtered ? 'Filtering…' : 'Sorting…');
    }
    await this.set(this.state);
  }

  private async set(state: TableState): Promise<void> {
    this.state = state;
    await this.post({ type: 'table', title: this.title, view: this.view, ...state });
  }

  private async load(activity: string, notice?: QueryError): Promise<void> {
    const load = ++this.loads;
    await this.set({ status: 'loading', activity, data: this.data });
    let next: TableState;
    try {
      this.columns = await catalog.columns(this.db, this.target, this.schema, this.object.name);
      this.forgetMissingColumns();
      let rows: Value[][];
      try {
        rows = await this.fetch();
      } catch (error) {
        const column = this.named.sort?.column;
        if (
          !(error instanceof pg.DatabaseError && error.code === UNDEFINED_FUNCTION) ||
          column === undefined ||
          this.sortAsText.has(column)
        ) {
          throw error;
        }
        this.sortAsText.add(column);
        rows = await this.fetch();
      }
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
      next = { status: 'failed', error: queryError(error), data: this.data };
    }
    if (load === this.loads) await this.set(next);
  }

  private forgetMissingColumns(): void {
    const names = new Set(this.columns.map((c) => c.name));
    const { sort, filter } = this.named;
    const hidden = new Set([...this.named.hidden].filter((name) => names.has(name)));
    this.named = {
      filter,
      hidden: hidden.size >= names.size ? new Set() : hidden,
      ...(sort && names.has(sort.column) && { sort }),
    };
  }

  private fetch(): Promise<Value[][]> {
    const values: unknown[] = [this.pageSize + 1, this.page * this.pageSize];
    let where = '';
    const { sort, filter, hidden } = this.named;
    if (filter) {
      const visible = this.columns.filter((c) => !hidden.has(c.name));
      const matches = visible.map(
        (c) => `${quoteIdent(c.name)}::text ILIKE $3 ESCAPE ${BACKSLASH}`,
      );
      if (matches.length) values.push(likePattern(filter));
      where = ` WHERE ${matches.join(' OR ') || 'false'}`;
    }
    const terms: string[] = [];
    if (sort) {
      const column = quoteIdent(sort.column);
      const expression = this.sortAsText.has(sort.column) ? `${column}::text` : column;
      terms.push(`${expression} ${sort.desc ? 'DESC' : 'ASC'}`);
    }
    const keys = this.columns.filter((column) => column.pk);
    for (const key of keys) {
      if (key.name !== sort?.column) terms.push(quoteIdent(key.name));
    }
    if (sort && !keys.length) {
      const physical = this.object.kind === 'table' && this.object.detail !== 'foreign';
      terms.push(
        ...(physical || this.object.detail === 'materialized'
          ? ['tableoid', 'ctid']
          : this.columns.map((column) => `${quoteIdent(column.name)}::text`)),
      );
    }
    const order = terms.length ? ` ORDER BY ${terms.join(', ')}` : '';
    return this.db.session(this.target, async (client) => {
      const result = await client.query({
        text: `SELECT * FROM ${this.table}${where}${order} LIMIT $1 OFFSET $2`,
        values,
        rowMode: 'array',
        types: rawText,
      });
      return result.rows as Value[][];
    });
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
    return Object.entries(row).filter(([name]) =>
      this.columns.some((c) => c.name === name && !c.generated),
    );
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
