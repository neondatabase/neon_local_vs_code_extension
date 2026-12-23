import * as vscode from 'vscode';
import { SqlQueryService } from '../services/sqlQuery.service';
import { ManagedClient } from '../services/connectionPool.service';
import { StateService } from '../services/state.service';
import { SchemaService } from '../services/schema.service';
import * as path from 'path';
import * as fs from 'fs';
import { isLosslessNumber, isSafeNumber, LosslessNumber, parse as parseJson, stringify as stringifyJson } from 'lossless-json';

const IMPORT_BATCH_SIZE = 100;
const PREVIEW_RECORD_COUNT = 11;
const MAX_BIGINT_DIGITS = 19;

export interface ImportOptions {
    schema: string;
    tableName: string;
    fileFormat: 'csv' | 'json';
    filePath: string;
    columnMapping?: { [key: string]: string };
    skipFirstRow: boolean;
    delimiter: string;
    quoteChar: string;
    nullValue: string;
    truncateBeforeImport: boolean;
}

export interface ExportOptions {
    schema: string;
    tableName?: string;
    sqlQuery?: string;
    fileFormat: 'csv' | 'json' | 'sql';
    filePath: string;
    includeHeaders: boolean;
    delimiter: string;
    quoteChar: string;
    nullValue: string;
    targetSchema?: string;
    targetTable?: string;
}

export class DataImportExportPanel {
    private static extractErrorMessage(error: any): string {
        // Handle PostgreSQL error objects
        if (error && typeof error === 'object' && 'message' in error) {
            return error.message;
        }
        // Handle Error instances
        if (error instanceof Error) {
            return error.message;
        }
        // Handle string errors
        if (typeof error === 'string') {
            return error;
        }
        // Fallback: try to stringify
        try {
            return JSON.stringify(error);
        } catch {
            return String(error);
        }
    }

    public static currentPanels = new Map<string, vscode.WebviewPanel>();

    /**
     * Show import data interface
     */
    public static async showImport(
        context: vscode.ExtensionContext,
        stateService: StateService,
        schema: string,
        tableName: string,
        database?: string
    ): Promise<void> {
        const key = `import_${database || 'default'}.${schema}.${tableName}`;
        
        if (DataImportExportPanel.currentPanels.has(key)) {
            DataImportExportPanel.currentPanels.get(key)!.reveal();
            return;
        }

        const panel = vscode.window.createWebviewPanel(
            'importData',
            `Import Data: ${schema}.${tableName}`,
            vscode.ViewColumn.One,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [context.extensionUri]
            }
        );

        DataImportExportPanel.currentPanels.set(key, panel);

        panel.onDidDispose(() => {
            DataImportExportPanel.currentPanels.delete(key);
        });

        try {
            // Get table columns
            const schemaService = new SchemaService(stateService, context);
            const columns = await schemaService.getColumns(database || 'neondb', schema, tableName);
            
            const initialData = {
                schema,
                tableName,
                columns: columns.map(col => ({ name: col.name, type: col.data_type }))
            };
            
            panel.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Import Data</title>
</head>
<body>
    <div id="root"></div>
    <script>
        window.initialData = ${JSON.stringify(initialData)};
    </script>
    <script src="${panel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'dist', 'importData.js'))}"></script>
</body>
</html>`;

            panel.webview.onDidReceiveMessage(async (message) => {
                switch (message.command) {
                    case 'selectFile':
                        const format = message.fileFormat || 'csv';
                        
                        // Create filters based on selected format
                        const filters: { [key: string]: string[] } = {};
                        if (format === 'csv') {
                            filters['CSV Files'] = ['csv'];
                        } else if (format === 'json') {
                            filters['JSON Files'] = ['json'];
                        }
                        filters['All Files'] = ['*'];
                        
                        const fileUri = await vscode.window.showOpenDialog({
                            canSelectMany: false,
                            filters: filters,
                            title: 'Select file to import'
                        });
                        
                        if (fileUri && fileUri[0]) {
                            panel.webview.postMessage({
                                command: 'fileSelected',
                                filePath: fileUri[0].fsPath
                            });
                        }
                        break;
                        
                    case 'previewFile':
                        await DataImportExportPanel.previewFile(
                            message.filePath,
                            message.fileFormat,
                            message.delimiter,
                            message.quoteChar,
                            panel
                        );
                        break;
                        
                    case 'import':
                        await DataImportExportPanel.executeImport(
                            context,
                            stateService,
                            message.options,
                            database,
                            panel
                        );
                        break;
                }
            });

        } catch (error) {
            vscode.window.showErrorMessage(`Failed to show import interface: ${error}`);
            panel.dispose();
        }
    }

    /**
     * Show export data interface
     */
    public static async showExport(
        context: vscode.ExtensionContext,
        stateService: StateService,
        schema: string,
        tableName: string,
        database?: string
    ): Promise<void> {
        const key = `export_${database || 'default'}.${schema}.${tableName}`;
        
        if (DataImportExportPanel.currentPanels.has(key)) {
            DataImportExportPanel.currentPanels.get(key)!.reveal();
            return;
        }

        const panel = vscode.window.createWebviewPanel(
            'exportData',
            `Export Data: ${schema}.${tableName}`,
            vscode.ViewColumn.One,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [context.extensionUri]
            }
        );

        DataImportExportPanel.currentPanels.set(key, panel);

        panel.onDidDispose(() => {
            DataImportExportPanel.currentPanels.delete(key);
        });

        try {
            const initialData = {
                schema,
                tableName
            };
            
            panel.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Export Data</title>
</head>
<body>
    <div id="root"></div>
    <script>
        window.initialData = ${JSON.stringify(initialData)};
    </script>
    <script src="${panel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'dist', 'exportData.js'))}"></script>
</body>
</html>`;

            panel.webview.onDidReceiveMessage(async (message) => {
                switch (message.command) {
                    case 'selectFile':
                        const defaultFileName = message.defaultFileName || `${tableName}.csv`;
                        const format = message.fileFormat || 'csv';
                        
                        // Create filters based on selected format
                        const filters: { [key: string]: string[] } = {};
                        if (format === 'csv') {
                            filters['CSV Files'] = ['csv'];
                        } else if (format === 'json') {
                            filters['JSON Files'] = ['json'];
                        } else if (format === 'sql') {
                            filters['SQL Files'] = ['sql'];
                        }
                        filters['All Files'] = ['*'];
                        
                        const fileUri = await vscode.window.showSaveDialog({
                            defaultUri: vscode.Uri.file(defaultFileName),
                            filters,
                            title: 'Select export destination'
                        });
                        
                        if (fileUri) {
                            panel.webview.postMessage({
                                command: 'fileSelected',
                                filePath: fileUri.fsPath
                            });
                        }
                        break;
                        
                    case 'export':
                        await DataImportExportPanel.executeExport(
                            context,
                            stateService,
                            message.options,
                            database,
                            panel
                        );
                        break;
                }
            });

        } catch (error) {
            vscode.window.showErrorMessage(`Failed to show export interface: ${error}`);
            panel.dispose();
        }
    }

    /**
     * Preview file contents
     */
    private static async previewFile(
        filePath: string,
        fileFormat: string,
        delimiter: string,
        quoteChar: string,
        panel: vscode.WebviewPanel
    ): Promise<void> {
        try {
            const content = fs.readFileSync(filePath, 'utf-8');
            
            if (fileFormat === 'csv') {
                const rows = this.parseCSV(content, delimiter, quoteChar, PREVIEW_RECORD_COUNT);
                if (rows.length === 0) {
                    throw new Error('File is empty');
                }
                
                // First row is columns
                const columns = rows[0];
                const data = rows.slice(1).map(row => {
                    const obj: any = {};
                    columns.forEach((col, idx) => {
                        obj[col] = row[idx] || '';
                    });
                    return obj;
                });
                
                panel.webview.postMessage({
                    command: 'previewData',
                    columns,
                    data
                });
                
            } else if (fileFormat === 'json') {
                const jsonData: any = parseJson(content, undefined, text => isSafeNumber(text) ? Number(text) : text);
                const items = Array.isArray(jsonData) ? jsonData.slice(0, 10) : [jsonData];
                
                if (items.length === 0) {
                    throw new Error('No data found in JSON file');
                }
                
                // Extract columns from first object
                const columns = Object.keys(items[0]);
                
                panel.webview.postMessage({
                    command: 'previewData',
                    columns,
                    data: items
                });
            }
            
        } catch (error) {
            panel.webview.postMessage({
                command: 'error',
                error: `Failed to preview file: ${error instanceof Error ? error.message : String(error)}`
            });
        }
    }

    /**
     * Execute import
     */
    private static async executeImport(
        context: vscode.ExtensionContext,
        stateService: StateService,
        options: ImportOptions,
        database: string | undefined,
        panel: vscode.WebviewPanel
    ): Promise<void> {
        try {
            const sqlService = new SqlQueryService(stateService, context);
            
            // Read file
            const content = fs.readFileSync(options.filePath, 'utf-8');
            
            const insertedRows = await sqlService.transaction(async client => {
                // Truncate if requested
                if (options.truncateBeforeImport) {
                    await client.query(`TRUNCATE TABLE ${options.schema}.${options.tableName};`);
                }
                
                const { rows } = await client.query(
                    `SELECT attname FROM pg_attribute WHERE attrelid = '${options.schema}.${options.tableName}'::regclass AND attnum > 0 AND NOT attisdropped;`
                );
                const tableColumns: string[] = rows.map((row: any) => row.attname);
                
                return options.fileFormat === 'csv'
                    ? this.insertCSV(client, content, options, tableColumns, panel)
                    : this.insertJSON(client, content, options, tableColumns, panel);
            }, database);
            
            vscode.window.showInformationMessage(`Successfully imported ${insertedRows} rows into ${options.schema}.${options.tableName}`);
            await vscode.commands.executeCommand('neonLocal.schema.refresh');
            panel.dispose();
            
        } catch (error) {
            const errorMessage = this.extractErrorMessage(error);
            panel.webview.postMessage({
                command: 'error',
                error: `Import failed: ${errorMessage}`
            });
        }
    }

    private static async insertCSV(
        client: ManagedClient,
        content: string,
        options: ImportOptions,
        tableColumns: string[],
        panel: vscode.WebviewPanel
    ): Promise<number> {
        const records = this.parseCSV(content, options.delimiter, options.quoteChar);
        if (records.length === 0) {
            throw new Error('File is empty');
        }
        const headers = options.skipFirstRow
            ? records[0]
            : Object.keys(options.columnMapping || {});
        const rows = options.skipFirstRow ? records.slice(1) : records;
        
        for (let i = 0; i < rows.length; i += IMPORT_BATCH_SIZE) {
            const batch = rows.slice(i, i + IMPORT_BATCH_SIZE).map(cells =>
                cells.map(cell => cell === options.nullValue || cell === '' ? 'NULL' : this.quoteLiteral(cell))
            );
            await this.insertBatch(client, options, tableColumns, headers, batch);
            panel.webview.postMessage({
                command: 'progress',
                current: i + batch.length,
                total: rows.length
            });
        }
        return rows.length;
    }

    private static async insertJSON(
        client: ManagedClient,
        content: string,
        options: ImportOptions,
        tableColumns: string[],
        panel: vscode.WebviewPanel
    ): Promise<number> {
        const data: any = parseJson(content, undefined, text =>
            isSafeNumber(text) ? Number(text) : new LosslessNumber(text)
        );
        const items: any[] = Array.isArray(data) ? data : [data];
        
        for (let i = 0; i < items.length; i += IMPORT_BATCH_SIZE) {
            const batch = items.slice(i, i + IMPORT_BATCH_SIZE);
            const columns = [...new Set(batch.flatMap(item => Object.keys(item)))];
            const rows = batch.map(item =>
                columns.map(column => Object.prototype.hasOwnProperty.call(item, column) ? this.jsonValueToSql(item[column]) : 'DEFAULT')
            );
            await this.insertBatch(client, options, tableColumns, columns, rows);
            panel.webview.postMessage({
                command: 'progress',
                current: i + batch.length,
                total: items.length
            });
        }
        return items.length;
    }

    private static async insertBatch(
        client: ManagedClient,
        options: ImportOptions,
        tableColumns: string[],
        columns: string[],
        rows: string[][]
    ): Promise<void> {
        const identifiers = columns.map(column => this.quoteTableColumn(column, tableColumns)).join(', ');
        const values = rows.map(row => `(${row.join(', ')})`).join(', ');
        await client.query(`INSERT INTO ${options.schema}.${options.tableName} (${identifiers}) VALUES ${values};`);
    }

    private static quoteTableColumn(name: string, tableColumns: string[]): string {
        const column = [name, name.toLowerCase()].find(candidate => tableColumns.includes(candidate));
        if (column === undefined) {
            throw new Error(`Column "${name}" does not exist in the table`);
        }
        return `"${column.replace(/"/g, '""')}"`;
    }

    private static jsonValueToSql(value: any): string {
        if (value === null) {
            return 'NULL';
        }
        if (typeof value === 'object' && !isLosslessNumber(value)) {
            return this.quoteLiteral(stringifyJson(value)!);
        }
        return this.quoteLiteral(isLosslessNumber(value) ? this.expandWholeNumber(value.toString()) : String(value));
    }

    private static expandWholeNumber(text: string): string {
        const [, whole, fraction = '', exponent = '0'] = /^(-?\d+)(?:\.(\d*?)0*)?(?:e([+-]?\d+))?$/i.exec(text)!;
        const trailingZeros = Number(exponent) - fraction.length;
        const fitsBigint = trailingZeros >= 0 && trailingZeros <= MAX_BIGINT_DIGITS;
        return fitsBigint ? BigInt(whole + fraction + '0'.repeat(trailingZeros)).toString() : text;
    }

    private static quoteLiteral(text: string): string {
        return `'${text.replace(/'/g, "''")}'`;
    }

    /**
     * Execute export
     */
    private static async executeExport(
        context: vscode.ExtensionContext,
        stateService: StateService,
        options: ExportOptions,
        database: string | undefined,
        panel: vscode.WebviewPanel
    ): Promise<void> {
        try {
            const sqlService = new SqlQueryService(stateService, context);
            
            // Send initial progress
            panel.webview.postMessage({
                command: 'exportProgress',
                progress: 10,
                text: 'Executing query...'
            });
            
            // Build query
            const query = options.sqlQuery || `SELECT * FROM ${options.schema}.${options.tableName}`;
            
            // Execute query
            const result = await sqlService.executeQuery(query, database);
            
            panel.webview.postMessage({
                command: 'exportProgress',
                progress: 50,
                text: `Formatting ${result.rows.length} rows...`
            });
            
            // Check if we have data
            if (!result.columns || result.columns.length === 0) {
                throw new Error('No columns found in query result');
            }
            
            if (!result.rows || result.rows.length === 0) {
                throw new Error('No data to export');
            }
            
            let content = '';
            
            if (options.fileFormat === 'csv') {
                // Export as CSV
                const headers = result.columns;
                
                if (options.includeHeaders) {
                    content += headers.map(h => `"${h}"`).join(options.delimiter) + '\n';
                }
                
                for (const row of result.rows) {
                    const values = headers.map(header => {
                        const value = row[header];
                        if (value === null || value === undefined) {
                            return options.nullValue;
                        }
                        const strValue = String(value);
                        // Quote if contains delimiter or quote char
                        if (strValue.includes(options.delimiter) || strValue.includes(options.quoteChar)) {
                            return `${options.quoteChar}${strValue.replace(new RegExp(options.quoteChar, 'g'), options.quoteChar + options.quoteChar)}${options.quoteChar}`;
                        }
                        return strValue;
                    });
                    content += values.join(options.delimiter) + '\n';
                }
                
            } else if (options.fileFormat === 'json') {
                // Export as JSON
                content = JSON.stringify(result.rows, null, 2);
                
            } else if (options.fileFormat === 'sql') {
                // Export as SQL INSERT statements
                const headers = result.columns;
                const targetSchema = options.targetSchema || options.schema;
                const targetTable = options.targetTable || options.tableName || 'exported_data';
                
                for (const row of result.rows) {
                    const values = headers.map(header => {
                        const value = row[header];
                        if (value === null || value === undefined) {
                            return 'NULL';
                        }
                        if (typeof value === 'number') {
                            return String(value);
                        }
                        return `'${String(value).replace(/'/g, "''")}'`;
                    });
                    content += `INSERT INTO ${targetSchema}.${targetTable} (${headers.join(', ')}) VALUES (${values.join(', ')});\n`;
                }
            }
            
            // Write to file
            panel.webview.postMessage({
                command: 'exportProgress',
                progress: 90,
                text: 'Writing to file...'
            });
            
            fs.writeFileSync(options.filePath, content, 'utf-8');
            
            vscode.window.showInformationMessage(`Successfully exported ${result.rows.length} rows to ${path.basename(options.filePath)}`);
            
            panel.webview.postMessage({
                command: 'exportComplete',
                filePath: options.filePath
            });
            
            // Dispose panel after a short delay to allow user to see the success message
            setTimeout(() => {
                panel.dispose();
            }, 1000);
            
        } catch (error) {
            const errorMessage = this.extractErrorMessage(error);
            panel.webview.postMessage({
                command: 'error',
                error: `Export failed: ${errorMessage}`
            });
        }
    }

    /**
     * Parse CSV content with proper quote handling
     */
    private static parseCSV(content: string, delimiter: string, quoteChar: string, maxRecords = Infinity): string[][] {
        const records: string[][] = [];
        let cells: string[] = [];
        let current = '';
        let inQuotes = false;
        let recordStart = 0;
        
        const endRecord = (end: number) => {
            const isBlankLine = !content.slice(recordStart, end).trim();
            if (!isBlankLine) {
                records.push([...cells, current.trim()]);
            }
            cells = [];
            current = '';
            recordStart = end + 1;
        };
        
        for (let i = 0; i < content.length; i++) {
            const char = content[i];
            const nextChar = content[i + 1];
            
            if (inQuotes) {
                if (char !== quoteChar) {
                    current += char;
                } else if (nextChar === quoteChar) {
                    current += quoteChar;
                    i++;
                } else {
                    inQuotes = false;
                }
            } else if (char === quoteChar && !current.trim()) {
                inQuotes = true;
            } else if (char === delimiter) {
                cells.push(current.trim());
                current = '';
            } else if (char === '\n') {
                endRecord(i);
                if (records.length === maxRecords) {
                    return records;
                }
            } else {
                current += char;
            }
        }
        
        if (inQuotes) {
            throw new Error('CSV file has an unclosed quote');
        }
        endRecord(content.length);
        
        return records;
    }
}
