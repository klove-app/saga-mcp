/**
 * Checks for the free-form saga_query tool. The query also always runs in a
 * READ ONLY transaction, so the engine rejects writes regardless; these checks
 * add clear messages and block the few things a read-only transaction still
 * allows (advancing generators) plus payroll tables unless unlocked.
 */
import { UserError } from './format.js';

/**
 * Tables holding employee personal data and pay (GDPR special care).
 * Blocked in saga_query unless SAGA_ALLOW_PAYROLL=1.
 */
export const PAYROLL_TABLES = [
  'SALARIATI', 'CALCULE', 'CALCULE_COL', 'CONCEDII', 'RETINERI', 'REVISAL_IST', 'INTRETINUTI',
  'PONTAJ', 'SPORURI', 'SAL_GR', 'ZILIERI', 'TICHETE', 'CONT_SAL', 'PRIME_S', 'DIURNE',
  'DU', 'DU_A', 'DU_DECES', 'DU_SAL', 'DU_SAL_C', 'DU_SOMAJ', 'D205_SAL', 'CV_AVANS',
];

const FORBIDDEN = [
  'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'UPSERT', 'EXECUTE', 'EXEC', 'ALTER', 'CREATE', 'DROP', 'RECREATE',
  'GRANT', 'REVOKE', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RELEASE', 'SET', 'DECLARE', 'TRUNCATE', 'COMMENT',
  'GEN_ID', 'NEXT', 'LOCK', 'BLOCK', 'RDB$SET_CONTEXT',
];

/** Removes string literals, quoted identifiers' contents and comments, for keyword scanning. */
export function stripSql(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    const n = sql[i + 1];
    if (c === '-' && n === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      out += ' ';
      continue;
    }
    if (c === '/' && n === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end < 0 ? sql.length : end + 2;
      out += ' ';
      continue;
    }
    if (c === "'") {
      i++;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") { i += 2; continue; }
        if (sql[i] === "'") { i++; break; }
        i++;
      }
      out += " '' ";
      continue;
    }
    if (c === '"') {
      const end = sql.indexOf('"', i + 1);
      out += ` ${sql.slice(i + 1, end < 0 ? sql.length : end)} `;
      i = end < 0 ? sql.length : end + 1;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

export function checkReadOnlySql(sql: string, opts: { allowPayroll: boolean }): string {
  const trimmed = sql.trim().replace(/;\s*$/, '');
  if (!trimmed) throw new UserError('Empty query.');
  const bare = stripSql(trimmed);
  if (bare.includes(';')) throw new UserError('Only one statement is allowed.');
  const upper = bare.toUpperCase();
  if (!/^\s*(SELECT|WITH)\b/.test(upper)) throw new UserError('Only SELECT (or WITH ... SELECT) queries are allowed.');
  const words = new Set(upper.match(/[A-Z_$][A-Z0-9_$]*/g) ?? []);
  for (const w of FORBIDDEN) {
    if (words.has(w)) throw new UserError(`The keyword ${w} is not allowed in a read-only query.`);
  }
  if (!opts.allowPayroll) {
    const hit = PAYROLL_TABLES.filter((t) => words.has(t));
    if (hit.length) {
      throw new UserError(
        `Payroll tables hold employees' personal data and are blocked by default (${hit.join(', ')}). ` +
          'The person running this server can unlock them with SAGA_ALLOW_PAYROLL=1.',
      );
    }
  }
  return trimmed;
}

/** Table names are interpolated into catalogue queries only after this check. */
export function checkIdentifier(name: string): string {
  const n = name.trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9_$]{0,62}$/.test(n)) throw new UserError(`Not a valid table name: "${name}"`);
  return n;
}
