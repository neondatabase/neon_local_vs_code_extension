# Neon - Serverless Postgres

Browse [Neon](https://neon.com) Postgres projects, branches, and databases, and run SQL against them from VS Code.

![Neon extension in VS Code showing the branch tree in the sidebar, a SQL file in the editor, query results in the bottom Neon panel, and branch and database indicators in the status bar](resources/screenshots/sql-results.png)

## Requirements

- VS Code 1.101 or later, or Cursor.

## Getting Started

Install **Neon - Serverless Postgres** (`databricks.neon-local-connect`, published by `databricks`) in VS Code or Cursor:

1. Open the **Neon** view in the activity bar.
2. Select **Sign in to Neon** and approve in your browser, or sign in with an API key.
3. If a `.env` file in your workspace points at a Neon database, its branch is selected automatically. Otherwise, select **Select Branch** and pick a project and branch.
4. Expand a database to browse its schemas.

![Signed-out Neon sidebar showing the Sign in to Neon button and API key sign-in option](resources/screenshots/sign-in.png)

## Features

### Workspace and Branch Explorer

Each workspace is connected to a single Neon branch, shown in the **Branch** view and in the status bar as `Project / branch`.

- **Automatic `.env` detection:** When a `.env` file in your workspace contains a Neon connection string, that branch is selected automatically.
- **Manual switching:** Click the status bar item or run **Neon: Switch Branch…** to choose a project and branch. A manually selected branch stays active even if `.env` points elsewhere; **Switch Branch…** offers an option to return to the `.env` branch.
- **Database object tree:** The Branch view displays the branch's databases and roles, and inside each database: schemas, tables, views, functions, sequences, columns, indexes, constraints, triggers, and policies.
- **Quick actions:** Branch-level actions are in the view's title bar and `...` menu. Right-click any item for its full action menu, or use the inline buttons on the row for common actions.

![Neon Branch view showing databases, schemas, tables, columns with types, indexes, constraints, triggers, policies, views, functions, sequences, and roles](resources/screenshots/branch-tree.png)

### Branch Management

- Create a new branch from the current one (the workspace automatically switches to it).
- Delete a branch.
- Reset a branch from its parent (when the branch has children, a backup is kept).
- Copy connection strings (pooled by default; configurable in [Settings](#settings)).
- Open the branch in the Neon Console.

### Databases and Roles

- Create and delete databases.
- Create admin, read-and-write, or read-only roles.
- Edit a role's attributes and memberships.
- Copy, reset, or change a role's password.

### Schema Editing

- Create, edit, and drop schemas, tables, columns, indexes, views, materialized views, functions, sequences, constraints, foreign keys, triggers, and row-level security policies.
- Grant and revoke privileges.
- Perform maintenance actions: truncate tables, rebuild indexes, refresh materialized views, enable or disable triggers, and restart sequences or set their current values.
- **SQL preview:** Every editing form previews the SQL it will execute and lets you open that statement in a SQL editor instead of running it directly.

![Edit Table form showing columns, types, not-null flags, defaults, and the SQL preview section](resources/screenshots/edit-table.png)

### SQL Editor

- Write SQL in ordinary `.sql` files with completions for the active branch's tables and columns.
- Run the entire file or the current selection with `Ctrl/Cmd+Enter` or the **Run SQL** button in the editor title bar.
- Inspect results in the **Neon** panel at the bottom of the window, filter rows, and export results as CSV or JSON.
- View Postgres syntax and execution errors underlined directly in the editor where Postgres reported them.
- See which database a `.sql` file runs against in the status bar, and click it to switch databases.
- Use **New SQL Query** to open an editor connected to a chosen database, or **Query Table** to start a query for a specific table.

### Table Data

- View and edit table rows a page at a time (editing requires a primary key).
- Import data from CSV or JSON.
- Export data as CSV, JSON, or SQL.
- Open a `psql` session for a database directly in an integrated terminal.

![Table data editor showing rows from public.customers with filter, Add Row, Edit, Delete, Columns, Refresh, and pagination controls](resources/screenshots/table-data.png)

### ORM Models

Generate models for a single table or an entire schema for:

- Prisma
- Drizzle
- TypeORM
- Sequelize
- Django

### AI Agents

- Offers the [Neon MCP server](https://neon.com/docs/ai/neon-mcp-server) to AI agents in VS Code Chat.
- In Cursor, run **Neon: Configure MCP Server** to add the Neon MCP server to Cursor.
- Run **Neon: Get Started with Neon** to give an AI agent a prompt that sets up a Neon project.
- Enable, disable, or switch the MCP server to read-only mode in [Settings](#settings).

## Commands

All commands appear under the **Neon** category in the Command Palette:

| Command                                          | Description                                                 |
| ------------------------------------------------ | ----------------------------------------------------------- |
| `Sign In` / `Sign In with API Key…` / `Sign Out` | Connect or disconnect your Neon account                     |
| `Refresh`                                        | Reload the branch view and re-read `.env` files             |
| `Switch Branch…`                                 | Choose the project and branch this workspace works with     |
| `New SQL Query`                                  | Open a SQL editor connected to a database you choose        |
| `Run SQL`                                        | Run the SQL file or selection (`Ctrl/Cmd+Enter`)            |
| `Select Database for SQL File…`                  | Choose which database the current SQL file runs against     |
| `Get Started with Neon`                          | Hand an AI agent a prompt to set up a Neon project          |
| `Configure / Enable / Disable MCP Server`        | Offer the Neon MCP server to AI agents, or stop offering it |

Other actions (such as creating tables or resetting a branch) are available from the Branch view's title menu and row context menus.

## Settings

| Setting                        | Default | Description                                                                                                  |
| ------------------------------ | ------- | ------------------------------------------------------------------------------------------------------------ |
| `neon.connectionString.pooled` | `true`  | Copy pooled (PgBouncer) connection strings. Turn off for migrations and tools that need a direct connection. |
| `neon.detectFromEnv`           | `true`  | Pick the workspace's branch from Neon connection strings in `.env` files.                                    |
| `neon.mcp.enabled`             | `true`  | Offer the Neon MCP server to AI agents in Chat.                                                              |
| `neon.mcp.readOnly`            | `false` | Connect agents to the MCP server in read-only mode.                                                          |

## Privacy and Security

- Sign-in uses OAuth in the browser; the extension never sees your password.
- Tokens and API keys are stored in VS Code's secret storage, and OAuth tokens are revoked on sign-out.
- Database connections go directly from your machine to Neon.
- `psql` receives credentials through environment variables, never as typed text or in shell history.
- The Neon MCP server handles its own Neon sign-in, so no API key is stored for it.

## Upgrading from 2.x

Version 3 is a rewrite of version 2:

- You will need to sign in again after upgrading.
- On first launch, version 3 automatically removes the sign-in data left behind by version 2.
- Version 2 created an API key named `VS Code Extension (<date>)`. You can delete it in the Neon Console under **Account settings -> API keys**.

## Development

1. Install dependencies:

   ```sh
   npm install
   ```

2. Type-check, lint, verify formatting, and build:

   ```sh
   npm run check
   ```

3. Open the repository in VS Code, select **Run Neon Extension**, and press `F5` to launch an Extension Development Host.
4. To rebuild automatically on file changes, run `npm run watch`, then execute **Developer: Reload Window** in the Extension Development Host.
5. Run end-to-end tests in `test/` (which launch the built extension inside a downloaded copy of VS Code via [`@vscode/test-cli`](https://github.com/microsoft/vscode-test-cli)):

   ```sh
   npm test
   ```

6. Package a `.vsix` file:

   ```sh
   npm run vsix
   ```
