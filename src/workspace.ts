import * as vscode from 'vscode';
import type { Neon } from './api';

const KEY = 'neon.workspaceBranch';
const CONNECTION_STRING = /postgres(?:ql)?:\/\/[^\s'"`]+/g;

export interface BranchRef {
  projectId: string;
  projectName: string;
  branchId: string;
  branchName: string;
}

interface Saved extends BranchRef {
  accountId: string;
  source: 'manual' | 'env';
}

export const branchLabel = (ref: BranchRef) => `${ref.projectName} / ${ref.branchName}`;
const same = (a?: BranchRef, b?: BranchRef) => !!a && !!b && a.branchId === b.branchId;

async function envEndpoints(): Promise<string[]> {
  const files = await vscode.workspace.findFiles('**/.env*', '**/node_modules/**', 50);
  const ids = new Set<string>();
  for (const file of files.toSorted((a, b) => a.path.localeCompare(b.path))) {
    const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(file));
    for (const [match] of text.matchAll(CONNECTION_STRING)) {
      const host = URL.canParse(match) ? new URL(match).hostname : '';
      const id = host.split('.')[0]?.replace(/-pooler$/, '');
      if (id?.startsWith('ep-')) ids.add(id);
    }
  }
  return [...ids];
}

async function detect(neon: Neon): Promise<BranchRef[]> {
  const ids = await envEndpoints();
  if (!ids.length) return [];
  const orgs = await neon.user.organizations();
  const projects = (
    await Promise.all(orgs.map((org) => neon.projects.list({ org_id: org.id }).all()))
  ).flat();
  const found = (
    await Promise.all(
      projects.map(async (project) =>
        (await neon.postgres.endpoints.list({ projectId: project.id }))
          .filter((endpoint) => ids.includes(endpoint.id))
          .map((endpoint) => ({ project, endpoint })),
      ),
    )
  ).flat();
  const refs = await Promise.all(
    found
      .toSorted((a, b) => ids.indexOf(a.endpoint.id) - ids.indexOf(b.endpoint.id))
      .map(async ({ project, endpoint }) => {
        const branch = await neon.branches.get({
          projectId: project.id,
          branchId: endpoint.branch_id,
        });
        return {
          projectId: project.id,
          projectName: project.name,
          branchId: branch.id,
          branchName: branch.name,
        };
      }),
  );
  return refs.filter((ref, i) => refs.findIndex((r) => same(r, ref)) === i);
}

export class WorkspaceBranch implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private found: BranchRef[] = [];
  private detecting = Promise.resolve();
  private queued?: Promise<void>;
  private pending = 0;
  private readonly disposables: vscode.Disposable[];

  constructor(
    private readonly state: vscode.Memento,
    private readonly neon: Neon,
    private readonly account: () => string | undefined,
  ) {
    const watcher = vscode.workspace.createFileSystemWatcher('**/.env*');
    const redetect = () => void this.detect();
    this.disposables = [
      this.changed,
      watcher,
      watcher.onDidCreate(redetect),
      watcher.onDidChange(redetect),
      watcher.onDidDelete(redetect),
      vscode.workspace.onDidChangeWorkspaceFolders(redetect),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('neon.detectFromEnv')) redetect();
      }),
    ];
  }

  private get saved(): Saved | undefined {
    const saved = this.state.get<Saved>(KEY);
    return saved && saved.accountId === this.account() ? saved : undefined;
  }

  get current(): BranchRef | undefined {
    return this.saved;
  }

  get source(): 'manual' | 'env' | undefined {
    return this.saved?.source;
  }

  get status(): 'detecting' | 'idle' {
    return this.pending > 0 ? 'detecting' : 'idle';
  }

  get fromEnv(): readonly BranchRef[] {
    return this.found;
  }

  async select(ref: BranchRef, source: 'manual' | 'env' = 'manual'): Promise<void> {
    const accountId = this.account();
    if (!accountId) return;
    const { projectId, projectName, branchId, branchName } = ref;
    await this.state.update(KEY, {
      accountId,
      source,
      projectId,
      projectName,
      branchId,
      branchName,
    } satisfies Saved);
    this.changed.fire();
  }

  async clear(): Promise<void> {
    await this.state.update(KEY, undefined);
    this.changed.fire();
  }

  detect(): Promise<void> {
    if (!this.account()) return this.detecting;
    if (this.queued) return this.queued;
    this.pending++;
    this.changed.fire();
    const scan = this.detecting.then(async () => {
      this.queued = undefined;
      try {
        await this.detectNow();
      } finally {
        this.pending--;
        this.changed.fire();
      }
    });
    this.queued = scan;
    this.detecting = scan;
    return scan;
  }

  private async detectNow(): Promise<void> {
    if (!this.account()) return;
    const enabled = vscode.workspace.getConfiguration('neon').get('detectFromEnv', true);
    const found = enabled ? await detect(this.neon).catch(() => undefined) : [];
    if (!found) return;
    this.found = found;
    if (this.source === 'manual') return;
    const [first] = this.found;
    if (first && !same(first, this.current)) await this.select(first, 'env');
    else if (!first && this.source === 'env') await this.clear();
  }

  dispose(): void {
    for (const disposable of this.disposables) disposable.dispose();
  }
}
