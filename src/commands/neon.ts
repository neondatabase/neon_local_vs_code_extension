import * as vscode from 'vscode';
import type { Branch, Role } from '@neon/sdk';
import pg from 'pg';
import { loading, type Context } from '../context';
import * as catalog from '../db/catalog';
import { quoteIdent, type DatabaseTarget } from '../db/connections';
import { alterRole } from '../ddl';
import { flag, list, text } from '../form';
import { NeonError } from '../errors';
import type { BranchNode, DatabaseNode, GroupNode, RoleNode } from '../tree';

const INSUFFICIENT_PRIVILEGE = '42501';
const RESERVED_DATABASES = new Set(['postgres', 'template0', 'template1']);
const RESERVED_ROLES = new Set([
  'neon_superuser',
  'cloud_admin',
  'zenith_admin',
  'public',
  'none',
  'web_access',
  'token_roles',
]);

const progress = <T>(title: string, task: () => Promise<T>) =>
  vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, task);

const nameError = (value: string, reserved: (name: string) => boolean) => {
  const name = value.trim();
  if (!name) return 'Enter a name.';
  if (new TextEncoder().encode(name).length > 63) return 'Names can be at most 63 bytes.';
  if (reserved(name)) return `“${name}” is reserved by Neon. Choose another name.`;
  return undefined;
};

export async function branchTarget(
  ctx: Context,
  { project, branch }: { project: { id: string }; branch: Branch },
): Promise<DatabaseTarget> {
  const [database] = await ctx.neon.postgres.databases.list({
    projectId: project.id,
    branchId: branch.id,
  });
  if (!database) throw new NeonError(`${branch.name} has no databases. Create one first.`);
  return {
    projectId: project.id,
    branchId: branch.id,
    branchName: branch.name,
    database: database.name,
    role: database.owner_name,
  };
}

async function offerPassword(
  ctx: Context,
  node: RoleNode | BranchNode,
  role: Role,
  message: string,
) {
  const password =
    role.password ??
    (await loading(`Loading the password for ${role.name}…`, () =>
      ctx.neon.postgres.roles.password({
        projectId: node.project.id,
        branchId: node.branch.id,
        roleName: role.name,
      }),
    ));
  const copy = await vscode.window.showInformationMessage(message, 'Copy Password');
  if (copy) {
    await vscode.env.clipboard.writeText(password);
    vscode.window.setStatusBarMessage(`$(check) Copied the password for ${role.name}`, 3000);
  }
}

export function registerNeonCommands(ctx: Context): void {
  const { neon, tree, command } = ctx;

  command('neon.resetFromParent', async (node?: BranchNode) => {
    const { project, branch } = node?.kind === 'branch' ? node : await tree.branch();
    const branches = await loading(`Loading ${branch.name}…`, () =>
      neon.branches.list({ projectId: project.id }).all(),
    );
    const parent = branches.find((b) => b.id === branch.parent_id);
    const children = branches.filter((b) => b.parent_id === branch.id);
    const detail = [
      `Every database on ${branch.name} will be replaced with the current schema and data of ${parent?.name ?? 'its parent'}. Changes made on ${branch.name} will be lost.`,
      'Open connections are interrupted for a moment. Connection strings stay the same.',
      children.length &&
        `${branch.name} has child branches, so Neon keeps its current state as a backup branch, and the children move there.`,
    ]
      .filter(Boolean)
      .join('\n\n');
    const choice = await vscode.window.showWarningMessage(
      `Reset “${branch.name}” from ${parent?.name ?? 'its parent'}?`,
      { modal: true, detail },
      ...(children.length ? [] : ['Reset']),
      'Reset and Keep a Backup…',
    );
    if (!choice) return;
    let preserveUnderName: string | undefined;
    if (choice !== 'Reset') {
      const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
      preserveUnderName = await vscode.window.showInputBox({
        title: 'Name the backup branch',
        prompt: `${branch.name} as it is now will be kept under this name.`,
        value: `${branch.name}-backup-${stamp}`,
        validateInput: (v) => nameError(v, () => branches.some((b) => b.name === v.trim())),
      });
      if (!preserveUnderName) return;
    }
    await progress(`Resetting ${branch.name}…`, () =>
      neon.branches.resetFromParent({
        projectId: project.id,
        branchId: branch.id,
        preserveUnderName: preserveUnderName?.trim(),
      }),
    );
    await ctx.db.close(branch.id);
    ctx.changed();
    tree.refresh();
    vscode.window.setStatusBarMessage(`$(check) Reset ${branch.name} from its parent`, 4000);
  });

  command('neon.createDatabase', async (from?: BranchNode) => {
    const node = from?.kind === 'branch' ? from : await tree.branch();
    const { project, branch } = node;
    const ids = { projectId: project.id, branchId: branch.id };
    const existing = await loading(`Loading ${branch.name}…`, () =>
      neon.postgres.databases.list(ids),
    );
    const name = await vscode.window.showInputBox({
      title: `Create a database on ${branch.name}`,
      placeHolder: 'Database name',
      validateInput: (v) =>
        nameError(v, (n) => RESERVED_DATABASES.has(n) || existing.some((d) => d.name === n)),
    });
    if (!name) return;
    const roles = await loading(`Loading ${branch.name}…`, () => neon.postgres.roles.list(ids));
    const owner =
      roles.length === 1
        ? roles[0]
        : (
            await vscode.window.showQuickPick(
              roles.map((role) => ({ label: role.name, role })),
              {
                title: `Owner of ${name.trim()}`,
                placeHolder: 'The role that will own the database',
              },
            )
          )?.role;
    if (!owner) return;
    await progress(`Creating ${name.trim()}…`, () =>
      neon.postgres.databases.create({ ...ids, name: name.trim(), owner_name: owner.name }),
    );
    tree.refresh();
    vscode.window.setStatusBarMessage(`$(check) Created database ${name.trim()}`, 4000);
  });

  command('neon.deleteDatabase', async (node: DatabaseNode) => {
    const { project, branch, database } = node;
    const confirmed = await vscode.window.showWarningMessage(
      `Delete database “${database.name}” from ${branch.name}?`,
      {
        modal: true,
        detail: 'Every schema, table, and row in it is deleted permanently. Roles are kept.',
      },
      'Delete Database',
    );
    if (!confirmed) return;
    await ctx.db.close(branch.id, database.name);
    await progress(`Deleting ${database.name}…`, () =>
      neon.postgres.databases.delete({
        projectId: project.id,
        branchId: branch.id,
        databaseName: database.name,
      }),
    );
    tree.refresh();
  });

  command('neon.createRole', async (from?: BranchNode | GroupNode) => {
    const node =
      from?.kind === 'group' && from.parent.kind === 'branch'
        ? from.parent
        : from?.kind === 'branch'
          ? from
          : await tree.branch();
    const { project, branch } = node;
    const ids = { projectId: project.id, branchId: branch.id };
    const [roles, databases] = await loading(`Loading ${branch.name}…`, () =>
      Promise.all([neon.postgres.roles.list(ids), neon.postgres.databases.list(ids)]),
    );
    const name = (
      await vscode.window.showInputBox({
        title: `Create a role on ${branch.name}`,
        placeHolder: 'Role name',
        validateInput: (v) =>
          nameError(
            v,
            (n) => n.startsWith('pg_') || RESERVED_ROLES.has(n) || roles.some((r) => r.name === n),
          ),
      })
    )?.trim();
    if (!name) return;
    const access = await vscode.window.showQuickPick(
      [
        {
          label: 'Admin',
          description: 'neon_superuser',
          detail: 'Can create databases and roles, and use every database on the branch.',
          value: 'admin' as const,
        },
        {
          label: 'Read and write',
          detail: 'Can read and change data in the schemas you choose, in one database.',
          value: 'read_write' as const,
        },
        {
          label: 'Read only',
          detail: 'Can read data in the schemas you choose, in one database.',
          value: 'read_only' as const,
        },
      ],
      { title: `Access for ${name}` },
    );
    if (!access) return;
    let role: Role;
    if (access.value === 'admin') {
      role = await progress(`Creating ${name}…`, () =>
        neon.postgres.roles.create({ ...ids, name }),
      );
    } else {
      const database =
        databases.length === 1
          ? databases[0]
          : (
              await vscode.window.showQuickPick(
                databases.map((d) => ({ label: d.name, database: d })),
                { title: `Database ${name} can use` },
              )
            )?.database;
      if (!database) return;
      const target = {
        ...ids,
        branchName: branch.name,
        database: database.name,
        role: database.owner_name,
      };
      const available = await progress('Loading schemas…', () => catalog.schemas(ctx.db, target));
      const schemas = await vscode.window.showQuickPick(
        available.map((schema) => ({ label: schema, picked: schema === 'public' })),
        { title: `Schemas ${name} can use in ${database.name}`, canPickMany: true },
      );
      if (!schemas?.length) return;
      role = await progress(`Creating ${name}…`, () =>
        neon.postgres.roles.create({
          ...ids,
          name,
          access: access.value,
          databaseName: database.name,
          schemas: schemas.map((s) => s.label),
        }),
      );
    }
    tree.refresh();
    await offerPassword(
      ctx,
      node,
      role,
      `Created role ${name}. You can copy its password now or later.`,
    );
  });

  command('neon.deleteRole', async ({ project, branch, role }: RoleNode) => {
    const confirmed = await vscode.window.showWarningMessage(
      `Delete role “${role.name}” from ${branch.name}?`,
      {
        modal: true,
        detail:
          'Apps that connect as this role will stop working. A role that owns a database can’t be deleted until the database is deleted or given another owner.',
      },
      'Delete Role',
    );
    if (!confirmed) return;
    await progress(`Deleting ${role.name}…`, () =>
      neon.postgres.roles.delete({
        projectId: project.id,
        branchId: branch.id,
        roleName: role.name,
      }),
    );
    tree.refresh();
  });

  command('neon.copyRolePassword', async (node: RoleNode) => {
    const password = await loading(`Loading the password for ${node.role.name}…`, () =>
      neon.postgres.roles.password({
        projectId: node.project.id,
        branchId: node.branch.id,
        roleName: node.role.name,
      }),
    );
    if (!password) throw new NeonError(`${node.role.name} has no password to copy.`);
    await vscode.env.clipboard.writeText(password);
    vscode.window.setStatusBarMessage(`$(check) Copied the password for ${node.role.name}`, 3000);
  });

  command('neon.resetRolePassword', async (node: RoleNode) => {
    const { project, branch, role } = node;
    const confirmed = await vscode.window.showWarningMessage(
      `Reset the password for “${role.name}”?`,
      {
        modal: true,
        detail:
          'Neon generates a new password. The current one stops working right away, so update any app that uses it.',
      },
      'Reset Password',
    );
    if (!confirmed) return;
    const updated = await progress(`Resetting the password for ${role.name}…`, () =>
      neon.postgres.roles.resetPassword({
        projectId: project.id,
        branchId: branch.id,
        roleName: role.name,
      }),
    );
    await ctx.db.close(branch.id);
    await offerPassword(ctx, node, updated, `Reset the password for ${role.name}.`);
  });

  command('neon.changeRolePassword', async (node: RoleNode) => {
    const { branch, role } = node;
    const password = await vscode.window.showInputBox({
      title: `New password for ${role.name}`,
      password: true,
      prompt: 'Use at least 12 characters with a mix of letters, numbers, and symbols.',
      validateInput: (v) => (v.length < 12 ? 'Use at least 12 characters.' : undefined),
    });
    if (!password) return;
    const again = await vscode.window.showInputBox({
      title: `Confirm the password for ${role.name}`,
      password: true,
      validateInput: (v) => (v !== password ? 'The passwords don’t match.' : undefined),
    });
    if (again !== password) return;
    // Neon accepts only plaintext passwords; it hashes them itself.
    const alter = `ALTER ROLE ${quoteIdent(role.name)} WITH PASSWORD ${pg.escapeLiteral(password)}`;
    await loading(`Changing the password for ${role.name}…`, async () => {
      const target = await branchTarget(ctx, node);
      await ctx.db.query(target, alter).catch((error: unknown) => {
        if (!(error instanceof pg.DatabaseError && error.code === INSUFFICIENT_PRIVILEGE))
          throw error;
        return ctx.db.query({ ...target, role: role.name }, alter);
      });
    });
    await ctx.db.close(branch.id);
    vscode.window.setStatusBarMessage(`$(check) Changed the password for ${role.name}`, 4000);
  });

  command('neon.editRole', async (node: RoleNode) => {
    const { role } = node;
    const [owner, [info, all, admins, managed]] = await loading(
      `Loading ${role.name}…`,
      async () => {
        const target = await branchTarget(ctx, node);
        return [
          target,
          await Promise.all([
            catalog.roleInfo(ctx.db, target, role.name),
            catalog.roles(ctx.db, target),
            catalog.roleAdmins(ctx.db, target, role.name),
            ctx.neon.postgres.roles.list({ projectId: node.project.id, branchId: node.branch.id }),
          ]),
        ] as const;
      },
    );
    const admin = admins.find((name) => managed.some((r) => r.name === name));
    const target = admin ? { ...owner, role: admin } : owner;
    if (!info) throw new NeonError(`Role ${role.name} no longer exists.`);
    const groups = ['neon_superuser', ...all.filter((r) => r !== role.name)];
    ctx.forms.show({
      title: `Edit Role ${role.name}`,
      description: `Changes apply to every database on ${node.branch.name}.`,
      target,
      fields: [
        { kind: 'text', name: 'name', label: 'Name', required: true },
        { kind: 'checkbox', name: 'login', label: 'Can log in' },
        { kind: 'checkbox', name: 'createdb', label: 'Can create databases' },
        { kind: 'checkbox', name: 'createrole', label: 'Can create roles' },
        {
          kind: 'number',
          name: 'connectionLimit',
          label: 'Connection limit',
          help: '-1 means no limit.',
        },
        {
          kind: 'multi',
          name: 'memberOf',
          label: 'Member of',
          help: 'The role gets the privileges of every role it’s a member of.',
          options: groups.map((g) => ({ value: g, label: g })),
        },
      ],
      values: { name: role.name, ...info },
      submitLabel: 'Save',
      sql: (v) =>
        alterRole(
          role.name,
          {
            name: text(v, 'name'),
            login: flag(v, 'login'),
            createdb: flag(v, 'createdb'),
            createrole: flag(v, 'createrole'),
            connectionLimit: text(v, 'connectionLimit'),
            memberOf: list(v, 'memberOf'),
          },
          info,
        ),
      done: () => `Updated role ${role.name}`,
    });
  });
}
