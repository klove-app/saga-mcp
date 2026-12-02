/**
 * Firm discovery. SAGA keeps each firm in its own folder under the SAGA
 * installation (e.g. C:\SAGA C.3.0\0001\cont_baza.fdb). When SAGA_ROOT is set
 * and this server runs on the same PC, those folders are found automatically;
 * otherwise firms come from SAGA_DB / SAGA_FIRMS.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Config, FirmEntry } from './config.js';
import { UserError } from './format.js';

export interface Firm extends FirmEntry {
  source: 'configured' | 'scanned';
}

export function scanSagaRoot(root: string): FirmEntry[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: FirmEntry[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = path.join(root, e.name);
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir);
    } catch {
      continue;
    }
    const db = files.find((f) => f.toLowerCase() === 'cont_baza.fdb');
    if (db) out.push({ code: e.name, dbPath: path.join(dir, db) });
  }
  return out.sort((a, b) => a.code.localeCompare(b.code));
}

export function listFirms(cfg: Config): Firm[] {
  const firms: Firm[] = cfg.firms.map((f) => ({ ...f, source: 'configured' as const }));
  if (cfg.sagaRoot) {
    const known = new Set(firms.map((f) => f.code.toUpperCase()));
    for (const f of scanSagaRoot(cfg.sagaRoot)) {
      if (!known.has(f.code.toUpperCase())) firms.push({ ...f, source: 'scanned' });
    }
  }
  return firms;
}

export function resolveFirm(cfg: Config, code?: string): Firm {
  const firms = listFirms(cfg);
  if (firms.length === 0) {
    throw new UserError(
      cfg.sagaRoot
        ? `No firm folders with cont_baza.fdb were found under SAGA_ROOT (${cfg.sagaRoot}). If the Firebird server is on another PC, use SAGA_FIRMS instead.`
        : 'No SAGA database is configured (SAGA_DB, SAGA_FIRMS or SAGA_ROOT).',
    );
  }
  const wanted = code?.trim() || cfg.defaultFirm;
  if (!wanted) {
    if (firms.length === 1) return firms[0];
    throw new UserError(`Several firms are available; pass "firm" (one of: ${firms.map((f) => f.code).join(', ')}).`);
  }
  const f = firms.find((x) => x.code.toUpperCase() === wanted.toUpperCase());
  if (!f) throw new UserError(`Unknown firm "${wanted}". Available: ${firms.map((x) => x.code).join(', ')}.`);
  return f;
}
