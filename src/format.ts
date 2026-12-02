/** Value normalisation, rounding, personal-data masking and text helpers. */

export type Row = Record<string, unknown>;

const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * node-firebird builds DATE values as local-midnight JS Dates, so they must be
 * formatted with local getters (toISOString would shift them by the UTC offset).
 */
export function formatDate(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function formatDateTime(d: Date): string {
  const base = formatDate(d);
  const t = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  return t === '00:00:00' ? base : `${base} ${t}`;
}

/** Round to 2 decimals, avoiding -0 and float noise. */
export function r2(n: number): number {
  const v = Math.round((n + Number.EPSILON * Math.sign(n)) * 100) / 100;
  return Object.is(v, -0) ? 0 : v;
}

export function r3(n: number): number {
  const v = Math.round(n * 1000) / 1000;
  return Object.is(v, -0) ? 0 : v;
}

/** Romanian personal numeric code (CNP) checksum. */
export function isCnp(s: string): boolean {
  if (!/^[1-9]\d{12}$/.test(s)) return false;
  const w = '279146358279';
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(s[i]) * Number(w[i]);
  let c = sum % 11;
  if (c === 10) c = 1;
  return c === Number(s[12]);
}

export function maskCnp(s: string): string {
  return `${s[0]}${'*'.repeat(10)}${s.slice(-2)}`;
}

/** Masks every valid CNP found in a string (whole value or embedded). */
export function maskPersonalIds(s: string): string {
  return s.replace(/(?<!\d)[1-9]\d{12}(?!\d)/g, (m) => (isCnp(m) ? maskCnp(m) : m));
}

export interface NormalizeOptions {
  showPersonalIds: boolean;
}

export function normalizeValue(v: unknown, opts: NormalizeOptions): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') {
    const t = v.replace(/\s+$/u, '');
    return opts.showPersonalIds ? t : maskPersonalIds(t);
  }
  if (v instanceof Date) return formatDateTime(v);
  if (typeof v === 'bigint') return Number(v);
  if (Buffer.isBuffer(v)) return `<binary ${v.length} bytes>`;
  return v;
}

/** Trims padded strings, formats dates, lower-cases column names. */
export function normalizeRow(row: Row, opts: NormalizeOptions): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) out[k.trim().toLowerCase()] = normalizeValue(v, opts);
  return out;
}

/** "2026-02-01" -> Date at local midnight (what the driver expects for DATE params). */
export function parseIsoDate(s: string, field = 'date'): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (!m) throw new UserError(`${field} must be in YYYY-MM-DD format, got "${s}"`);
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (d.getFullYear() !== Number(m[1]) || d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3])) {
    throw new UserError(`${field} is not a valid calendar date: "${s}"`);
  }
  return d;
}

export function todayIso(): string {
  return formatDate(new Date());
}

/** Error whose message is safe and useful to show to the model/user. */
export class UserError extends Error {}

/**
 * SAGA databases use the WIN1252 character set, which has no ă, ș, ț.
 * Text we write is folded to what WIN1252 can store; anything else becomes "?".
 */
const RO_FOLD: Record<string, string> = {
  'ă': 'a', 'Ă': 'A', 'ș': 's', 'Ș': 'S', 'ş': 's', 'Ş': 'S', 'ț': 't', 'Ț': 'T', 'ţ': 't', 'Ţ': 'T',
};
const WIN1252_EXTRA = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ');

export function toWin1252Safe(s: string): string {
  let out = '';
  for (const ch of s.normalize('NFC')) {
    const f = RO_FOLD[ch];
    if (f) { out += f; continue; }
    const cp = ch.codePointAt(0)!;
    if (cp < 0x80 || (cp >= 0xa0 && cp <= 0xff) || WIN1252_EXTRA.has(ch)) { out += ch; continue; }
    const base = ch.normalize('NFD').replace(/[̀-ͯ]/g, '');
    out += base.length === 1 && base.codePointAt(0)! < 0x80 ? base : '?';
  }
  return out;
}

export function clip(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max);
}

/** Splits a debit/credit net into the two balance columns used in Romanian reports. */
export function splitNet(net: number): { debit: number; credit: number } {
  const n = r2(net);
  return n >= 0 ? { debit: n, credit: 0 } : { debit: 0, credit: -n };
}
