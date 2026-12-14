# Claude Code setup

Build once so there's a `dist/index.js` to point at:

```bash
cd /abs/path/to/servicenow-mcp
npm install && npm run build
```

## Option 1: point it at your .env

The least typing, and the secret stays in one file you already keep out of git.

```bash
claude mcp add servicenow \
  -e MCP_ENV_FILE=/abs/path/to/servicenow-mcp/.env \
  -- node /abs/path/to/servicenow-mcp/dist/index.js
```

`MCP_ENV_FILE` needs to be absolute. Claude Code starts the server from your project's directory, not this repo's, so a bare `.env` would be looked up in the wrong place and silently not found. You'd then get a config error about `SN_INSTANCE_URL`, which is at least not silent.

## Option 2: everything on the command line

```bash
claude mcp add servicenow \
  -e SN_INSTANCE_URL=https://dev12345.service-now.com \
  -e SN_AUTH_MODE=oauth \
  -e SN_CLIENT_ID=your-client-id \
  -e SN_CLIENT_SECRET=your-client-secret \
  -e MCP_LOG_FILE=/abs/path/to/servicenow-mcp/logs/servicenow-mcp.jsonl \
  -- node /abs/path/to/servicenow-mcp/dist/index.js
```

This writes the secret into Claude Code's config. With the default local scope that's your own user config, which is fine. Don't use `--scope project` with this variant: project scope writes `.mcp.json` into the repo you're in, and that file is meant to be committed.

## Read-only, for when you just want to look

```bash
claude mcp add servicenow-ro \
  -e MCP_ENV_FILE=/abs/path/to/servicenow-mcp/.env \
  -e MCP_READ_ONLY=true \
  -- node /abs/path/to/servicenow-mcp/dist/index.js
```

Variables passed with `-e` beat the ones in the env file, so this reuses your credentials and only flips the switch.

## Against the mock

```bash
claude mcp add servicenow-mock \
  -e SN_INSTANCE_URL=http://localhost:8080 \
  -e SN_AUTH_MODE=basic -e SN_USERNAME=mcp.agent -e SN_PASSWORD=anything \
  -- node /abs/path/to/servicenow-mcp/dist/index.js
```

Start the mock first (`npx tsx mock/server.ts` in this repo).

## Checking it worked

```bash
claude mcp list            # should show servicenow as connected
claude mcp get servicenow  # shows the command and env it will run with
```

Inside a session, `/mcp` lists the server and its tools. If it shows as failed, run the same `node .../dist/index.js` command yourself with the same variables; config errors go to stderr and are usually self-explanatory.

To remove it: `claude mcp remove servicenow`.
