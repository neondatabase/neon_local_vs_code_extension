import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import * as sinon from 'sinon';
import { Client } from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { ConnectionPoolService } from '../../services/connectionPool.service';
import { SqlQueryService } from '../../services/sqlQuery.service';
import { StateService } from '../../services/state.service';
import { DataImportExportPanel, ImportOptions } from '../../panels/dataImportExportPanel';
import { IndexManagementPanel } from '../../panels/indexManagementPanel';
import { TriggerManagementPanel } from '../../panels/triggerManagementPanel';

type Message = { command: string; [key: string]: any };

class CustomEventForNode18<T> extends Event {
    readonly detail?: T;

    constructor(type: string, init?: { detail?: T }) {
        super(type);
        this.detail = init?.detail;
    }
}

class FakePanel {
    html = '';
    readonly posted: Message[] = [];
    private onMessage: (message: Message) => Promise<void> = async () => undefined;
    private onDispose: () => void = () => undefined;

    readonly webview = {
        setHtml: (html: string) => { this.html = html; },
        asWebviewUri: (uri: vscode.Uri) => uri,
        postMessage: async (message: Message) => this.posted.push(message),
        onDidReceiveMessage: (listener: (message: Message) => Promise<void>) => { this.onMessage = listener; }
    };

    constructor() {
        Object.defineProperty(this.webview, 'html', { set: this.webview.setHtml });
    }

    onDidDispose(listener: () => void) {
        this.onDispose = listener;
    }

    reveal() {
        return undefined;
    }

    dispose() {
        this.onDispose();
    }

    send(message: Message) {
        return this.onMessage(message);
    }

    errors() {
        return this.posted.filter(m => m.command === 'error').map(m => m.error);
    }
}

suite('Regression Tests (Local Postgres)', function () {
    this.timeout(30000);

    const sandbox = sinon.createSandbox();
    const context = { extensionUri: vscode.Uri.file(os.tmpdir()) } as vscode.ExtensionContext;
    const stateService = {} as StateService;
    let directory: string;
    let postgres: PGlite;
    let server: PGLiteSocketServer;
    let client: Client;
    let sqlService: SqlQueryService;
    let panels: FakePanel[];

    const rows = async (sql: string) => (await client.query(sql)).rows;

    suiteSetup(async () => {
        (globalThis as any).CustomEvent ??= CustomEventForNode18;
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'neon-regression-'));
        postgres = await PGlite.create();
        server = new PGLiteSocketServer({ db: postgres, host: '127.0.0.1', port: 0 });
        await server.start();
        client = new Client(`postgres://postgres@${server.getServerConn()}/postgres`);
        await client.connect();
    });

    suiteTeardown(async () => {
        await client?.end();
        await server?.stop();
        await postgres?.close();
        fs.rmSync(directory, { recursive: true, force: true });
    });

    setup(async () => {
        panels = [];
        sandbox.stub(ConnectionPoolService.prototype, 'getConnection').resolves({
            isPoolClient: false,
            query: client.query.bind(client),
            release: () => undefined
        });
        sandbox.stub(vscode.window, 'createWebviewPanel').callsFake(() => {
            const panel = new FakePanel();
            panels.push(panel);
            return panel as unknown as vscode.WebviewPanel;
        });
        sqlService = new SqlQueryService(stateService, context);
        await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    });

    teardown(() => {
        panels.forEach(panel => panel.dispose());
        sandbox.restore();
    });

    suite('SQL query execution', () => {
        setup(() => client.query('CREATE TABLE events (id serial PRIMARY KEY, name text)'));

        test('Runs every statement of a multi-statement query exactly once', async () => {
            await sqlService.executeQuery(`
                INSERT INTO events (name) VALUES ('first');
                INSERT INTO events (name) VALUES ('second');
                INSERT INTO events (name) VALUES ('third');
            `);

            assert.deepStrictEqual(
                (await rows('SELECT name FROM events ORDER BY id')).map(r => r.name),
                ['first', 'second', 'third']
            );
        });

        test('Returns the rows of a multi-statement query', async () => {
            const result = await sqlService.executeQuery(
                `INSERT INTO events (name) VALUES ('first'); SELECT name FROM events;`
            );

            assert.deepStrictEqual(result.columns, ['name']);
            assert.deepStrictEqual(result.rows, [{ name: 'first' }]);
            assert.strictEqual(result.rowCount, 1);
        });

        test('Returns the rows when a statement without rows comes last', async () => {
            const result = await sqlService.executeQuery(
                `SELECT 'kept' AS name; INSERT INTO events (name) VALUES ('first');`
            );

            assert.deepStrictEqual(result.rows, [{ name: 'kept' }]);
        });

        test('Still collects the query plan of a single statement', async () => {
            const result = await sqlService.executeQuery('SELECT * FROM events;');

            assert.ok(result.performanceStats?.queryComplexity);
        });
    });

    suite('Data import', () => {
        const openImport = async () => {
            await DataImportExportPanel.showImport(context, stateService, 'public', 'items', 'postgres');
            return panels[0];
        };

        const importFile = async (content: string, options: Partial<ImportOptions>) => {
            const filePath = path.join(directory, 'import');
            fs.writeFileSync(filePath, content);
            const panel = await openImport();
            await panel.send({
                command: 'import',
                options: {
                    schema: 'public',
                    tableName: 'items',
                    fileFormat: 'csv',
                    filePath,
                    skipFirstRow: true,
                    delimiter: ',',
                    quoteChar: '"',
                    nullValue: '',
                    truncateBeforeImport: false,
                    ...options
                }
            });
            return panel;
        };

        const previewFile = async (content: string, fileFormat: 'csv' | 'json') => {
            const filePath = path.join(directory, 'preview');
            fs.writeFileSync(filePath, content);
            const panel = await openImport();
            await panel.send({ command: 'previewFile', filePath, fileFormat, delimiter: ',', quoteChar: '"' });
            assert.deepStrictEqual(panel.errors(), []);
            return panel.posted.find(m => m.command === 'previewData')!;
        };

        setup(() => client.query(`
            CREATE TABLE items (id bigint PRIMARY KEY, name text, amount numeric, status text DEFAULT 'new', details json)
        `));

        test('Maps JSON values by property name', async () => {
            const panel = await importFile(
                '[{"id": 1, "name": "a", "status": "x"}, {"status": "y", "name": "b", "id": 2}, {"name": "c", "id": 3}]',
                { fileFormat: 'json' }
            );

            assert.deepStrictEqual(panel.errors(), []);
            assert.deepStrictEqual(await rows('SELECT id, name, status FROM items ORDER BY id'), [
                { id: '1', name: 'a', status: 'x' },
                { id: '2', name: 'b', status: 'y' },
                { id: '3', name: 'c', status: 'new' }
            ]);
        });

        test('Preserves large and high-precision JSON numbers', async () => {
            const panel = await importFile(
                '[{"id": 9007199254740993, "amount": 0.12345678901234567890123, "details": {"n": 9007199254740993}}, {"id": 1.0, "amount": 1.5}]',
                { fileFormat: 'json' }
            );

            assert.deepStrictEqual(panel.errors(), []);
            assert.deepStrictEqual(await rows('SELECT id, amount, details::text FROM items ORDER BY id'), [
                { id: '1', amount: '1.5', details: null },
                { id: '9007199254740993', amount: '0.12345678901234567890123', details: '{"n":9007199254740993}' }
            ]);
        });

        test('Imports whole JSON numbers written with a decimal point or exponent into bigint columns', async () => {
            const panel = await importFile(
                '[{"id": 9007199254740993.0}, {"id": 9.007199254740995e15}, {"id": -0.9007199254740997E+16}]',
                { fileFormat: 'json' }
            );

            assert.deepStrictEqual(panel.errors(), []);
            assert.deepStrictEqual(
                (await rows('SELECT id FROM items ORDER BY id')).map(r => r.id),
                ['-9007199254740997', '9007199254740993', '9007199254740995']
            );
        });

        test('Rejects a fractional JSON number for a bigint column instead of rounding it', async () => {
            const panel = await importFile('[{"id": 9007199254740993.5}]', { fileFormat: 'json' });

            assert.match(panel.errors().join(), /invalid input syntax for type bigint/);
        });

        test('Imports with a role that can insert but not select', async () => {
            await client.query('CREATE ROLE writer; GRANT USAGE ON SCHEMA public TO writer; GRANT INSERT ON items TO writer; SET ROLE writer');
            const panel = await importFile('id,name\n1,a\n', {});
            await client.query('RESET ROLE; DROP OWNED BY writer; DROP ROLE writer');

            assert.deepStrictEqual(panel.errors(), []);
            assert.deepStrictEqual(await rows('SELECT id, name FROM items'), [{ id: '1', name: 'a' }]);
        });

        test('Previews large JSON numbers without rounding them', async () => {
            const preview = await previewFile('[{"id": 9007199254740993}]', 'json');

            assert.deepStrictEqual(preview.data, [{ id: '9007199254740993' }]);
        });

        test('Replaces the rows when truncating before import', async () => {
            await client.query(`INSERT INTO items (id, name) VALUES (1, 'old')`);

            const panel = await importFile('id,name\n2,new\n', { truncateBeforeImport: true });

            assert.deepStrictEqual(panel.errors(), []);
            assert.deepStrictEqual(await rows('SELECT id, name FROM items'), [{ id: '2', name: 'new' }]);
        });

        for (const fileFormat of ['csv', 'json'] as const) {
            test(`Keeps the existing rows when a later ${fileFormat} batch fails`, async () => {
                await client.query(`INSERT INTO items (id, name) VALUES (1, 'old')`);
                const ids = [...Array.from({ length: 150 }, (_, i) => String(i + 1)), 'invalid'];
                const content = fileFormat === 'csv'
                    ? ['id', ...ids].join('\n')
                    : JSON.stringify(ids.map(id => ({ id })));

                const panel = await importFile(content, { fileFormat, truncateBeforeImport: true });

                assert.match(panel.errors().join(), /Import failed: .*invalid/);
                assert.deepStrictEqual(await rows('SELECT id, name FROM items'), [{ id: '1', name: 'old' }]);
            });
        }

        const quotedCsv = 'id,"name"\r\n1,"Doe, Jane"\r\n2,"say ""hi"""\r\n\r\n3,"two\nlines"\r\n4,5" pipe\r\n';
        const quotedNames = ['Doe, Jane', 'say "hi"', 'two\nlines', '5" pipe'];

        test('Previews quoted CSV fields', async () => {
            const preview = await previewFile(quotedCsv, 'csv');

            assert.deepStrictEqual(preview.columns, ['id', 'name']);
            assert.deepStrictEqual(preview.data.map((row: any) => row.name), quotedNames);
        });

        test('Imports the same CSV fields the preview shows', async () => {
            const panel = await importFile(quotedCsv, {});

            assert.deepStrictEqual(panel.errors(), []);
            assert.deepStrictEqual((await rows('SELECT name FROM items ORDER BY id')).map(r => r.name), quotedNames);
        });

        test('Keeps the existing rows when truncating before importing an empty CSV file', async () => {
            await client.query(`INSERT INTO items (id, name) VALUES (1, 'old')`);

            const panel = await importFile(' \n', { truncateBeforeImport: true });

            assert.match(panel.errors().join(), /File is empty/);
            assert.deepStrictEqual(await rows('SELECT id, name FROM items'), [{ id: '1', name: 'old' }]);
        });

        test('Uses the column default for a missing JSON key named like an inherited property', async () => {
            await client.query(`ALTER TABLE items ADD COLUMN constructor text DEFAULT 'none'`);

            const panel = await importFile('[{"id": 1, "constructor": "x"}, {"id": 2}]', { fileFormat: 'json' });

            assert.deepStrictEqual(panel.errors(), []);
            assert.deepStrictEqual(
                (await rows('SELECT constructor AS value FROM items ORDER BY id')).map(r => r.value),
                ['x', 'none']
            );
        });

        const injectedColumn = `id, name) VALUES (1, 'x'); DROP TABLE important; --`;
        const injections = {
            csv: `${injectedColumn}\n2,b\n`,
            json: JSON.stringify([{ [injectedColumn]: 1 }])
        };
        for (const fileFormat of ['csv', 'json'] as const) {
            test(`Rejects SQL in ${fileFormat} column names`, async () => {
                await client.query('CREATE TABLE important (id int)');

                const panel = await importFile(injections[fileFormat], { fileFormat });

                assert.match(panel.errors().join(), /does not exist/);
                assert.deepStrictEqual(await rows('SELECT * FROM important'), []);
                assert.deepStrictEqual(await rows('SELECT * FROM items'), []);
            });
        }

        test('Matches column names that only differ in case and keeps mixed-case columns', async () => {
            await client.query('ALTER TABLE items ADD COLUMN "mixedCase" text');

            const panel = await importFile('ID,Name,mixedCase\n1,a,b\n', {});

            assert.deepStrictEqual(panel.errors(), []);
            assert.deepStrictEqual(await rows('SELECT id, name, "mixedCase" FROM items'), [{ id: '1', name: 'a', mixedCase: 'b' }]);
        });

        test('Rejects a CSV file with an unclosed quote', async () => {
            const panel = await importFile('id,name\n1,"open\n2,b\n', {});

            assert.match(panel.errors().join(), /unclosed quote/);
            assert.deepStrictEqual(await rows('SELECT * FROM items'), []);
        });
    });

    suite('Index and trigger management', () => {
        setup(() => client.query(`
            CREATE TABLE items (id int);
            CREATE INDEX items_id_idx ON items (id);
            CREATE FUNCTION noop() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
            CREATE TRIGGER items_noop BEFORE INSERT ON items FOR EACH ROW EXECUTE FUNCTION noop();
        `));

        test('Renders Manage Indexes', async () => {
            await IndexManagementPanel.manageIndexes(context, stateService, 'public', 'items', 'postgres');

            assert.match(panels[0].html, /<style>[\s\S]*items_id_idx/);
        });

        test('Renders Trigger Properties', async () => {
            await TriggerManagementPanel.viewTriggerProperties(context, stateService, 'public', 'items', 'items_noop', 'postgres');

            assert.match(panels[0].html, /<style>[\s\S]*items_noop/);
        });

        test('Renders Edit Trigger', async () => {
            await TriggerManagementPanel.editTrigger(context, stateService, 'public', 'items', 'items_noop', 'postgres');

            assert.match(panels[0].html, /<style>[\s\S]*items_noop/);
        });
    });
});
