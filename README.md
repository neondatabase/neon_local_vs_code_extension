# Neon - Serverless Postgres for VS Code

Browse and manage your [Neon](https://neon.com) Postgres projects, branches, databases, and roles, and work with their schemas and data, without leaving the editor.

## Features

- **One branch per workspace.** Each workspace works with one Neon branch, shown in the **Branch** view and the status bar. If a `.env` file in the workspace has a Neon connection string, its branch is picked for you. Otherwise, or to use another one, click the status bar item or run **Switch Branch…**. The view shows the branch's databases and roles, down to schemas, tables, views, functions, sequences, columns, indexes, constraints, triggers, and policies.
- **Branches.** Create a branch from the current one (the workspace switches to it), delete a branch, reset a branch from its parent (keeping a backup when it has children), copy connection strings, or open the branch in the Neon Console.
- **Databases and roles.** Create and delete databases. Create admin, read-and-write, or read-only roles; edit a role's attributes and memberships; and copy, reset, or change its password.
- **Schema editing.** Create, edit, and drop schemas, tables, columns, indexes, views, materialized views, functions, sequences, constraints, foreign keys, triggers, and row-level security policies, and grant or revoke privileges. Each form previews the SQL it will run, and can open it in a SQL editor instead.
- **SQL editor.** Write SQL in ordinary `.sql` files with completions for your tables and columns. Run the file or the selection with **Ctrl/Cmd+Enter**; results appear in the **Neon** panel, where you can export them as CSV or JSON. Errors are underlined where Postgres found them. The status bar shows, and changes, which database a file runs against.
- **Table data.** View and edit rows a page at a time (tables with a primary key), import CSV or JSON, export as CSV, JSON, or SQL, or open `psql` on a database.
- **ORM models.** Generate Prisma, Drizzle, TypeORM, Sequelize, or Django models for a table or a whole schema.
- **AI agents.** The [Neon MCP server](https://neon.com/docs/ai/neon-mcp-server) is offered to agents in Chat; in Cursor, **Configure MCP Server** adds it to Cursor. **Get Started** hands an agent a prompt to set up a project.

## Getting started

1. Open the **Neon** view in the activity bar.
2. Select **Sign in to Neon** and approve the request in your browser, or sign in with an API key.
3. If your `.env` points at a Neon database, its branch is selected for you. Otherwise select **Select Branch** and pick a project and branch.
4. Expand a database to see its schemas.

Branch actions are in the view's title bar and its **…** menu. Right-click any row for its actions; the most common ones also appear as buttons on the row.

A branch you pick yourself stays picked, even if `.env` points somewhere else. **Switch Branch…** offers to go back to the `.env` branch.

## Commands

All commands are under the **Neon** category in the Command Palette.

| Command                                    | What it does                                                |
| ------------------------------------------ | ----------------------------------------------------------- |
| Sign In / Sign In with API Key… / Sign Out | Connect or disconnect your Neon account                     |
| Refresh                                    | Reload the branch view and look at `.env` files again       |
| Switch Branch…                             | Choose the project and branch this workspace works with     |
| New SQL Query                              | Open a SQL editor connected to a database you choose        |
| Run SQL                                    | Run the SQL file or selection (**Ctrl/Cmd+Enter**)          |
| Select Database for SQL File…              | Choose which database the current SQL file runs against     |
| Get Started with Neon                      | Hand an AI agent a prompt to set up a Neon project          |
| Configure / Enable / Disable MCP Server    | Offer the Neon MCP server to AI agents, or stop offering it |

Everything else, such as creating tables or resetting a branch, is in the view's title menu or the row menus.

## Settings

| Setting                        | Default | Description                                                                                                  |
| ------------------------------ | ------- | ------------------------------------------------------------------------------------------------------------ |
| `neon.connectionString.pooled` | `true`  | Copy pooled (PgBouncer) connection strings. Turn off for migrations and tools that need a direct connection. |
| `neon.detectFromEnv`           | `true`  | Pick the workspace's branch from Neon connection strings in `.env` files.                                    |
| `neon.mcp.enabled`             | `true`  | Offer the Neon MCP server to AI agents in Chat.                                                              |
| `neon.mcp.readOnly`            | `false` | Connect agents to the MCP server in read-only mode.                                                          |

## Privacy and security

- Sign-in uses OAuth in your browser. The extension never sees your password.
- Tokens and API keys are kept in VS Code's secret storage. OAuth tokens are revoked when you sign out.
- Database connections go straight from your machine to Neon. `psql` gets its credentials through the environment, never in typed text or shell history.
- The MCP server signs you in to Neon itself, so no API key is stored for it.

## Upgrading from 2.x

Version 3 is a rewrite, so you'll need to sign in again. On first start it deletes the sign-in data version 2 left behind. Version 2 also created an API key named `VS Code Extension (<date>)`, which you can delete in the Neon Console under **Account settings → API keys**.

## Requirements

VS Code 1.101 or later, or Cursor.

## Development

```bash
npm install
```

```bash
npm run check
```

`check` type-checks, lints, checks formatting, and builds. Open the folder in VS Code and press F5 with **Run Neon Extension** selected to launch an Extension Development Host. Use `npm run watch` to rebuild on change, then run **Developer: Reload Window** in the development window.

End-to-end tests in `test/` run the built extension inside a downloaded copy of VS Code with [`@vscode/test-cli`](https://github.com/microsoft/vscode-test-cli):

```bash
npm test
```

To build a `.vsix`:

```bash
npm run vsix
```
