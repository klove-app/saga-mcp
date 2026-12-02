#!/usr/bin/env node
/**
 * saga-mcp — unofficial MCP server for SAGA C. databases (stdio transport).
 * stdout carries the MCP protocol; diagnostics go to stderr only.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { configProblems, loadConfig } from './config.js';
import { listFirms } from './firms.js';
import { buildServer, VERSION } from './server.js';

const HELP = `saga-mcp ${VERSION} — unofficial MCP server for SAGA C. (Firebird) databases

Usage: saga-mcp [--enable-writes] [--check] [--help] [--version]

Environment:
  SAGA_FB_PASSWORD     Firebird password (required; set when SAGA was installed)
  SAGA_FB_USER         Firebird user (default SYSDBA)
  SAGA_FB_HOST         Firebird server host (default 127.0.0.1)
  SAGA_FB_PORT         Firebird server port (default 3050)
  SAGA_DB              Path to one firm's cont_baza.fdb, as the server sees it
  SAGA_FIRMS           Several firms: CODE=PATH;CODE=PATH
  SAGA_ROOT            SAGA folder to scan for firms (e.g. C:\\SAGA C.3.0)
  SAGA_DEFAULT_FIRM    Firm code used when a tool call names none
  SAGA_MAX_ROWS        Row cap per tool call (default 500, max 5000)
  SAGA_ALLOW_PAYROLL   1 = allow payroll tables in saga_query (personal data!)
  SAGA_SHOW_PERSONAL_IDS 1 = do not mask personal numeric codes (CNP)
  SAGA_FB_WIRECRYPT    0 = disable Firebird wire encryption (default on)
  SAGA_MCP_ENABLE_WRITES 1 = enable EXPERIMENTAL write tools (same as --enable-writes)
  SAGA_BACKUP_DIR      Folder for backups before writes (server side; default: firm folder)

--check  connects to every configured firm, prints a short report and exits.
`;

async function check() {
  const cfg = loadConfig();
  const problems = configProblems(cfg);
  if (problems.length) {
    for (const p of problems) process.stderr.write(`config: ${p}\n`);
    process.exit(2);
  }
  const { withRead } = await import('./db.js');
  const firms = listFirms(cfg);
  if (!firms.length) process.stderr.write('No firms found.\n');
  let failed = 0;
  for (const f of firms) {
    try {
      const r = await withRead(cfg, f.dbPath, (q) =>
        q.one(`SELECT RDB$GET_CONTEXT('SYSTEM','ENGINE_VERSION') AS V, (SELECT COUNT(*) FROM REGISTRU) AS N FROM RDB$DATABASE`),
      );
      process.stderr.write(`OK   ${f.code}  ${f.dbPath}  (Firebird ${r?.v}, ${r?.n} ledger rows)\n`);
    } catch (e) {
      failed++;
      process.stderr.write(`FAIL ${f.code}  ${f.dbPath}  ${(e as Error).message}\n`);
    }
  }
  process.stderr.write(`Write tools: ${cfg.writes.enabled ? 'ENABLED (experimental)' : 'disabled'}\n`);
  process.exit(failed ? 1 : 0);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(HELP);
    return;
  }
  if (args.includes('--version')) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (args.includes('--check')) return check();

  const cfg = loadConfig();
  for (const p of configProblems(cfg)) process.stderr.write(`saga-mcp: ${p}\n`);
  if (cfg.writes.enabled) process.stderr.write('saga-mcp: EXPERIMENTAL write tools are ENABLED.\n');
  const server = buildServer(cfg);
  await server.connect(new StdioServerTransport());
}

// The Firebird driver can throw from socket callbacks; keep the stdio server
// alive (each tool call uses its own connection) and report on stderr.
process.on('uncaughtException', (e) => {
  process.stderr.write(`saga-mcp: unexpected error: ${(e as Error).message}\n`);
});

main().catch((e) => {
  process.stderr.write(`saga-mcp: ${(e as Error).message}\n`);
  process.exit(1);
});
