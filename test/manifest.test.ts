import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';

const extension = vscode.extensions.getExtension('databricks.neon-local-connect')!;

interface Command {
  command: string;
  title?: string;
  category?: string;
  icon?: string | { light: string; dark: string };
}
interface MenuItem {
  command?: string;
  submenu?: string;
  when?: string;
}
interface Keybinding {
  command: string;
  when?: string;
}
interface View {
  id: string;
  icon?: string;
}
interface ViewWelcome {
  view: string;
  contents: string;
  when?: string;
}
interface Setting {
  default?: unknown;
}

const manifest = extension.packageJSON as {
  icon?: string;
  contributes: {
    commands: Command[];
    menus: Record<string, MenuItem[]>;
    keybindings: Keybinding[];
    views: Record<string, View[]>;
    viewsContainers: Record<string, { id: string; icon?: string }[]>;
    viewsWelcome: ViewWelcome[];
    configuration: { properties: Record<string, Setting> };
  };
};
const { contributes } = manifest;

const captures = (text: string, pattern: RegExp) =>
  [...text.matchAll(pattern)].flatMap((match) => (match[1] ? [match[1]] : []));

const contributedIds = new Set(contributes.commands.map((c) => c.command));
const viewIds = new Set(
  Object.values(contributes.views).flatMap((views) => views.map((v) => v.id)),
);
const menuItems = Object.values(contributes.menus).flat();
const whenClauses = [
  ...menuItems.map((m) => m.when),
  ...contributes.keybindings.map((k) => k.when),
  ...contributes.viewsWelcome.map((w) => w.when),
].filter((when): when is string => !!when);
const welcomeCommandLinks = contributes.viewsWelcome.flatMap((w) =>
  captures(w.contents, /\(command:([\w.-]+)/g),
);
const bundle = readFileSync(join(extension.extensionPath, 'dist', 'extension.js'), 'utf8');
const resource = (path: string) => join(extension.extensionPath, path);

suite('Extension manifest', () => {
  suiteSetup(() => extension.activate());

  test('gives every command a title and the Neon category', () => {
    const incomplete = contributes.commands
      .filter((c) => !c.title?.trim() || c.category !== 'Neon')
      .map((c) => c.command);
    assert.deepEqual(incomplete, []);
  });

  test('contributes each command id once', () => {
    const ids = contributes.commands.map((c) => c.command);
    const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
    assert.deepEqual(duplicates, []);
  });

  test('namespaces every command and setting under neon.', () => {
    const outside = [
      ...contributedIds,
      ...Object.keys(contributes.configuration.properties),
    ].filter((id) => !id.startsWith('neon.'));
    assert.deepEqual(outside, []);
  });

  test('menus refer only to contributed commands', () => {
    const unknown = menuItems
      .map((m) => m.command)
      .filter((id): id is string => !!id && !contributedIds.has(id));
    assert.deepEqual(unknown, []);
  });

  test('keybindings refer only to contributed commands', () => {
    const unknown = contributes.keybindings
      .map((k) => k.command)
      .filter((id) => !contributedIds.has(id));
    assert.deepEqual(unknown, []);
  });

  test('welcome view links refer only to contributed commands', () => {
    assert.ok(welcomeCommandLinks.length > 0);
    const unknown = welcomeCommandLinks.filter((id) => !contributedIds.has(id));
    assert.deepEqual(unknown, []);
  });

  test('welcome content targets contributed views', () => {
    const unknown = contributes.viewsWelcome.map((w) => w.view).filter((id) => !viewIds.has(id));
    assert.deepEqual(unknown, []);
  });

  test('view menus target contributed views', () => {
    const referenced = whenClauses.flatMap((when) => captures(when, /\bview == ([\w.-]+)/g));
    const unknown = referenced.filter((id) => !viewIds.has(id));
    assert.deepEqual(unknown, []);
  });

  test('when clauses read only declared settings', () => {
    const referenced = whenClauses.flatMap((when) => captures(when, /\bconfig\.(neon\.[\w.]+)/g));
    const undeclared = referenced.filter((key) => !(key in contributes.configuration.properties));
    assert.deepEqual(undeclared, []);
  });

  test('when clauses read only context keys the extension sets', () => {
    const referenced = new Set(
      whenClauses.flatMap((when) => captures(when, /(?<![\w.])(neon\.\w+)(?![\w.])/g)),
    );
    const neverSet = [...referenced].filter(
      (key) => !viewIds.has(key) && !bundle.includes(`'${key}'`) && !bundle.includes(`"${key}"`),
    );
    assert.deepEqual(neverSet, []);
  });

  test('ships every icon the manifest points at', () => {
    const icons = [
      manifest.icon,
      ...Object.values(contributes.viewsContainers).flatMap((cs) => cs.map((c) => c.icon)),
      ...Object.values(contributes.views).flatMap((vs) => vs.map((v) => v.icon)),
      ...contributes.commands.flatMap((c) =>
        typeof c.icon === 'object' ? [c.icon.light, c.icon.dark] : [c.icon],
      ),
    ].filter((icon): icon is string => !!icon && !icon.startsWith('$('));
    const missing = icons.filter((icon) => !existsSync(resource(icon)));
    assert.deepEqual(missing, []);
  });

  test('ships the webview bundle the panels load', () => {
    const missing = ['main.js', 'main.css', 'codicon.ttf'].filter(
      (name) => !existsSync(resource(join('dist', 'webview', name))),
    );
    assert.deepEqual(missing, []);
  });

  test('declares setting defaults that match what VS Code reports', () => {
    const mismatched = Object.entries(contributes.configuration.properties).filter(
      ([key, setting]) => {
        const reported = vscode.workspace.getConfiguration().inspect(key)?.defaultValue;
        return JSON.stringify(reported) !== JSON.stringify(setting.default);
      },
    );
    assert.deepEqual(
      mismatched.map(([key]) => key),
      [],
    );
  });

  test('registers no neon. commands outside the manifest', async () => {
    const registered = (await vscode.commands.getCommands(true)).filter((id) =>
      id.startsWith('neon.'),
    );
    const undeclared = registered.filter(
      (id) => !contributedIds.has(id) && ![...viewIds].some((view) => id.startsWith(`${view}.`)),
    );
    assert.deepEqual(undeclared, []);
  });
});
