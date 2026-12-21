# Tareas Employ

Tareas Employ is a local, Spanish-language PWA for tracking agent tasks and working with OpenCode V2 sessions. The Node server serves the browser UI, reads a task registry, and talks to the local OpenCode service. This starter includes the UI and server. The task orchestrator, registry writer, and optional adapters are bring-your-own.

## Run locally

Use Node.js 22 or later and npm. OpenCode Desktop is optional for the first run.

```sh
npm ci
npm start
```

Open <http://127.0.0.1:4177>. In Chrome, use the install option in the address bar or browser menu if offered. Keep the server running to use the installed app. The app has no offline mode and is intended for one trusted user on loopback only.

Without any integrations, the page loads and you can open the board (**Tablero**), history (**Historial**), and display settings. The board and history start empty. OpenCode actions are unavailable, the usage view has no provider data, and the support archive is empty. The app does not dispatch jobs or create tasks by itself.

## Configuration

Set these variables in the shell before starting the server. Use absolute paths, and keep runtime files outside the checkout.

| Variable | Default and purpose |
| --- | --- |
| `PORT` | `4177`. Open the exact `127.0.0.1` URL printed by the server. |
| `TAREAS_STATE_DIR` | `$XDG_STATE_HOME/tareas-employ`; if unset, `.local/state/tareas-employ` under your home directory. Contains optional `orchestrator.json` and app-managed session links and waiting status. |
| `TASK_REGISTRY_DIR` | `registry` under the app state directory. Holds `tasks.json` and optional `feed/`. |
| `TASK_WORKSPACES_DIR` | `workspaces` under the app state directory. A task in `slot-1` uses the `slot-1` subdirectory. |
| `ORCHESTRATOR_DIR` | `orchestrator` under the task workspaces directory. Must match the working directory of your OpenCode orchestrator session. |
| `OPENCODE_ENABLED` | Off. Set to `1` to discover and connect to your running OpenCode V2 service. The SDK discovers the service using its local registration under `XDG_STATE_HOME` or the home directory. Keep service credentials out of the checkout. |
| `PLUGIN_KIT_BIN` | Unset. Absolute path to a trusted, versioned Plugin Kit executable, not a shell or version manager shim. Enables local inventory independently of OpenCode. |
| `PLUGIN_KIT_WRITES` | Off. Set to `1` only to enable global changes with Plugin Kit 1.23.0 and the active local OpenCode server plugin. |
| `TASK_COMMAND` | Unset. Path to an executable supplied by your adapter. Enables closing eligible linked tasks. |
| `CASE_ARCHIVE_SCRIPT` | Unset. Path to an optional Python 3 script supplied by your adapter. Enables listing and saving support resolutions. |
| `USAGE_PROVIDER` | Unset. Set to an OpenCode provider ID to show its local session costs in **Usage**. |
| `HERDR_METRICS_ENABLED` | Off. Set to `1` in a Herdr session to show resource and availability data for agents named `slot-N`. |
| `PSQL_PATH`, `LOCAL_POSTGRES_PORT` | `PSQL_PATH` is unset; the local port defaults to `5432`. Enable optional read-only local PostgreSQL connection counts by setting the path to `psql`. The probe uses the local `postgres` database and role. |
| `DOCKER_SOCKET`, `DOCKER_POSTGRES_PORT` | Unset. Set a local Docker socket to enable container metrics. Optionally set a distinct host port mapped to container port `5432` to count its PostgreSQL connections. |

Host memory sampling uses macOS tools. Missing optional metrics are shown as unavailable.

## Commands and skills

Open a conversation and type `/` or `@`, or use the two buttons beside the attachment control. Filter by typing, then click or use the arrow keys and Enter. Escape closes suggestions. Choose a skill to attach it to the next message. The chip above the composer shows what will be sent. In relay mode the recipient is the orchestrator. Changing recipients clears the skill selection.

The menu reads the recipient's OpenCode V2 command and skill catalogs. `/compact` queues compaction, `/models` focuses model selection and `/diff` opens the code panel in a direct conversation. `/skills`, `/help` and `/plugin-kit` are local shortcuts. Commands marked as native require Desktop or the TUI: the registry cannot identify their executor and [templates can run shell blocks outside tool permissions](https://opencode.ai/docs/commands/#shell). Unsupported slash input stays in the draft. The app refreshes discovery on reconnect and does not replay submissions.

## Optional Plugin Kit integration

**Plugins** reads the cached inventory, even if OpenCode is unavailable. **Volver a consultar** does not fetch updates or reload OpenCode. This is a separate CLI integration, not OpenCode's package updater. Use a verified binary that supports JSON `self version`, `plugin list` and `marketplace list`. Check the output contract and side effects before changing versions.

To make changes, enable both OpenCode and Plugin Kit writes, and open a direct session with the active `plugin-kit.ts` server plugin in the OpenCode configuration's `plugins` folder. The UI asks for confirmation for one named plugin or marketplace. Changes apply to the current OS user across projects. Install uses the cached version at execution time. Marketplace update fetches new content and moves **all** installed plugins from that marketplace; partial updates are possible. There is no single-plugin update or commit lock. Avoid running another plugin manager at the same time.

The server checks the session, catalog and OpenCode permissions before calling the CLI with fixed arguments. If OpenCode asks, a separate one-time approval is required. Closing an approval leaves the request pending because rejecting it rejects all pending permissions in that session. Resolve the request in the session before retrying. No shell or raw CLI output is exposed. The executable runs as the server user with a limited environment. Only marketplace updates inherit the SSH agent socket; if interactive authentication is needed, use the terminal. After an interrupted operation, check the inventory before trying again. Reload from OpenCode if needed to activate changes.

Run `npm test` for the mock-backed command and permission tests. The app serves JavaScript directly; there is no compilation step.

## Choose a model

With `OPENCODE_ENABLED=1`, open the connected orchestrator or a linked, open task. Use **Modelo de la sesión** next to the message box. The picker lists enabled chat models for that session's OpenCode project. If a model offers effort variants, a second picker appears. A selection applies only to that session and should be made between turns. If you leave the picker at **Predeterminado de OpenCode**, OpenCode resolves the model for the session. An existing session keeps any model it already selected. When you send a task follow-up via the orchestrator, the orchestrator session uses its own model to handle the request.

Connect providers from OpenCode with `/connect` (or `opencode auth login`). To keep your default, leave your OpenCode configuration as it is. To change the default for new sessions without explicit selections, set the top-level `model` to your own `provider/model` ID in `opencode.json` or `opencode.jsonc`. Use the global file under `.config/opencode` in your home directory, or the file in the task workspace or orchestrator directory for a project-specific default. Manage provider credentials in OpenCode and keep them outside this repository. See the [OpenCode configuration guide](https://opencode.ai/docs/config/) and [model guide](https://opencode.ai/docs/models/).

## TODO: supply a task registry and orchestrator

1. **Publish the registry locally.** Write a JSON object with a `tasks` array to `tasks.json`. Replace the file atomically when tasks change. Each task has a unique ID in the form `T-<number>`, a `slot-<number>` slot, a `title`, `created` and `updated` timestamps in Unix seconds, and a `status` (`running`, `ready`, `blocked`, `stopped`, or `done`). Optional `prompt` is the original task brief; optional `standing: true` marks a recurring task. Do not reuse task IDs within an app state directory: saved session links use the task ID. The sidebar, board, waiting controls, and closed-task search use this registry. To show progress cards, write lines containing `task`, `kind: "update"`, and `text` to `feed/<slot>.jsonl`.
2. **Connect OpenCode V2.** Open a top-level session in `ORCHESTRATOR_DIR`, then start the PWA with `OPENCODE_ENABLED=1`. Exactly one unarchived top-level session in that directory is selected automatically. If there are several, place `{"sessionID":"ses_example"}` in `orchestrator.json` in the app state directory, replacing the example with your local session ID. You can use the chat with that session even before the registry writer is in place.
3. **Implement dispatch and forwarding in your orchestrator.** For each new task, create a top-level OpenCode session in the task's slot directory and start its dispatch message with `[T-101 task dispatch]` followed by a newline and the exact registry `prompt`. Replace the sample ID with the actual task ID. The PWA uses the marker to link each task to the right session. Preserve the original brief and timestamps, including when tasks are dispatched in the same second. Once linked, the task can show conversation history and pending requests, select a model, and send a prompt directly. The orchestrator must handle requests to forward follow-ups and to dispatch support tasks to the dedicated `slot-0` directory.
4. **Implement optional closing and support archive adapters.** For close, the app runs `TASK_COMMAND done <task-id>`. Your executable must update the local registry to `done` before returning; only then does the PWA archive the linked session. For resolutions, provide a script that accepts `search` (return a JSON array of `{id, symptom, cause, solution}` records) and `save -- <task-id> <symptom> <cause> <solution>` (return a JSON result). Without the script, the archive cannot save resolutions. Without the close executable, close is unavailable.

### Try the registry format without OpenCode

From the repository directory, after `npm ci`, run this in a second terminal or stop the first server. This creates a synthetic task outside the checkout and starts on a different port:

```sh
demo_dir=$(mktemp -d)
mkdir "$demo_dir/registry"
node -e 'const now = Math.floor(Date.now() / 1000); console.log(JSON.stringify({tasks:[{id:"T-101",slot:"slot-1",title:"Example task",status:"ready",created:now,updated:now}]}))' > "$demo_dir/registry/tasks.json"
TAREAS_STATE_DIR="$demo_dir" PORT=4187 npm start
```

Open <http://127.0.0.1:4187> and select **Tablero**. The task appears in **Para revisar** and can be moved to **En espera**. This example supplies no OpenCode session, so the task's conversation, model actions, and close remain unavailable.
