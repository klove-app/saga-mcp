/**
 * Firebird access. Every read runs inside a READ ONLY transaction, so the
 * Firebird engine itself rejects any attempt to change data on that path.
 * Connections are opened per tool call and closed right after, so nothing
 * stays attached to the accountant's database while SAGA is in use.
 */
import Firebird from 'node-firebird';
import type { Config } from './config.js';
import { normalizeRow, type Row, UserError } from './format.js';

type Database = Firebird.Database;
type Transaction = Firebird.Transaction;

export type Params = unknown[];

export interface Q {
  /** Run a query and return normalised rows (lower-case keys, trimmed strings, ISO dates). */
  all(sql: string, params?: Params): Promise<Row[]>;
  one(sql: string, params?: Params): Promise<Row | undefined>;
  /** Run a query and return at most maxRows rows; `truncated` tells whether more existed. */
  limited(sql: string, params: Params, maxRows: number): Promise<{ rows: Row[]; truncated: boolean }>;
}

function attachOptions(cfg: Config, dbPath: string): Firebird.Options {
  return {
    host: cfg.host,
    port: cfg.port,
    database: dbPath,
    user: cfg.user,
    password: cfg.password,
    encoding: 'UTF8',
    lowercase_keys: false,
    blobAsText: true,
    wireCrypt: cfg.wireCrypt ? Firebird.WIRE_CRYPT_ENABLE : Firebird.WIRE_CRYPT_DISABLE,
    connectTimeout: cfg.connectTimeoutMs,
    retryConnectionInterval: 0,
  } as Firebird.Options;
}

/** Turns driver errors into messages that never contain the password. */
export function describeDbError(err: unknown, cfg: Config): string {
  let msg = err instanceof Error ? err.message : String(err);
  if (cfg.password) msg = msg.split(cfg.password).join('***');
  if (/ECONNREFUSED/i.test(msg)) {
    return `Cannot reach the Firebird server at ${cfg.host}:${cfg.port}. Is the SAGA Firebird service (e.g. Firebird30_Saga) running? (${msg})`;
  }
  if (/user name and password are not defined|Your user name and password/i.test(msg)) {
    return 'Firebird rejected the user name or password (check SAGA_FB_USER / SAGA_FB_PASSWORD).';
  }
  if (/shutdown/i.test(msg)) {
    return `The database is shut down (offline). SAGA or an administrator put it offline; it must be brought online first. (${msg})`;
  }
  return msg;
}

/**
 * Attach via the callback API so that, when the attach fails (wrong path,
 * wrong password, database offline), the half-open socket the driver created
 * can be closed; otherwise it would stay open for the life of the process.
 *
 * The connection is marked as detached first. Otherwise the driver treats the
 * close as a lost connection and, a second later, reconnects and attaches
 * again in the background: an attachment nobody owns, which keeps the process
 * alive and, if the database appears meanwhile (a test creating it), holds it
 * open.
 */
export function attachClosingOnError<T>(opts: object): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    (Firebird.attach as (o: object, cb: (err: unknown, db: T) => void) => void)(opts, (err, db) => {
      if (err) {
        try {
          const c = cnx as { _isDetach?: boolean; _retry_connection_id?: ReturnType<typeof setTimeout>; _socket?: { destroy(): void } } | undefined;
          if (c) {
            c._isDetach = true;
            clearTimeout(c._retry_connection_id);
            c._socket?.destroy();
          }
        } catch {
          /* ignore */
        }
        reject(err);
      } else resolve(db);
    });
    // The driver creates the connection synchronously inside attach().
    const cnx = (Firebird as unknown as { connection?: unknown }).connection;
  });
}

async function attach(cfg: Config, dbPath: string): Promise<Database> {
  return attachClosingOnError<Database>(attachOptions(cfg, dbPath));
}

function makeQ(tr: Transaction, cfg: Config): Q {
  const opts = { showPersonalIds: cfg.showPersonalIds };
  const all = async (sql: string, params: Params = []) => {
    const rows = (await tr.queryAsync(sql, params as any[])) as Row[] | Row | undefined;
    const arr = Array.isArray(rows) ? rows : rows ? [rows] : [];
    return arr.map((r) => normalizeRow(r, opts));
  };
  return {
    all,
    one: async (sql, params = []) => (await all(sql, params))[0],
    limited: async (sql, params, maxRows) => {
      const st = await tr.newStatementAsync(sql);
      try {
        await st.executeAsync(tr, params as any[]);
        const fetched = (await st.fetchAsync(tr, maxRows + 1)) as unknown[] | { data?: unknown[] } | undefined;
        const raw: unknown[] = Array.isArray(fetched) ? fetched : fetched?.data ?? [];
        // Statement fetches return positional arrays; name them from the output metadata.
        const out = ((st as unknown as { output?: { alias?: string; field?: string }[] }).output ?? []);
        const names = out.map((o, i) => o.alias || o.field || `COL${i + 1}`);
        const toRow = (r: unknown): Row => {
          if (!Array.isArray(r)) return r as Row;
          const o: Row = {};
          r.forEach((v, i) => {
            let k = names[i] ?? `COL${i + 1}`;
            while (k in o) k += '_';
            o[k] = typeof v === 'function' ? '<blob>' : v;
          });
          return o;
        };
        return {
          rows: raw.slice(0, maxRows).map((r) => normalizeRow(toRow(r), opts)),
          truncated: raw.length > maxRows,
        };
      } finally {
        await st.dropAsync().catch(() => undefined);
      }
    },
  };
}

/** Runs fn in a consistent-snapshot, read-only transaction. */
export async function withRead<T>(cfg: Config, dbPath: string, fn: (q: Q) => Promise<T>): Promise<T> {
  let db: Database | undefined;
  try {
    db = await attach(cfg, dbPath);
    const tr = await db.transactionAsync({ isolation: Firebird.ISOLATION_REPEATABLE_READ, readOnly: true, wait: true, waitTimeout: 10 });
    try {
      return await fn(makeQ(tr, cfg));
    } finally {
      await tr.rollbackAsync().catch(() => undefined);
    }
  } catch (e) {
    if (e instanceof UserError) throw e;
    throw new UserError(describeDbError(e, cfg));
  } finally {
    if (db) await db.detachAsync().catch(() => undefined);
  }
}

export interface WriteTx {
  q: Q;
  /** Execute a statement that changes data (only used by the experimental write tools). */
  exec(sql: string, params?: Params): Promise<Row[]>;
}

/**
 * Runs fn in a read-write transaction. If `commit` is false (dry run) or fn
 * throws, everything is rolled back. Only the experimental write tools use this.
 */
export async function withWrite<T>(cfg: Config, dbPath: string, commit: boolean, fn: (tx: WriteTx) => Promise<T>): Promise<T> {
  let db: Database | undefined;
  try {
    db = await attach(cfg, dbPath);
    const tr = await db.transactionAsync({ isolation: Firebird.ISOLATION_REPEATABLE_READ, readOnly: false, wait: true, waitTimeout: 10 });
    let done = false;
    try {
      const q = makeQ(tr, cfg);
      const result = await fn({ q, exec: (sql, params = []) => q.all(sql, params) });
      if (commit) {
        await tr.commitAsync();
        done = true;
      }
      return result;
    } finally {
      if (!done) await tr.rollbackAsync().catch(() => undefined);
    }
  } catch (e) {
    if (e instanceof UserError) throw e;
    throw new UserError(describeDbError(e, cfg));
  } finally {
    if (db) await db.detachAsync().catch(() => undefined);
  }
}

/**
 * Full logical backup through the Firebird Services API (same as gbak -b),
 * written by the server to `backupPath` on the server's own disk.
 */
export async function backupDatabase(cfg: Config, dbPath: string, backupPath: string): Promise<string[]> {
  let svc: Firebird.ServiceManager | undefined;
  try {
    svc = await attachClosingOnError<Firebird.ServiceManager>({
      // the driver's connect handshake needs a database name even for the service manager
      database: dbPath,
      host: cfg.host,
      port: cfg.port,
      user: cfg.user,
      password: cfg.password,
      wireCrypt: cfg.wireCrypt ? Firebird.WIRE_CRYPT_ENABLE : Firebird.WIRE_CRYPT_DISABLE,
      manager: true,
    });
    const stream = await svc.backupAsync({ database: dbPath, files: backupPath, verbose: true, optread: 'byline' } as any);
    const lines: string[] = [];
    await new Promise<void>((resolve, reject) => {
      stream.on('data', (d: unknown) => {
        const s = typeof d === 'string' ? d : Buffer.isBuffer(d) ? d.toString('utf8') : JSON.stringify(d);
        lines.push(s);
      });
      stream.on('end', () => resolve());
      stream.on('error', (e: unknown) => reject(e));
    });
    const tail = lines.join('\n');
    // gbak's last verbose line confirms a complete backup file.
    if (!/closing file, committing, and finishing/i.test(tail)) {
      throw new Error(`Backup did not report completion: ${tail.slice(-500) || '(no output)'}`);
    }
    return lines;
  } catch (e) {
    throw new UserError(`Backup failed, nothing was written to SAGA: ${describeDbError(e, cfg)}`);
  } finally {
    if (svc) await svc.detachAsync().catch(() => undefined);
  }
}
