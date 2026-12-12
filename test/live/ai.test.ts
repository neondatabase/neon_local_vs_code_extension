import * as assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { admin, config, liveSuite, liveTest, run, setup, ui } from './harness';

liveSuite('AI and MCP', () => {
  const home = process.env.HOME;
  let fakeHome = '';
  const cursorConfig = () => join(fakeHome, '.cursor', 'mcp.json');

  suiteSetup(async () => {
    fakeHome = await mkdtemp(join(tmpdir(), 'neon-e2e-home-'));
    process.env.HOME = fakeHome;
  });
  suiteTeardown(async () => {
    process.env.HOME = home;
    await rm(fakeHome, { recursive: true, force: true });
    await config('neon.mcp', 'readOnly', undefined);
    await config('neon.mcp', 'enabled', undefined);
  });

  liveTest('turns on the MCP server for VS Code agents', async () => {
    await config('neon.mcp', 'enabled', false);
    ui.answer(undefined, 'Show MCP Servers', 'Settings');
    await run('neon.configureMcpServer');
    await run('neon.configureMcpServer');
    await run('neon.configureMcpServer');
    assert.deepEqual(ui.commands, [
      ['workbench.mcp.listServer'],
      ['workbench.action.openSettings', 'neon.mcp'],
    ]);
    ui.said(/available to agents in Chat/);
  });

  liveTest('adds the MCP server to Cursor’s config, keeping other servers', async () => {
    ui.appName = 'Cursor';
    ui.answer(undefined);
    await run('neon.configureMcpServer');
    await assert.rejects(readFile(cursorConfig()));

    await config('neon.mcp', 'readOnly', true);
    ui.answer('Add Server');
    await run('neon.configureMcpServer');
    assert.ok(ui.said(/Add the Neon MCP server to Cursor/));
    assert.deepEqual(JSON.parse(await readFile(cursorConfig(), 'utf8')), {
      mcpServers: { Neon: { url: 'https://mcp.neon.tech/mcp?readonly=true' } },
    });

    await config('neon.mcp', 'readOnly', undefined);
    await writeFile(cursorConfig(), JSON.stringify({ mcpServers: { Other: { url: 'x' } } }));
    ui.answer('Add Server');
    await run('neon.configureMcpServer');
    assert.deepEqual(JSON.parse(await readFile(cursorConfig(), 'utf8')).mcpServers, {
      Other: { url: 'x' },
      Neon: { url: 'https://mcp.neon.tech/mcp' },
    });
    ui.said(/Added the Neon MCP server/);

    await writeFile(cursorConfig(), '{ not json');
    ui.answer('Add Server');
    await run('neon.configureMcpServer');
    ui.error(/Couldn’t read .*mcp\.json/);
  });

  liveTest('starts an agent chat with a Get Started prompt', async () => {
    const { project } = await setup();
    const [org] = await admin.user.organizations();
    ui.pick(undefined);
    await run('neon.getStarted');

    ui.pick('$(add) Create a new project');
    await run('neon.getStarted');
    const created = `Get started with Neon. Create a new Neon project in organization ${org!.id}, then connect this app to its database and set up what it needs.`;
    assert.deepEqual(ui.clipboard, [created]);
    assert.deepEqual(ui.commands, [
      ['workbench.action.chat.open', { query: created, mode: 'agent' }],
    ]);

    ui.failing.add('workbench.action.chat.open');
    ui.pick(project.name);
    await run('neon.getStarted');
    assert.match(ui.clipboard.at(-1)!, new RegExp(`project ${project.id}:`));
    ui.said(/Copied a Get Started prompt/);

    ui.appName = 'Cursor';
    ui.pick(project.name);
    await run('neon.getStarted');
    assert.deepEqual(
      ui.commands.slice(-2).map(([id]) => id),
      ['aichat.newchataction', 'editor.action.clipboardPasteAction'],
    );
  });
});
