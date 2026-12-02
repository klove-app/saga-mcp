/**
 * Configuration comes only from environment variables (and the
 * --enable-writes command-line flag). Secrets are never logged or echoed
 * back to the MCP client.
 */

export interface FirmEntry {
  /** Short code the user and the model use to pick a firm, e.g. "0001". */
  code: string;
  /** Path to the firm's Firebird database as the Firebird SERVER sees it. */
  dbPath: string;
}

export interface Config {
  host: string;
  port: number;
  user: string;
  password: string;
  wireCrypt: boolean;
  connectTimeoutMs: number;
  /** SAGA installation folder, scanned for firm sub-folders (optional). */
  sagaRoot?: string;
  /** Firms given explicitly via SAGA_DB / SAGA_FIRMS. */
  firms: FirmEntry[];
  defaultFirm?: string;
  maxRows: number;
  allowPayroll: boolean;
  showPersonalIds: boolean;
  writes: {
    enabled: boolean;
    /** Folder for backups, as the Firebird server sees it. Defaults to the firm folder. */
    backupDir?: string;
  };
}

function bool(v: string | undefined): boolean {
  if (!v) return false;
  return ['1', 'true', 'yes', 'on', 'da'].includes(v.trim().toLowerCase());
}

function int(v: string | undefined, def: number, name: string): number {
  if (v === undefined || v.trim() === '') return def;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
  return n;
}

/**
 * SAGA_FIRMS format: "0001=C:\SAGA C.3.0\0001\cont_baza.fdb;0002=C:\...\cont_baza.fdb"
 * (separator ";" or a new line). SAGA_DB is a shortcut for one firm.
 */
export function parseFirms(spec: string | undefined, single: string | undefined): FirmEntry[] {
  const out: FirmEntry[] = [];
  if (single && single.trim()) {
    out.push({ code: firmCodeFromPath(single.trim()), dbPath: single.trim() });
  }
  if (spec && spec.trim()) {
    for (const part of spec.split(/[;\n]/)) {
      const p = part.trim();
      if (!p) continue;
      const eq = p.indexOf('=');
      if (eq <= 0) throw new Error(`SAGA_FIRMS entry must look like CODE=PATH, got "${p}"`);
      out.push({ code: p.slice(0, eq).trim(), dbPath: p.slice(eq + 1).trim() });
    }
  }
  const seen = new Set<string>();
  for (const f of out) {
    if (seen.has(f.code.toUpperCase())) throw new Error(`Firm code "${f.code}" is configured twice`);
    seen.add(f.code.toUpperCase());
  }
  return out;
}

/** "C:\SAGA C.3.0\0001\cont_baza.fdb" -> "0001"; falls back to "default". */
export function firmCodeFromPath(p: string): string {
  const parts = p.split(/[\\/]+/).filter(Boolean);
  if (parts.length >= 2) return parts[parts.length - 2];
  return 'default';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv): Config {
  const password = env.SAGA_FB_PASSWORD ?? env.ISC_PASSWORD ?? '';
  const cfg: Config = {
    host: env.SAGA_FB_HOST?.trim() || '127.0.0.1',
    port: int(env.SAGA_FB_PORT, 3050, 'SAGA_FB_PORT'),
    user: env.SAGA_FB_USER?.trim() || env.ISC_USER?.trim() || 'SYSDBA',
    password,
    wireCrypt: !['0', 'false', 'off', 'disabled', 'no'].includes((env.SAGA_FB_WIRECRYPT ?? '').trim().toLowerCase()),
    connectTimeoutMs: int(env.SAGA_FB_CONNECT_TIMEOUT_MS, 10000, 'SAGA_FB_CONNECT_TIMEOUT_MS'),
    sagaRoot: env.SAGA_ROOT?.trim() || undefined,
    firms: parseFirms(env.SAGA_FIRMS, env.SAGA_DB),
    defaultFirm: env.SAGA_DEFAULT_FIRM?.trim() || undefined,
    maxRows: Math.min(int(env.SAGA_MAX_ROWS, 500, 'SAGA_MAX_ROWS'), 5000),
    allowPayroll: bool(env.SAGA_ALLOW_PAYROLL),
    showPersonalIds: bool(env.SAGA_SHOW_PERSONAL_IDS),
    writes: {
      enabled: bool(env.SAGA_MCP_ENABLE_WRITES) || argv.includes('--enable-writes'),
      backupDir: env.SAGA_BACKUP_DIR?.trim() || undefined,
    },
  };
  return cfg;
}

/** Problems that stop the server from doing anything useful. */
export function configProblems(cfg: Config): string[] {
  const p: string[] = [];
  if (!cfg.password) p.push('SAGA_FB_PASSWORD is not set (the Firebird password chosen when SAGA was installed).');
  if (!cfg.sagaRoot && cfg.firms.length === 0) {
    p.push('Set SAGA_DB (path to one cont_baza.fdb), SAGA_FIRMS (several firms) or SAGA_ROOT (the SAGA folder, e.g. C:\\SAGA C.3.0).');
  }
  return p;
}
