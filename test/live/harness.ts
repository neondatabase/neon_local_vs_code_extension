import * as assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { createNeonClient, type Branch } from '@neon/sdk';
import pg from 'pg';
import type { FromWebview, ToWebview } from '../../src/webview/protocol';

const extension = vscode.extensions.getExtension('databricks.neon-local-connect')!;
const envFile = join(extension.extensionPath, '.env.test');
if (existsSync(envFile)) process.loadEnvFile(envFile);
const apiKey = process.env.NEON_E2E_API_KEY ?? '';
const projectId = process.env.NEON_E2E_PROJECT_ID ?? '';
export const live = !!apiKey && !!projectId;
export const prefix = `e2e-${Date.now().toString(36)}`;

const realFetch = globalThis.fetch;
export const admin = createNeonClient({
  apiKey: () => apiKey,
  throwOnError: true,
  fetch: realFetch,
});
export const neonApiKey = () => apiKey;

export type Node = { kind: string } & Record<string, any>;
type Answer = (...args: any[]) => unknown;
type Queue = 'input' | 'pick' | 'message' | 'open' | 'save';
export interface Message {
  kind: 'info' | 'warning' | 'error';
  text: string;
  items: string[];
}

const allowedBranches = new Map<string, Promise<boolean>>();
const branchAllowed = (id: string | null | undefined) => {
  if (!id) return Promise.resolve(false);
  let allowed = allowedBranches.get(id);
  if (!allowed) {
    allowed = admin.branches
      .get({ projectId, branchId: id })
      .then((b) => b.name.startsWith(prefix) && !b.default)
      .catch(() => false);
    allowedBranches.set(id, allowed);
  }
  return allowed;
};
const endpointAllowed = async (host: string) => {
  const id = host.split('.')[0]!.replace(/-pooler$/, '');
  const endpoints = await admin.postgres.endpoints.list({ projectId });
  return branchAllowed(endpoints.find((e) => e.id === id)?.branch_id);
};

async function violation(request: Request): Promise<string | undefined> {
  const url = new URL(request.url);
  if (url.hostname.endsWith('.neon.tech') && url.pathname === '/sql') {
    const target = request.headers.get('Neon-Connection-String');
    const host = target ? new URL(target).hostname : 'an unknown host';
    return target && (await endpointAllowed(host)) ? undefined : `SQL over HTTP to ${host}`;
  }
  if (url.origin !== 'https://console.neon.tech' || !url.pathname.startsWith('/api/v2/')) {
    return undefined;
  }
  const path = url.pathname.slice('/api/v2'.length);
  const [, collection, project, kind, branch] = path.split('/');
  const own = collection === 'projects' && project === projectId;
  if (request.method === 'GET') {
    if (path.endsWith('/connection_uri')) {
      return own && (await branchAllowed(url.searchParams.get('branch_id')))
        ? undefined
        : `connection string for ${path}?${url.searchParams}`;
    }
    if (path.endsWith('/reveal_password')) {
      return own && kind === 'branches' && (await branchAllowed(branch)) ? undefined : path;
    }
    return undefined;
  }
  if (own && kind === 'branches' && branch && (await branchAllowed(branch))) return undefined;
  if (own && kind === 'branches' && !branch && request.method === 'POST') {
    const body = (await request.json()) as { branch?: { name?: string; parent_id?: string } };
    if (body.branch?.name?.startsWith(prefix) && (await branchAllowed(body.branch.parent_id))) {
      return undefined;
    }
  }
  return `${request.method} ${path}`;
}

export type WebviewClient = 'scripted' | 'loaded';

export class FakeWebview {
  readonly messages: ToWebview[] = [];
  readonly received: FromWebview[] = [];
  private readonly listeners: ((message: FromWebview) => unknown)[] = [];
  private shownHtml = '';
  private shownOptions: vscode.WebviewOptions = {};

  constructor(
    private readonly real?: vscode.Webview,
    private readonly client: WebviewClient = 'scripted',
  ) {
    if (client === 'loaded') {
      assert.ok(real, 'A loaded client needs a real webview');
      real.onDidReceiveMessage((message: FromWebview) => {
        this.received.push(message);
        void this.send(message);
      });
    }
  }

  get html() {
    return this.shownHtml;
  }

  set html(value: string) {
    this.shownHtml = value;
    if (this.client === 'loaded') this.real!.html = value;
  }

  get options() {
    return this.shownOptions;
  }

  set options(value: vscode.WebviewOptions) {
    this.shownOptions = value;
    if (this.client === 'loaded') this.real!.options = value;
  }

  get cspSource() {
    return this.real?.cspSource ?? 'vscode-webview:';
  }

  asWebviewUri(uri: vscode.Uri) {
    return this.real?.asWebviewUri(uri) ?? uri;
  }

  onDidReceiveMessage = (listener: (message: FromWebview) => unknown) => {
    this.listeners.push(listener);
    return new vscode.Disposable(() => this.listeners.splice(this.listeners.indexOf(listener), 1));
  };

  async postMessage(message: ToWebview) {
    this.messages.push(message);
    return this.client === 'loaded' ? this.real!.postMessage(message) : true;
  }

  async send(message: FromWebview) {
    await Promise.all(this.listeners.map((listener) => listener(message)));
  }

  last<T extends ToWebview['type']>(type: T): Extract<ToWebview, { type: T }> {
    const found = this.messages.findLast((m) => m.type === type);
    assert.ok(found, `The webview got no ${type} message`);
    return found as Extract<ToWebview, { type: T }>;
  }
}

export interface Panel {
  viewType: string;
  title: string;
  webview: FakeWebview;
  disposed: boolean;
}

class Ui {
  private readonly queues: Record<Queue, Answer[]> = {
    input: [],
    pick: [],
    message: [],
    open: [],
    save: [],
  };
  private readonly progress = new Set<vscode.CancellationTokenSource>();
  unexpected: string[] = [];
  messages: Message[] = [];
  status: string[] = [];
  clipboard: string[] = [];
  external: string[] = [];
  terminals: vscode.TerminalOptions[] = [];
  commands: unknown[][] = [];
  panels: Panel[] = [];
  blocked: string[] = [];
  browser: (url: string) => boolean | Promise<boolean> = () => true;
  failing = new Set<string>();
  appName?: string;
  webviewClient: WebviewClient = 'scripted';

  input(value: string | undefined, invalid: Record<string, string> = {}) {
    this.queues.input.push(async (options?: vscode.InputBoxOptions) => {
      for (const [text, message] of Object.entries(invalid)) {
        assert.equal(await options?.validateInput?.(text), message, `Validating “${text}”`);
      }
      if (value !== undefined) assert.ok(!(await options?.validateInput?.(value)), value);
      return value;
    });
  }

  pick(...labels: (string | undefined)[]) {
    for (const label of labels) {
      this.queues.pick.push((items: vscode.QuickPickItem[]) => {
        if (label === undefined) return undefined;
        const item = items.find((i) => i.label === label);
        assert.ok(item, `No “${label}” among ${items.map((i) => i.label).join(', ')}`);
        return item;
      });
    }
  }

  pickMany(labels: string[] | undefined) {
    this.queues.pick.push((items: vscode.QuickPickItem[]) =>
      labels?.map((label) => {
        const item = items.find((i) => i.label === label);
        assert.ok(item, `No “${label}” among ${items.map((i) => i.label).join(', ')}`);
        return item;
      }),
    );
  }

  pickWith(answer: (items: vscode.QuickPickItem[]) => unknown) {
    this.queues.pick.push(answer);
  }

  answer(...buttons: (string | undefined)[]) {
    for (const button of buttons) {
      this.queues.message.push((items: string[]) => {
        if (button !== undefined) assert.ok(items.includes(button), `No “${button}” in ${items}`);
        return button;
      });
    }
  }

  openFile(uri: vscode.Uri | undefined) {
    this.queues.open.push(() => uri && [uri]);
  }

  saveFile(uri: vscode.Uri | undefined) {
    this.queues.save.push(() => uri);
  }

  next(queue: Queue, what: string | undefined): Answer | undefined {
    const answer = this.queues[queue].shift();
    if (!answer) this.unexpected.push(`${queue}: ${what}`);
    return answer;
  }

  track(source: vscode.CancellationTokenSource) {
    this.progress.add(source);
    return () => this.progress.delete(source);
  }

  cancel() {
    for (const source of this.progress) source.cancel();
  }

  error(pattern: RegExp) {
    const index = this.messages.findIndex((m) => m.kind === 'error' && pattern.test(m.text));
    assert.ok(index >= 0, `No error matching ${pattern} in ${JSON.stringify(this.messages)}`);
    return this.messages.splice(index, 1)[0]!.text;
  }

  said(pattern: RegExp) {
    const found = this.messages.find((m) => m.kind !== 'error' && pattern.test(m.text));
    assert.ok(found, `No message matching ${pattern} in ${JSON.stringify(this.messages)}`);
    return found;
  }

  panel(viewType: string) {
    const panel = this.panels.findLast((p) => p.viewType === viewType && !p.disposed);
    assert.ok(panel, `No open ${viewType} panel`);
    return panel;
  }

  verify() {
    assert.deepEqual(this.blocked, [], 'Requests blocked by the e2e guard');
    assert.deepEqual(this.unexpected, [], 'Prompts nobody answered');
    const unused = Object.entries(this.queues).filter(([, queue]) => queue.length);
    assert.deepEqual(
      unused.map(([name]) => name),
      [],
      'Answers nobody asked for',
    );
    const errors = this.messages.filter((m) => m.kind === 'error').map((m) => m.text);
    assert.deepEqual(errors, [], 'Errors shown');
  }

  reset() {
    for (const queue of Object.values(this.queues)) queue.length = 0;
    this.unexpected = [];
    this.messages = [];
    this.status = [];
    this.clipboard = [];
    this.external = [];
    this.terminals = [];
    this.commands = [];
    this.blocked = [];
    this.browser = () => true;
    this.failing.clear();
    this.appName = undefined;
    this.webviewClient = 'scripted';
  }
}

export const ui = new Ui();
const captured: {
  tree?: vscode.TreeDataProvider<Node>;
  results?: vscode.WebviewViewProvider;
  resultsView?: vscode.WebviewView;
  status: { item: vscode.StatusBarItem; visible: boolean }[];
} = { status: [] };

const INTERCEPTED = new Set([
  'workbench.mcp.listServer',
  'workbench.action.chat.open',
  'workbench.action.openSettings',
  'aichat.newchataction',
  'editor.action.clipboardPasteAction',
]);

const message =
  (kind: Message['kind']) =>
  async (text: string, ...rest: any[]) => {
    const options = typeof rest[0] === 'object' ? rest.shift() : undefined;
    ui.messages.push({ kind, text, items: rest });
    if (!rest.length && !options?.modal) return undefined;
    return ui.next('message', text)?.(rest);
  };

function install() {
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const blocked = await violation(request.clone());
    if (!blocked) return realFetch(request);
    ui.blocked.push(blocked);
    return Response.json({ message: `Blocked by the e2e guard: ${blocked}` }, { status: 403 });
  };

  const { window, env, commands } = vscode;
  const w = window as any;
  w.showInputBox = async (options?: vscode.InputBoxOptions) =>
    ui.next('input', options?.title)?.(options);
  w.showQuickPick = async (items: any, options?: vscode.QuickPickOptions) => {
    const list = [...(await items)];
    return ui.next('pick', options?.title ?? options?.placeHolder)?.(list, options);
  };
  w.showInformationMessage = message('info');
  w.showWarningMessage = message('warning');
  w.showErrorMessage = message('error');
  w.showOpenDialog = async (options?: vscode.OpenDialogOptions) =>
    ui.next('open', options?.title)?.(options);
  w.showSaveDialog = async (options?: vscode.SaveDialogOptions) =>
    ui.next('save', options?.defaultUri?.path)?.(options);
  w.setStatusBarMessage = (text: string) => {
    ui.status.push(text);
    return new vscode.Disposable(() => undefined);
  };
  const withProgress = window.withProgress;
  w.withProgress = (options: vscode.ProgressOptions, task: any) =>
    withProgress(options, async (progress, token) => {
      const source = new vscode.CancellationTokenSource();
      token.onCancellationRequested(() => source.cancel());
      const untrack = ui.track(source);
      try {
        return await task(progress, source.token);
      } finally {
        untrack();
      }
    });
  w.createTerminal = (options: vscode.TerminalOptions) => {
    ui.terminals.push(options);
    return { show() {}, dispose() {} };
  };

  const createTreeView = window.createTreeView;
  w.createTreeView = (id: string, options: vscode.TreeViewOptions<Node>) => {
    if (id === 'neon.branch') captured.tree = options.treeDataProvider;
    return createTreeView(id, options);
  };
  const registerWebviewViewProvider = window.registerWebviewViewProvider;
  w.registerWebviewViewProvider = (id: string, provider: vscode.WebviewViewProvider) => {
    if (id !== 'neon.results') return registerWebviewViewProvider(id, provider);
    captured.results = provider;
    return registerWebviewViewProvider(id, {
      resolveWebviewView(view) {
        captured.resultsView = view;
      },
    });
  };
  const createStatusBarItem = window.createStatusBarItem;
  w.createStatusBarItem = (...args: any[]) => {
    const item = (createStatusBarItem as any)(...args) as vscode.StatusBarItem;
    const shown = { item, visible: false };
    const { show, hide } = item;
    item.show = () => ((shown.visible = true), show.call(item));
    item.hide = () => ((shown.visible = false), hide.call(item));
    captured.status.push(shown);
    return item;
  };
  const createWebviewPanel = window.createWebviewPanel;
  w.createWebviewPanel = (viewType: string, title: string, ...rest: any[]) => {
    const panel = (createWebviewPanel as any)(viewType, title, ...rest) as vscode.WebviewPanel;
    const record: Panel = {
      viewType,
      title,
      webview: new FakeWebview(panel.webview, ui.webviewClient),
      disposed: false,
    };
    panel.onDidDispose(() => (record.disposed = true));
    ui.panels.push(record);
    return new Proxy(panel, {
      get: (target, key) => {
        if (key === 'webview') return record.webview;
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };

  const e = env as any;
  Object.defineProperty(env, 'clipboard', {
    configurable: true,
    value: {
      readText: async () => ui.clipboard.at(-1) ?? '',
      writeText: async (text: string) => void ui.clipboard.push(text),
    },
  });
  e.openExternal = async (uri: vscode.Uri) => {
    ui.external.push(uri.toString(true));
    return ui.browser(uri.toString(true));
  };
  const appName = env.appName;
  Object.defineProperty(env, 'appName', { configurable: true, get: () => ui.appName ?? appName });
  const executeCommand = commands.executeCommand;
  (commands as any).executeCommand = async (id: string, ...args: unknown[]) => {
    if (!INTERCEPTED.has(id)) return executeCommand(id, ...args);
    ui.commands.push([id, ...args]);
    if (ui.failing.has(id)) throw new Error(`${id} is not available`);
    return undefined;
  };
}

export const tree = () => {
  assert.ok(captured.tree, 'The Neon branch tree was not captured before activation');
  return captured.tree;
};
export const children = async (node?: Node) => (await tree().getChildren(node)) ?? [];
export const item = async (node: Node) => tree().getTreeItem(node);
export const label = async (node: Node) => {
  const value = (await item(node)).label;
  return typeof value === 'string' ? value : (value?.label ?? '');
};
export async function find(...path: string[]): Promise<Node> {
  let node: Node | undefined;
  for (const name of path) {
    const nodes = await children(node);
    const labels = await Promise.all(nodes.map(label));
    node = nodes[labels.indexOf(name)];
    assert.ok(node, `No “${name}” in the tree, only ${labels.join(', ')}`);
  }
  return node!;
}
export const statusTexts = () => captured.status.filter((s) => s.visible).map((s) => s.item.text);

export async function loadedResultsView() {
  await run('neon.results.focus');
  const real = await waitFor(() => captured.resultsView, 'the Query Results view to open');
  return resultsView(new FakeWebview(real.webview, 'loaded'));
}

export function resultsView(webview = new FakeWebview()) {
  assert.ok(captured.results, 'The results view was not captured before activation');
  const disposed = new vscode.EventEmitter<void>();
  const view = {
    webview,
    visible: true,
    show() {},
    onDidDispose: disposed.event,
    onDidChangeVisibility: new vscode.EventEmitter<void>().event,
  } as unknown as vscode.WebviewView;
  void captured.results.resolveWebviewView(
    view,
    { state: undefined },
    new vscode.CancellationTokenSource().token,
  );
  return { webview, dispose: () => disposed.fire() };
}

export const run = (id: string, ...args: unknown[]) =>
  vscode.commands.executeCommand<unknown>(id, ...args);

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor<T>(check: () => T | Promise<T>, what: string, timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) assert.fail(`Timed out waiting for ${what}`);
    await sleep(200);
  }
}

export interface Setup {
  project: { id: string; name: string };
  branch: Branch;
  database: string;
  role: string;
  host: string;
}

let pool: pg.Pool | undefined;
let ready: Promise<Setup> | undefined;
let signedIn = false;

async function deleteBranches(keep: (b: Branch) => boolean) {
  let doomed = (await admin.branches.list({ projectId }).all()).filter(
    (b) => b.name.startsWith('e2e-') && !b.default && !keep(b),
  );
  while (doomed.length) {
    const leaves = doomed.filter((b) => !doomed.some((c) => c.parent_id === b.id));
    if (!leaves.length) break;
    await Promise.all(
      leaves.map((b) =>
        admin.branches
          .delete({ projectId, branchId: b.id }, { waitForReadiness: true })
          .catch(() => undefined),
      ),
    );
    doomed = doomed.filter((b) => !leaves.includes(b));
  }
}

async function create(): Promise<Setup> {
  const stale = Date.now() - 2 * 60 * 60_000;
  await deleteBranches((b) => Date.parse(b.created_at) > stale);
  for (const key of await admin.apiKeys.list()) {
    if (key.name.startsWith('e2e-') && Date.parse(key.created_at) < stale) {
      await admin.apiKeys.revoke({ keyId: key.id }).catch(() => undefined);
    }
  }
  const project = await admin.projects.get({ projectId });
  const parent = (await admin.branches.list({ projectId }).all()).find((b) => b.default)!;
  const branch = await admin.branches.create(
    { projectId, name: prefix, parent_id: parent.id, compute: { minCu: 0.25, maxCu: 0.25 } },
    { waitForReadiness: true },
  );
  const [database] = await admin.postgres.databases.list({ projectId, branchId: branch.id });
  assert.ok(database, `${parent.name} has no database to test with`);
  const connectionString = await admin.postgres.connectionString({
    projectId,
    branchId: branch.id,
    databaseName: database.name,
    roleName: database.owner_name,
    pooled: false,
  });
  pool = new pg.Pool({ connectionString, max: 2 });
  pool.on('error', () => undefined);
  return {
    project: { id: project.id, name: project.name },
    branch,
    database: database.name,
    role: database.owner_name,
    host: new URL(connectionString).hostname,
  };
}

export const setup = () => (ready ??= create());

export async function sql<R extends pg.QueryResultRow = Record<string, any>>(
  text: string,
  values?: unknown[],
) {
  await setup();
  return (await pool!.query<R>(text, values)).rows;
}

export async function signIn() {
  ui.input(apiKey);
  await run('neon.signInWithApiKey');
  signedIn = true;
}

export async function signOut() {
  await run('neon.signOut');
  signedIn = false;
}

export async function useBranch(name = prefix) {
  const { project } = await setup();
  ui.pick(project.name, name);
  await run('neon.switchBranch');
}

export const workspaceFile = (name: string) =>
  vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0]!.uri, name);

export function liveSuite(name: string, body: () => void) {
  (live ? suite : suite.skip)(name, function () {
    this.timeout(240_000);
    suiteSetup(async () => {
      await setup();
      if (!signedIn) await signIn();
      await useBranch();
      ui.verify();
      ui.reset();
    });
    body();
  });
}

export function liveTest(name: string, body: () => Promise<void>) {
  test(name, async () => {
    ui.reset();
    try {
      await body();
      ui.verify();
    } finally {
      ui.reset();
    }
  });
}

if (live) {
  install();
  suiteTeardown(async function () {
    this.timeout(300_000);
    if (!ready) return;
    await run('neon.signOut');
    await pool?.end();
    for (const name of ['.env', 'query.sql']) {
      await vscode.workspace.fs.delete(workspaceFile(name)).then(undefined, () => undefined);
    }
    await deleteBranches((b) => !b.name.startsWith(prefix));
  });
}

export async function closeEditors() {
  for (let i = 0; i < 50 && vscode.window.tabGroups.all.some((g) => g.tabs.length); i++) {
    await run('workbench.action.revertAndCloseActiveEditor');
  }
}

export async function writeWorkspaceFile(name: string, text: string) {
  await vscode.workspace.fs.writeFile(workspaceFile(name), new TextEncoder().encode(text));
}

export const config = (section: string, key: string, value: unknown) =>
  vscode.workspace.getConfiguration(section).update(key, value, vscode.ConfigurationTarget.Global);

export const adminBranch = async (name: string, parent: string) =>
  admin.branches.create(
    {
      projectId: (await setup()).project.id,
      name,
      parent_id: parent,
      compute: { minCu: 0.25, maxCu: 0.25 },
    },
    { waitForReadiness: true },
  );
