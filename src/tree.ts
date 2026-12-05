import * as vscode from 'vscode';
import type { Branch, Database, Endpoint, Organization, ProjectListItem, Role } from '@neon/sdk';
import type { Neon } from './api';
import * as catalog from './db/catalog';
import type { Connections, DatabaseTarget } from './db/connections';
import { isCancellation, isNotFound, userMessage } from './errors';

type ProjectRef = Pick<ProjectListItem, 'id' | 'name'>;
export type BranchNode = {
  kind: 'branch';
  project: ProjectRef;
  branch: Branch;
  compute?: Endpoint;
};
export type DatabaseNode = {
  kind: 'database';
  project: ProjectRef;
  branch: Branch;
  database: Database;
};
export type RoleNode = { kind: 'role'; project: ProjectRef; branch: Branch; role: Role };
export type SchemaNode = { kind: 'schema'; target: DatabaseTarget; schema: string };
export type GroupNode = {
  kind: 'group';
  id: string;
  label: string;
  group: string;
  parent: BranchNode | SchemaNode | ObjectNode;
  items: Node[];
};
export type ObjectNode = {
  kind: 'object';
  target: DatabaseTarget;
  schema: string;
  object: catalog.SchemaObject;
};
export type DetailNode = { kind: 'detail'; parent: ObjectNode; detail: catalog.TableDetail };
export type ProjectNode = { kind: 'project'; project: ProjectListItem };
type OrgNode = { kind: 'org'; org: Organization };
type MessageNode = { kind: 'message'; id: string; label: string; error?: boolean; retry?: Node };
export type Node =
  | OrgNode
  | ProjectNode
  | BranchNode
  | DatabaseNode
  | RoleNode
  | SchemaNode
  | GroupNode
  | ObjectNode
  | DetailNode
  | MessageNode;

const GROUPS: Record<catalog.ObjectKind, string> = {
  table: 'Tables',
  view: 'Views',
  function: 'Functions',
  sequence: 'Sequences',
};
const DETAIL_GROUPS: Record<'index' | 'constraint' | 'trigger' | 'policy', string> = {
  index: 'Indexes',
  constraint: 'Constraints',
  trigger: 'Triggers',
  policy: 'Policies',
};
const ICONS: Record<catalog.ObjectKind | catalog.DetailKind, string> = {
  table: 'table',
  view: 'eye',
  function: 'symbol-method',
  sequence: 'symbol-number',
  column: 'symbol-field',
  index: 'list-ordered',
  constraint: 'lock',
  trigger: 'zap',
  'trigger.disabled': 'circle-slash',
  policy: 'shield',
};

export const databaseTarget = ({ project, branch, database }: DatabaseNode): DatabaseTarget => ({
  projectId: project.id,
  branchId: branch.id,
  branchName: branch.name,
  database: database.name,
  role: database.owner_name,
});

export class ProjectsTree implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly projects = new Map<string, ProjectNode>();
  // Neon can list a deleted branch for a moment; hide it until the next full refresh.
  private readonly deleted = new Set<string>();

  constructor(
    private readonly neon: Neon,
    private readonly db: Connections,
    private readonly signedIn: () => boolean,
  ) {}

  refresh(node?: Node): void {
    if (!node) this.deleted.clear();
    this.changed.fire(node);
  }

  refreshProject(projectId: string): void {
    this.changed.fire(this.projects.get(projectId));
  }

  branchDeleted({ project, branch }: BranchNode): void {
    this.deleted.add(branch.id);
    this.refreshProject(project.id);
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (!this.signedIn()) return [];
    try {
      return await this.load(node);
    } catch (error) {
      if (isCancellation(error) || !this.signedIn()) return [];
      if (node?.kind === 'project' && isNotFound(error)) {
        this.refresh();
        return [];
      }
      const id = `${node ? key(node) : 'root'}/error`;
      return [{ kind: 'message', id, label: userMessage(error), error: true, retry: node }];
    }
  }

  private async load(node?: Node): Promise<Node[]> {
    if (!node) {
      const orgs = await this.neon.user.organizations();
      if (orgs.length > 1) return byName(orgs, (o) => o.name).map((org) => ({ kind: 'org', org }));
      return orgs[0] ? this.loadProjects(orgs[0]) : [];
    }
    switch (node.kind) {
      case 'org':
        return this.loadProjects(node.org);
      case 'project': {
        const projectId = node.project.id;
        const [branches, endpoints] = await Promise.all([
          this.neon.branches.list({ projectId }).all(),
          this.neon.postgres.endpoints.list({ projectId }),
        ]);
        return branches
          .filter((branch) => !this.deleted.has(branch.id))
          .toSorted((a, b) => Number(b.default) - Number(a.default) || a.name.localeCompare(b.name))
          .map((branch) => ({
            kind: 'branch',
            project: node.project,
            branch,
            compute: endpoints.find((e) => e.branch_id === branch.id && e.type === 'read_write'),
          }));
      }
      case 'branch': {
        const { project, branch } = node;
        const ids = { projectId: project.id, branchId: branch.id };
        const [databases, roles] = await Promise.all([
          this.neon.postgres.databases.list(ids),
          this.neon.postgres.roles.list(ids),
        ]);
        return [
          ...byName(databases, (d) => d.name).map((database): Node => ({
            kind: 'database',
            project,
            branch,
            database,
          })),
          {
            kind: 'group',
            id: `${key(node)}/roles`,
            label: 'Roles',
            group: 'roles',
            parent: node,
            items: byName(roles, (r) => r.name).map((role) => ({
              kind: 'role',
              project,
              branch,
              role,
            })),
          },
        ];
      }
      case 'database': {
        const target = databaseTarget(node);
        const names = await catalog.schemas(this.db, target);
        return names.map((schema) => ({ kind: 'schema', target, schema }));
      }
      case 'schema': {
        const { target, schema } = node;
        const objects = await catalog.objects(this.db, target, schema);
        return (Object.keys(GROUPS) as catalog.ObjectKind[]).map((kind) => ({
          kind: 'group',
          id: `${key(node)}/${kind}`,
          label: GROUPS[kind],
          group: kind,
          parent: node,
          items: objects
            .filter((object) => object.kind === kind)
            .map((object) => ({ kind: 'object', target, schema, object })),
        }));
      }
      case 'group':
        return node.items.length
          ? node.items
          : [{ kind: 'message', id: `${key(node)}/empty`, label: 'None' }];
      case 'object': {
        const { target, schema, object } = node;
        const details = await catalog.tableDetails(this.db, target, schema, object.name);
        const items = details.map((detail): DetailNode => ({
          kind: 'detail',
          parent: node,
          detail,
        }));
        // Tables always show every folder, so each one's menu can create the first item.
        const isTable = object.kind === 'table';
        const groups = Object.entries(DETAIL_GROUPS).flatMap(([kind, title]): Node[] => {
          const members = items.filter((item) => item.detail.kind.split('.')[0] === kind);
          const id = `${key(node)}/${kind}`;
          return members.length || isTable
            ? [{ kind: 'group', id, label: title, group: kind, parent: node, items: members }]
            : [];
        });
        return [...items.filter((item) => item.detail.kind === 'column'), ...groups];
      }
      default:
        return [];
    }
  }

  private async loadProjects(org: Organization): Promise<Node[]> {
    const projects = await this.neon.projects.list({ org_id: org.id }).all();
    if (!projects.length)
      return [{ kind: 'message', id: `org/${org.id}/empty`, label: 'No projects' }];
    return byName(projects, (p) => p.name).map((project) => {
      const node: ProjectNode = { kind: 'project', project };
      this.projects.set(project.id, node);
      return node;
    });
  }

  getTreeItem(node: Node): vscode.TreeItem {
    const item = new vscode.TreeItem(
      label(node),
      collapsible(node)
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None,
    );
    item.id = key(node);
    item.contextValue = node.kind;
    switch (node.kind) {
      case 'org':
        item.iconPath = new vscode.ThemeIcon('organization');
        break;
      case 'project':
        item.iconPath = new vscode.ThemeIcon('project');
        item.description = `${region(node.project.region_id)} · Postgres ${node.project.pg_version}`;
        item.tooltip = node.project.id;
        break;
      case 'branch': {
        const state = node.compute?.current_state;
        item.iconPath = new vscode.ThemeIcon(
          'git-branch',
          state === 'active' ? new vscode.ThemeColor('charts.green') : undefined,
        );
        item.description = [node.branch.default && 'default', state ?? 'no compute']
          .filter(Boolean)
          .join(' · ');
        item.tooltip = node.branch.id;
        if (node.branch.default) item.contextValue = 'branch.default';
        else if (!node.branch.parent_id) item.contextValue = 'branch.root';
        break;
      }
      case 'role':
        item.iconPath = new vscode.ThemeIcon(node.role.protected ? 'lock' : 'person');
        item.description = node.role.protected ? 'protected' : undefined;
        item.contextValue = node.role.protected ? 'role.protected' : 'role';
        break;
      case 'database':
        item.iconPath = new vscode.ThemeIcon('database');
        item.description = node.database.owner_name;
        break;
      case 'schema':
        item.iconPath = new vscode.ThemeIcon('symbol-namespace');
        break;
      case 'group':
        item.iconPath = new vscode.ThemeIcon('folder');
        item.description = node.items.length ? String(node.items.length) : undefined;
        item.contextValue = `group.${node.group}`;
        break;
      case 'object':
        item.iconPath = new vscode.ThemeIcon(ICONS[node.object.kind]);
        item.description = node.object.detail;
        item.contextValue =
          node.object.detail === 'materialized' ? 'view.materialized' : node.object.kind;
        item.tooltip = `${node.schema}.${node.object.name}`;
        break;
      case 'detail':
        item.iconPath = new vscode.ThemeIcon(node.detail.pk ? 'key' : ICONS[node.detail.kind]);
        item.description = node.detail.kind === 'column' ? node.detail.detail : undefined;
        item.tooltip = node.detail.detail;
        item.contextValue = detailContext(node);
        break;
      case 'message':
        item.iconPath = node.error
          ? new vscode.ThemeIcon('error', new vscode.ThemeColor('errorForeground'))
          : undefined;
        if (node.error) {
          item.tooltip = 'Click to retry';
          item.command = { title: 'Retry', command: 'neon.refresh', arguments: [node.retry] };
        }
        break;
    }
    return item;
  }

  dispose(): void {
    this.changed.dispose();
  }
}

function key(node: Node): string {
  switch (node.kind) {
    case 'org':
      return `org/${node.org.id}`;
    case 'project':
      return `project/${node.project.id}`;
    case 'branch':
      return `branch/${node.branch.id}`;
    case 'database':
      return `branch/${node.branch.id}/database/${node.database.name}`;
    case 'role':
      return `branch/${node.branch.id}/role/${node.role.name}`;
    case 'schema':
      return `branch/${node.target.branchId}/database/${node.target.database}/schema/${node.schema}`;
    case 'group':
    case 'message':
      return node.id;
    case 'object':
      return `${key({ kind: 'schema', target: node.target, schema: node.schema })}/${node.object.kind}/${node.object.name}`;
    case 'detail':
      return `${key(node.parent)}/${node.detail.kind}/${node.detail.name}`;
  }
}

function detailContext({ parent, detail }: DetailNode): string {
  if (detail.kind === 'column') return parent.object.kind === 'table' ? 'column' : 'column.view';
  if (detail.kind === 'constraint' && detail.detail.startsWith('FOREIGN KEY')) {
    return 'constraint.foreignKey';
  }
  return detail.kind;
}

function collapsible(node: Node): boolean {
  switch (node.kind) {
    case 'object':
      return node.object.kind === 'table' || node.object.kind === 'view';
    case 'detail':
    case 'role':
    case 'message':
      return false;
    default:
      return true;
  }
}

function label(node: Node): string {
  switch (node.kind) {
    case 'org':
      return node.org.name;
    case 'project':
      return node.project.name;
    case 'branch':
      return node.branch.name;
    case 'database':
      return node.database.name;
    case 'role':
      return node.role.name;
    case 'schema':
      return node.schema;
    case 'group':
      return node.label;
    case 'object':
      return node.object.name;
    case 'detail':
      return node.detail.name;
    case 'message':
      return node.label;
  }
}

function byName<T>(items: T[], name: (item: T) => string): T[] {
  return items.toSorted((a, b) => name(a).localeCompare(name(b)));
}

function region(regionId: string): string {
  const [provider = '', ...rest] = regionId.split('-');
  const name = provider === 'aws' ? 'AWS' : provider === 'azure' ? 'Azure' : provider;
  return rest.length ? `${name} ${rest.join('-')}` : regionId;
}
