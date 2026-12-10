import * as net from 'node:net';
import * as vscode from 'vscode';
import pg from 'pg';
import type { Neon } from '../api';

export interface DatabaseTarget {
  projectId: string;
  branchId: string;
  branchName: string;
  database: string;
  role: string;
}

export const targetLabel = (target: DatabaseTarget) => `${target.branchName} / ${target.database}`;
const key = (target: DatabaseTarget) => `${target.branchId}/${target.database}/${target.role}`;

export const rawText = {
  getTypeParser: () => (value: string) => value,
} as unknown as pg.CustomTypesConfig;

export class Connections implements vscode.Disposable {
  private readonly pools = new Map<string, Promise<pg.Pool>>();

  constructor(private readonly neon: Neon) {}

  private pool(target: DatabaseTarget): Promise<pg.Pool> {
    const id = key(target);
    let pool = this.pools.get(id);
    if (!pool) {
      pool = this.neon.postgres
        .connectionString({
          projectId: target.projectId,
          branchId: target.branchId,
          databaseName: target.database,
          roleName: target.role,
          pooled: false,
        })
        .then((connectionString) => {
          const created = new pg.Pool({
            connectionString,
            max: 4,
            idleTimeoutMillis: 60_000,
            connectionTimeoutMillis: 30_000,
            application_name: 'Neon for VS Code',
          });
          // An idle client dropped by the server must not crash the extension host.
          created.on('error', () => undefined);
          return created;
        });
      pool.catch(() => this.pools.delete(id));
      this.pools.set(id, pool);
    }
    return pool;
  }

  async query<R extends pg.QueryResultRow = Record<string, unknown>>(
    target: DatabaseTarget,
    text: string,
    values?: unknown[],
  ): Promise<R[]> {
    return (await (await this.pool(target)).query<R>(text, values)).rows;
  }

  async session<T>(target: DatabaseTarget, run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const pool = await this.pool(target);
    const client = await pool.connect();
    let broken = false;
    try {
      return await run(client);
    } catch (error) {
      broken = !(error instanceof pg.DatabaseError);
      throw error;
    } finally {
      client.release(broken || client.getTransactionStatus() !== 'I');
    }
  }

  async cancel(client: pg.PoolClient): Promise<void> {
    const { host, port, processID, secretKey } = client as pg.PoolClient & {
      host: string;
      port: number;
      processID: number;
      secretKey: number;
    };
    const request = Buffer.alloc(16);
    request.writeInt32BE(16, 0);
    request.writeInt32BE(80877102, 4);
    request.writeInt32BE(processID, 8);
    request.writeInt32BE(secretKey, 12);
    await new Promise<void>((resolve, reject) => {
      const socket = net.connect({ port, host, timeout: 10_000 }, () =>
        socket.end(request, resolve),
      );
      socket.on('timeout', () => socket.destroy(new Error('The cancel request timed out.')));
      socket.on('error', reject);
    });
  }

  async close(branchId?: string, database?: string): Promise<void> {
    const prefix =
      branchId === undefined ? '' : `${branchId}/${database === undefined ? '' : `${database}/`}`;
    const closing = [...this.pools].filter(([id]) => id.startsWith(prefix));
    for (const [id] of closing) this.pools.delete(id);
    await Promise.allSettled(closing.map(async ([, pool]) => (await pool).end()));
  }

  closeAll(): Promise<void> {
    return this.close();
  }

  dispose(): void {
    void this.closeAll();
  }
}

export const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;
export const qualified = (schema: string, name: string) =>
  `${quoteIdent(schema)}.${quoteIdent(name)}`;
