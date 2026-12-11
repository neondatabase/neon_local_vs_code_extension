import type { Connections, DatabaseTarget } from './connections';

const USER_SCHEMAS = `n.nspname NOT IN ('information_schema', 'pg_toast') AND n.nspname NOT LIKE 'pg\\_%'`;

export type ObjectKind = 'table' | 'view' | 'function' | 'sequence';
export interface SchemaObject {
  kind: ObjectKind;
  name: string;
  detail: string;
}

export type DetailKind =
  | 'column'
  | 'index'
  | 'constraint'
  | 'trigger'
  | 'trigger.disabled'
  | 'policy';
export interface TableDetail {
  kind: DetailKind;
  name: string;
  detail: string;
  pk: boolean;
}

export interface Column {
  name: string;
  type: string;
  nullable: boolean;
  hasDefault: boolean;
  pk: boolean;
  default: string | null;
  identity: boolean;
  generated: boolean;
}

export interface CatalogColumn {
  schema: string;
  table: string;
  column: string;
  type: string;
}

export async function schemas(db: Connections, target: DatabaseTarget): Promise<string[]> {
  const rows = await db.query<{ name: string }>(
    target,
    `SELECT n.nspname AS name FROM pg_namespace n WHERE ${USER_SCHEMAS}
     ORDER BY n.nspname = 'public' DESC, n.nspname`,
  );
  return rows.map((row) => row.name);
}

export function objects(
  db: Connections,
  target: DatabaseTarget,
  schema: string,
): Promise<SchemaObject[]> {
  return db.query<SchemaObject>(
    target,
    `SELECT CASE WHEN c.relkind IN ('v', 'm') THEN 'view'
                 WHEN c.relkind = 'S' THEN 'sequence' ELSE 'table' END AS kind,
            c.relname AS name,
            CASE c.relkind WHEN 'm' THEN 'materialized' WHEN 'p' THEN 'partitioned'
                           WHEN 'f' THEN 'foreign' ELSE '' END AS detail
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'f', 'v', 'm', 'S') AND NOT c.relispartition
       -- Skip objects owned by extensions (e) and identity columns' sequences (i).
       AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.objid = c.oid AND d.deptype IN ('e', 'i'))
     UNION ALL
     SELECT 'function', p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
            coalesce(pg_get_function_result(p.oid), 'procedure')
     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = $1 AND p.prokind IN ('f', 'p')
       AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
     ORDER BY name`,
    [schema],
  );
}

export function tableDetails(
  db: Connections,
  target: DatabaseTarget,
  schema: string,
  table: string,
): Promise<TableDetail[]> {
  return db.query<TableDetail>(
    target,
    `WITH t AS (SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = $1 AND c.relname = $2)
     SELECT 'column' AS kind, a.attname AS name,
            format_type(a.atttypid, a.atttypmod) || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END AS detail,
            EXISTS (SELECT FROM pg_index i WHERE i.indrelid = t.oid AND i.indisprimary
                    AND a.attnum = ANY (i.indkey)) AS pk, a.attnum AS position
     FROM t JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped
     UNION ALL
     SELECT 'index', c.relname, pg_get_indexdef(i.indexrelid), false, 0
     FROM t JOIN pg_index i ON i.indrelid = t.oid JOIN pg_class c ON c.oid = i.indexrelid
     UNION ALL
     SELECT 'constraint', co.conname, pg_get_constraintdef(co.oid), false, 0
     FROM t JOIN pg_constraint co ON co.conrelid = t.oid AND co.contype <> 'n' -- NOT NULL is on the column
     UNION ALL
     SELECT CASE WHEN tg.tgenabled = 'D' THEN 'trigger.disabled' ELSE 'trigger' END,
            tg.tgname, pg_get_triggerdef(tg.oid), false, 0
     FROM t JOIN pg_trigger tg ON tg.tgrelid = t.oid AND NOT tg.tgisinternal
     UNION ALL
     SELECT 'policy', po.polname,
            CASE po.polcmd WHEN 'r' THEN 'SELECT' WHEN 'a' THEN 'INSERT' WHEN 'w' THEN 'UPDATE'
                           WHEN 'd' THEN 'DELETE' ELSE 'ALL' END, false, 0
     FROM t JOIN pg_policy po ON po.polrelid = t.oid
     ORDER BY position, name`,
    [schema, table],
  );
}

export function columns(
  db: Connections,
  target: DatabaseTarget,
  schema: string,
  table: string,
): Promise<Column[]> {
  return db.query<Column>(
    target,
    `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
            NOT a.attnotnull AS nullable, a.atthasdef OR a.attidentity <> '' AS "hasDefault",
            coalesce(a.attnum = ANY (i.indkey), false) AS pk,
            CASE WHEN a.attgenerated = '' THEN pg_get_expr(d.adbin, d.adrelid) END AS default,
            a.attidentity <> '' AS identity,
            a.attidentity = 'a' OR a.attgenerated <> '' AS generated
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     LEFT JOIN pg_index i ON i.indrelid = c.oid AND i.indisprimary
     LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
     WHERE n.nspname = $1 AND c.relname = $2
     ORDER BY a.attnum`,
    [schema, table],
  );
}

export function catalog(db: Connections, target: DatabaseTarget): Promise<CatalogColumn[]> {
  return db.query<CatalogColumn>(
    target,
    `SELECT n.nspname AS schema, c.relname AS table, a.attname AS column,
            format_type(a.atttypid, a.atttypmod) AS type
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     WHERE c.relkind IN ('r', 'p', 'f', 'v', 'm') AND ${USER_SCHEMAS}
     ORDER BY 1, 2, a.attnum`,
  );
}

const first = async <T>(rows: Promise<T[]>) => (await rows)[0];

export async function roles(db: Connections, target: DatabaseTarget): Promise<string[]> {
  const rows = await db.query<{ name: string }>(
    target,
    `SELECT rolname AS name FROM pg_roles
     WHERE rolname !~ '^pg_' AND rolname NOT IN ('cloud_admin', 'neon_service', 'neon_superuser')
     ORDER BY 1`,
  );
  return rows.map((r) => r.name);
}

export interface RoleInfo {
  login: boolean;
  createdb: boolean;
  createrole: boolean;
  connectionLimit: string;
  memberOf: string[];
}

export function roleInfo(db: Connections, target: DatabaseTarget, role: string) {
  return first(
    db.query<RoleInfo>(
      target,
      `SELECT r.rolcanlogin AS login, r.rolcreatedb AS createdb, r.rolcreaterole AS createrole,
              r.rolconnlimit::text AS "connectionLimit",
              array(SELECT g.rolname::text FROM pg_auth_members m
                    JOIN pg_roles g ON g.oid = m.roleid
                    WHERE m.member = r.oid ORDER BY 1) AS "memberOf"
       FROM pg_roles r
       WHERE r.rolname = $1`,
      [role],
    ),
  );
}

export async function roleAdmins(
  db: Connections,
  target: DatabaseTarget,
  role: string,
): Promise<string[]> {
  const rows = await db.query<{ name: string }>(
    target,
    `SELECT a.rolname AS name FROM pg_auth_members m
     JOIN pg_roles a ON a.oid = m.member
     JOIN pg_roles r ON r.oid = m.roleid
     WHERE r.rolname = $1 AND m.admin_option AND a.rolcreaterole
     ORDER BY 1`,
    [role],
  );
  return rows.map((r) => r.name);
}

export const schemaOwner = async (db: Connections, target: DatabaseTarget, schema: string) =>
  (
    await first(
      db.query<{ owner: string }>(
        target,
        `SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = $1`,
        [schema],
      ),
    )
  )?.owner ?? '';

export async function tables(db: Connections, target: DatabaseTarget): Promise<[string, string][]> {
  const rows = await db.query<{ schema: string; name: string }>(
    target,
    `SELECT n.nspname AS schema, c.relname AS name
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND ${USER_SCHEMAS} ORDER BY 1, 2`,
  );
  return rows.map((r) => [r.schema, r.name]);
}

export async function triggerFunctions(
  db: Connections,
  target: DatabaseTarget,
): Promise<[string, string][]> {
  const rows = await db.query<{ schema: string; name: string }>(
    target,
    `SELECT n.nspname AS schema, p.proname AS name
     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE p.prorettype = 'trigger'::regtype AND ${USER_SCHEMAS} ORDER BY 1, 2`,
  );
  return rows.map((r) => [r.schema, r.name]);
}

export const viewDefinition = async (
  db: Connections,
  target: DatabaseTarget,
  schema: string,
  view: string,
) =>
  (
    await first(
      db.query<{ sql: string }>(
        target,
        `SELECT pg_get_viewdef(c.oid, true) AS sql
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relname = $2`,
        [schema, view],
      ),
    )
  )?.sql ?? '';

export const functionDefinition = async (
  db: Connections,
  target: DatabaseTarget,
  schema: string,
  signature: string,
) =>
  (
    await first(
      db.query<{ sql: string }>(
        target,
        `SELECT pg_get_functiondef(p.oid) AS sql
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = $1
           AND p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' = $2`,
        [schema, signature],
      ),
    )
  )?.sql ?? '';

export interface SequenceInfo {
  increment: string;
  start: string;
  min: string;
  max: string;
  cache: string;
  cycle: boolean;
  last: string | null;
}

export const sequenceInfo = (
  db: Connections,
  target: DatabaseTarget,
  schema: string,
  name: string,
) =>
  first(
    db.query<SequenceInfo>(
      target,
      `SELECT increment_by::text AS increment, start_value::text AS start,
              min_value::text AS min, max_value::text AS max, cache_size::text AS cache,
              cycle, last_value::text AS last
       FROM pg_sequences WHERE schemaname = $1 AND sequencename = $2`,
      [schema, name],
    ),
  );

export interface PolicyInfo {
  permissive: boolean;
  command: string;
  roles: string[];
  using: string | null;
  check: string | null;
}

export const policyInfo = (
  db: Connections,
  target: DatabaseTarget,
  schema: string,
  table: string,
  policy: string,
) =>
  first(
    db.query<PolicyInfo>(
      target,
      `SELECT permissive = 'PERMISSIVE' AS permissive, cmd AS command,
              roles::text[] AS roles, qual AS using, with_check AS check
       FROM pg_policies WHERE schemaname = $1 AND tablename = $2 AND policyname = $3`,
      [schema, table, policy],
    ),
  );

export const rlsEnabled = async (
  db: Connections,
  target: DatabaseTarget,
  schema: string,
  table: string,
) =>
  (
    await first(
      db.query<{ on: boolean }>(
        target,
        `SELECT c.relrowsecurity AS on FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relname = $2`,
        [schema, table],
      ),
    )
  )?.on ?? false;

export interface Grant {
  grantee: string;
  privilege: string;
  grantable: boolean;
}

export function grants(
  db: Connections,
  target: DatabaseTarget,
  kind: 'relation' | 'function' | 'schema' | 'database',
  schema: string,
  name: string,
): Promise<Grant[]> {
  const acl = {
    relation: `SELECT c.relacl FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = $1 AND c.relname = $2`,
    function: `SELECT p.proacl FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
               WHERE n.nspname = $1
                 AND p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' = $2`,
    schema: `SELECT nspacl FROM pg_namespace WHERE $1::text IS NOT NULL AND nspname = $2`,
    database: `SELECT datacl FROM pg_database WHERE $1::text IS NOT NULL AND datname = $2`,
  }[kind];
  return db.query<Grant>(
    target,
    `SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee,
            a.privilege_type AS privilege, a.is_grantable AS grantable
     FROM (${acl}) AS o(acl), aclexplode(o.acl) a
     ORDER BY 1, 2`,
    [schema, name],
  );
}

export interface ForeignKey {
  name: string;
  columns: string[];
  refSchema: string;
  refTable: string;
  refColumns: string[];
}

export function foreignKeys(
  db: Connections,
  target: DatabaseTarget,
  schema: string,
  table: string,
): Promise<ForeignKey[]> {
  return db.query<ForeignKey>(
    target,
    `SELECT co.conname AS name,
            array(SELECT attname::text FROM unnest(co.conkey) WITH ORDINALITY k(n, i)
                  JOIN pg_attribute ON attrelid = co.conrelid AND attnum = k.n ORDER BY k.i) AS columns,
            rn.nspname AS "refSchema", rc.relname AS "refTable",
            array(SELECT attname::text FROM unnest(co.confkey) WITH ORDINALITY k(n, i)
                  JOIN pg_attribute ON attrelid = co.confrelid AND attnum = k.n ORDER BY k.i) AS "refColumns"
     FROM pg_constraint co
     JOIN pg_class c ON c.oid = co.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_class rc ON rc.oid = co.confrelid JOIN pg_namespace rn ON rn.oid = rc.relnamespace
     WHERE co.contype = 'f' AND n.nspname = $1 AND c.relname = $2
     ORDER BY 1`,
    [schema, table],
  );
}
