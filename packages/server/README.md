# @piwitests/server

Run the self-hosted [Piwi](https://piwitests.dev) server — a permanent
home for your Playwright test results — with a single command, no Docker required.

> **Docker is the recommended way to run Piwi in production** (pinned runtime, isolated
> environment): see the [deployment guide](https://piwitests.dev/operate/deployment). This
> npm package is a low-friction path for a quick local run or environments where Docker
> isn't available.

## Requirements

- Node.js **22+**

## Quick start

```bash
npx @piwitests/server
```

Then open `http://localhost:3000`.

The server creates a `.data/` directory **in your current working directory** to hold the
SQLite database (`.data/piwi.db`) and file storage (`.data/storage/` — HTML reports,
traces, attachments). Name a folder of its own to keep your data wherever you start it from:

```bash
npx @piwitests/server --data-dir ./piwi-data
```

| Option | Description |
|---|---|
| `--port <port>` | The port to listen on (default: `PORT`, else `3000`) |
| `--host <address>` | The address to listen on (default: `HOST`, else `127.0.0.1`) |
| `--data-dir <dir>` | The folder of the database (`piwi.db`) and the files (`storage/`), created when missing |
| `-v`, `--version` | Print the version |
| `-h`, `--help` | Show the options |

`piwi-server` exits with `2` on an option it does not know or a port that is none, and with `1` when it cannot start,
such as on a port another program has.

## Keep an instance: pin its version

`npx @piwitests/server` can fetch a newer release than the one your data comes from. A new version migrates the
database as it starts, and an older one does not run on it afterwards, so name the version:

<!-- x-release-please-start-version -->

```bash
npx @piwitests/server@0.87.0
```

<!-- x-release-please-end -->

or install it as a dependency, pinned by your lockfile, and add a script:

```bash
npm install @piwitests/server
```

```json
{
  "scripts": {
    "piwi": "piwi-server"
  }
}
```

Before you move to a newer version, stop the server and [back up](https://piwitests.dev/operate/backup-restore) its
data folder: the backup is the only way back ([upgrading](https://piwitests.dev/operate/upgrading)).

## Configuration

Everything but the options above is an environment variable, the same as the Docker image's. `PORT`
(default `3000`) sets the listen port too; the others are `PIWI_*` variables
documented — with its default and whether the Settings UI can override it — in the
[configuration reference](https://piwitests.dev/reference/configuration). Most deployments set at
least `PIWI_SECRET_KEY`, the master key for encrypting secrets stored in the database
(such as AI API keys and SCM tokens). Unset, saving any of those credentials fails, so set it in any
real deployment. Generate one with:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Enable multi-user access with `PIWI_AUTH_ENABLED=true` plus `PIWI_AUTH_SECRET`, and
point at PostgreSQL with `PIWI_DATABASE_URL`.

Set variables the usual way for your shell — for example, on a different port:

```bash
# Linux / macOS
PORT=8080 npx @piwitests/server
```

```powershell
# Windows (PowerShell)
$env:PORT='8080'; npx @piwitests/server
```

The server listens on `127.0.0.1` only: with authentication off, anyone who reaches the port is an
administrator. To serve other machines, set `HOST=0.0.0.0` only after the first steps of the
[production checklist](https://piwitests.dev/operate/production-checklist#before-you-expose-it):
authentication with `PIWI_AUTH_ENABLED=true`, `PIWI_AUTH_SECRET` and `PIWI_SETUP_TOKEN`, the encryption
key, and HTTPS in front, since browser sign-in over plain `http://` works only on `localhost`. Started with another
`HOST` and authentication off, the server says so in a warning as it starts.

## Sending results

Add the [`@piwitests/reporter`](https://www.npmjs.com/package/@piwitests/reporter) to your
Playwright project and point it at this server — see the
[getting started guide](https://piwitests.dev/guide/getting-started).

## The Runs window on a suite

`npx @piwitests/reporter runs`, in a Playwright project, runs its suite once in the
[Runs window](https://piwitests.dev/features/desktop-runs-window#without-the-desktop-app): every worker's page live
and the run's timeline. That command loads this package's `runs` module from the project, or fetches this package
with `npx` after asking; `piwi-server runs` is the form it runs then. The server it starts reads none of the shell's
`PIWI_*` settings, and nothing is kept after the command ends. In CI, or with its output
going to no terminal, the window closes with the run. While the desktop app runs, the command hands the
run to the app's own Runs window instead, and starts no server. It exits with the run's own code, and with `2` when it
ran nothing.

## License

[FSL-1.1-MIT](LICENSE) (fair source): free to use, self-host and modify, at work too. It rules out offering Piwi, or a
product built from it, as a commercial product or service that competes with it. Each release becomes MIT two years
after it is published. See [License](https://piwitests.dev/guide/license).
