import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runTests } from '@vscode/test-electron';

async function main() {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neon-test-'));
    try {
        console.debug('Starting test runner...');
        
        // The folder containing the Extension Manifest package.json
        const extensionDevelopmentPath = path.resolve(__dirname, '../../');
        console.debug('Extension development path:', extensionDevelopmentPath);
        
        // The path to the extension test runner script
        const extensionTestsPath = path.resolve(__dirname, './suite/index');
        console.debug('Extension tests path:', extensionTestsPath);

        // Download VS Code, unzip it and run the integration test
        await runTests({
            extensionDevelopmentPath,
            extensionTestsPath,
            launchArgs: [
                '--disable-gpu',
                '--no-sandbox',
                '--new-window',
                '--disable-workspace-trust',
                `--user-data-dir=${userDataDir}`
            ],
            version: '1.85.0'
        });
    } catch (err) {
        console.error('Failed to run tests');
        console.error(err);
        process.exitCode = 1;
    } finally {
        fs.rmSync(userDataDir, { recursive: true, force: true });
    }
}

main(); 