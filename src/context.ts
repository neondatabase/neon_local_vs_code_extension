import * as vscode from 'vscode';
import type { Neon } from './api';
import type { Connections, DatabaseTarget } from './db/connections';
import type { Forms } from './form';
import type { ResultsView } from './panels';
import type { SqlEditor } from './sql';
import type { BranchTree } from './tree';

export interface Context {
  extensionUri: vscode.Uri;
  neon: Neon;
  db: Connections;
  tree: BranchTree;
  sql: SqlEditor;
  forms: Forms;
  results: ResultsView;
  command<A extends unknown[]>(id: string, run: (...args: A) => unknown): void;
  changed(target?: DatabaseTarget): void;
}

export const loading = <T>(title: string, task: () => Thenable<T>): Thenable<T> =>
  vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title }, task);
