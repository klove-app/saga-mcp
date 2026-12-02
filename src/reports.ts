/**
 * Read-only reports over a SAGA database. Every function takes a Q bound to
 * a READ ONLY transaction (see db.ts) and returns plain JSON-able objects.
 *
 * SAGA facts these rely on (observed on real SAGA C. 3.0 databases):
 *  - REGISTRU is the general ledger: one row = one debit/credit pair
 *    (CONT_D, CONT_C, SUMA). Compound entries ("421 = %") are stored as a
 *    header row whose other side is the placeholder account '%', followed by
 *    one-sided detail rows whose other side is blank. So a side counts only
 *    when it is neither blank nor '%'; with that rule every note balances.
 *  - All rows count towards balances, whatever VALIDAT holds.
 *  - CONTURI holds the chart of accounts plus opening balances at the take-over
 *    date (DEB_INIT/CRED_INIT) and turnovers before take-over (DEB_PREC/CRED_PREC).
 *  - INTRARI/INTR_DET = purchase documents, IESIRI/IES_DET = sales documents,
 *    VALIDAT='V' when posted; NEACHITAT = amount still unpaid.
 *  - NOTE_FACTURI links a payment (ID_NOTA in REGISTRU) to an invoice (ID_FACTURA).
 *  - MISCARI = stock movements (positive in, negative out), PRET = cost price.
 *  - Text columns are often padded with trailing spaces; values are trimmed on output.
 */
import type { Q, Params } from './db.js';
import { formatDate, parseIsoDate, r2, r3, splitNet, type Row, UserError } from './format.js';

export type MatchMode = 'account' | 'prefix';

/** SQL condition for "column belongs to account a" plus its parameters. */
export function accountCond(col: string, account: string, mode: MatchMode): { sql: string; params: Params } {
  const a = account.trim();
  if (!a) throw new UserError('account must not be empty');
  if (mode === 'prefix') return { sql: `${col} STARTING WITH ?`, params: [a] };
  return { sql: `(${col} = ? OR ${col} STARTING WITH ?)`, params: [a, `${a}.`] };
}

function num(v: unknown): number {
  return typeof v === 'number' ? v : v === null || v === undefined ? 0 : Number(v);
}

function dateRange(from?: string, to?: string): { from: Date; to: Date; fromS: string; toS: string } {
  if (!from || !to) throw new UserError('date_from and date_to are required (YYYY-MM-DD).');
  const f = parseIsoDate(from, 'date_from');
  const t = parseIsoDate(to, 'date_to');
  if (f > t) throw new UserError('date_from is after date_to.');
  return { from: f, to: t, fromS: formatDate(f), toS: formatDate(t) };
}

export function clampLimit(limit: number | undefined, max: number, def = 100): number {
  const l = limit ?? def;
  if (!Number.isInteger(l) || l < 1) throw new UserError('limit must be a positive integer');
  return Math.min(l, max);
}

// ---------------------------------------------------------------- firm info

export async function firmInfo(q: Q) {
  const soc = await q.one(
    `SELECT FIRST 1 DATA_INCH, DATA_PREL, LOCALITATE, JUDET, COD_CAEN, MICRO, PLATA_TVA, IS_TVAI, NEINTEGRAT FROM SOCIET`,
  );
  const reg = await q.one(`SELECT MIN(DATA) AS FIRST_DATE, MAX(DATA) AS LAST_DATE, COUNT(*) AS ENTRIES FROM REGISTRU`);
  const lastClose = await q.one(
    `SELECT FIRST 1 AN_I AS YEAR_CLOSED, LUNA_I AS MONTH_CLOSED FROM INCHIDERI ORDER BY AN_I DESC, LUNA_I DESC`,
  ).catch(() => undefined);
  const counts = await q.one(
    `SELECT (SELECT COUNT(*) FROM INTRARI) AS PURCHASE_DOCS, (SELECT COUNT(*) FROM IESIRI) AS SALES_DOCS,
            (SELECT COUNT(*) FROM FURNIZORI) AS SUPPLIERS, (SELECT COUNT(*) FROM CLIENTI) AS CUSTOMERS,
            (SELECT COUNT(*) FROM CONTURI) AS ACCOUNTS, (SELECT COUNT(*) FROM ARTICOLE) AS ARTICLES
       FROM RDB$DATABASE`,
  );
  const engine = await q.one(`SELECT RDB$GET_CONTEXT('SYSTEM','ENGINE_VERSION') AS FIREBIRD_VERSION FROM RDB$DATABASE`);
  return {
    closed_through: soc?.data_inch ?? null,
    closed_through_note: 'SAGA refuses documents dated on or before this date (last accounting close).',
    takeover_date: soc?.data_prel ?? null,
    locality: soc?.localitate ?? null,
    county: soc?.judet ?? null,
    caen: soc?.cod_caen ?? null,
    micro_enterprise: soc ? num(soc.micro) === 1 : null,
    vat_payer: soc ? num(soc.plata_tva) === 1 : null,
    vat_on_collection: soc ? num(soc.is_tvai) === 1 : null,
    last_month_close: lastClose ?? null,
    ledger: reg,
    counts,
    firebird_version: engine?.firebird_version ?? null,
  };
}

// ---------------------------------------------------------------- chart of accounts

export async function listAccounts(q: Q, a: { prefix?: string; search?: string; limit?: number }, maxRows: number) {
  const where: string[] = ["CONT <> '%'"];
  const params: Params = [];
  if (a.prefix) { where.push('CONT STARTING WITH ?'); params.push(a.prefix.trim()); }
  if (a.search) { where.push('(DENUMIRE CONTAINING ? OR CONT CONTAINING ?)'); params.push(a.search, a.search); }
  const limit = clampLimit(a.limit, maxRows, 500);
  const sql = `SELECT CONT AS ACCOUNT, DENUMIRE AS NAME, TIP AS TYPE, COD_VALUTA AS CURRENCY, BLOCAT AS BLOCKED
                 FROM CONTURI ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY CONT`;
  const { rows, truncated } = await q.limited(sql, params, limit);
  return {
    type_legend: { A: 'activ (debit balance)', P: 'pasiv (credit balance)', B: 'bifunctional' },
    accounts: rows.map((r) => ({ ...r, blocked: num(r.blocked) === 1 })),
    truncated,
  };
}

// ---------------------------------------------------------------- trial balance

interface Acc {
  d0: number; c0: number; // before the year of date_from (and opening balances)
  d1: number; c1: number; // from 1 January to the day before date_from
  d2: number; c2: number; // within [date_from, date_to]
}

export type BalanceLevel = 'analytic' | 'synthetic' | 'group3';

function rollupKey(acc: string, level: BalanceLevel): string {
  if (level === 'analytic') return acc;
  const syn = acc.split('.')[0];
  return level === 'synthetic' ? syn : syn.slice(0, 3);
}

export async function trialBalance(
  q: Q,
  a: { date_from: string; date_to: string; prefix?: string; level?: BalanceLevel; include_zero?: boolean },
) {
  const { from, to, fromS, toS } = dateRange(a.date_from, a.date_to);
  const level = a.level ?? 'synthetic';
  const ys = new Date(from.getFullYear(), 0, 1);
  const pf = a.prefix?.trim();
  const pfD = pf ? ' AND CONT_D STARTING WITH ?' : '';
  const pfC = pf ? ' AND CONT_C STARTING WITH ?' : '';
  const sql = `
    SELECT ACC, SUM(D0) AS D0, SUM(C0) AS C0, SUM(D1) AS D1, SUM(C1) AS C1, SUM(D2) AS D2, SUM(C2) AS C2 FROM (
      SELECT TRIM(CONT_D) AS ACC,
             IIF(DATA < ?, SUMA, 0) AS D0, CAST(0 AS NUMERIC(18,2)) AS C0,
             IIF(DATA >= ? AND DATA < ?, SUMA, 0) AS D1, CAST(0 AS NUMERIC(18,2)) AS C1,
             IIF(DATA >= ?, SUMA, 0) AS D2, CAST(0 AS NUMERIC(18,2)) AS C2
        FROM REGISTRU WHERE CONT_D NOT IN ('', '%') AND DATA <= ?${pfD}
      UNION ALL
      SELECT TRIM(CONT_C), 0, IIF(DATA < ?, SUMA, 0), 0, IIF(DATA >= ? AND DATA < ?, SUMA, 0), 0, IIF(DATA >= ?, SUMA, 0)
        FROM REGISTRU WHERE CONT_C NOT IN ('', '%') AND DATA <= ?${pfC}
    ) GROUP BY ACC`;
  const p1: Params = [ys, ys, from, from, to, ...(pf ? [pf] : [])];
  const p2: Params = [ys, ys, from, from, to, ...(pf ? [pf] : [])];
  const mov = await q.all(sql, [...p1, ...p2]);

  const accounts = await q.all(
    `SELECT TRIM(CONT) AS CONT, DENUMIRE, TIP, DEB_INIT, CRED_INIT, DEB_PREC, CRED_PREC FROM CONTURI${pf ? ' WHERE CONT STARTING WITH ?' : ''}`,
    pf ? [pf] : [],
  );
  const soc = await q.one(`SELECT FIRST 1 DATA_PREL FROM SOCIET`).catch(() => undefined);
  const takeoverYear = soc?.data_prel ? new Date(parseIsoDate(String(soc.data_prel)).getTime() + 86400000).getFullYear() : undefined;
  const openingsAreThisYear = takeoverYear !== undefined && takeoverYear === from.getFullYear();

  const names = new Map<string, Row>();
  const byAcc = new Map<string, Acc>();
  const get = (k: string) => {
    let v = byAcc.get(k);
    if (!v) { v = { d0: 0, c0: 0, d1: 0, c1: 0, d2: 0, c2: 0 }; byAcc.set(k, v); }
    return v;
  };
  for (const c of accounts) {
    const k = String(c.cont);
    names.set(k, c);
    const init = { d: num(c.deb_init), c: num(c.cred_init) };
    const prec = { d: num(c.deb_prec), c: num(c.cred_prec) };
    if (init.d || init.c || prec.d || prec.c) {
      const v = get(k);
      v.d0 += init.d; v.c0 += init.c;
      if (openingsAreThisYear) { v.d1 += prec.d; v.c1 += prec.c; } else { v.d0 += prec.d; v.c0 += prec.c; }
    }
  }
  for (const m of mov) {
    const v = get(String(m.acc));
    v.d0 += num(m.d0); v.c0 += num(m.c0); v.d1 += num(m.d1); v.c1 += num(m.c1); v.d2 += num(m.d2); v.c2 += num(m.c2);
  }

  // Balances are computed per stored account (usually analytic), then summed
  // per reporting key with debit and credit balances kept apart.
  interface Line {
    account: string; od: number; oc: number; pd: number; pc: number; cd: number; cc: number; fd: number; fc: number;
  }
  const lines = new Map<string, Line>();
  for (const [acc, v] of byAcc) {
    const key = rollupKey(acc, level);
    let l = lines.get(key);
    if (!l) { l = { account: key, od: 0, oc: 0, pd: 0, pc: 0, cd: 0, cc: 0, fd: 0, fc: 0 }; lines.set(key, l); }
    const open = splitNet(v.d0 - v.c0);
    const close = splitNet(v.d0 + v.d1 + v.d2 - v.c0 - v.c1 - v.c2);
    l.od += open.debit; l.oc += open.credit;
    l.pd += v.d1; l.pc += v.c1;
    l.cd += v.d2; l.cc += v.c2;
    l.fd += close.debit; l.fc += close.credit;
  }
  const rows = [...lines.values()]
    .map((l) => {
      const meta = names.get(l.account);
      return {
        account: l.account,
        name: meta?.denumire ?? null,
        type: meta?.tip ?? null,
        opening_debit: r2(l.od), opening_credit: r2(l.oc),
        previous_debit: r2(l.pd), previous_credit: r2(l.pc),
        period_debit: r2(l.cd), period_credit: r2(l.cc),
        total_debit: r2(l.od + l.pd + l.cd), total_credit: r2(l.oc + l.pc + l.cc),
        closing_debit: r2(l.fd), closing_credit: r2(l.fc),
      };
    })
    .filter((r) => a.include_zero || [r.opening_debit, r.opening_credit, r.previous_debit, r.previous_credit, r.period_debit, r.period_credit, r.closing_debit, r.closing_credit].some((x) => x !== 0))
    .sort((x, y) => x.account.localeCompare(y.account));

  const tot = (k: keyof (typeof rows)[number]) => r2(rows.reduce((s, r) => s + (r[k] as number), 0));
  const totals = {
    opening_debit: tot('opening_debit'), opening_credit: tot('opening_credit'),
    previous_debit: tot('previous_debit'), previous_credit: tot('previous_credit'),
    period_debit: tot('period_debit'), period_credit: tot('period_credit'),
    total_debit: tot('total_debit'), total_credit: tot('total_credit'),
    closing_debit: tot('closing_debit'), closing_credit: tot('closing_credit'),
  };
  return {
    period: { from: fromS, to: toS, year_start: formatDate(ys) },
    level,
    prefix: pf ?? null,
    columns: {
      opening: `balance at ${formatDate(ys)} (sold initial an)`,
      previous: `turnover from ${formatDate(ys)} to the day before ${fromS} (rulaje precedente)`,
      period: 'turnover in the period (rulaje perioada)',
      total: 'opening + previous + period (total sume)',
      closing: `balance at ${toS} (sold final)`,
    },
    note:
      level === 'analytic'
        ? undefined
        : 'Balances are computed per analytic account and summed, so a synthetic account can show both a debit and a credit balance.',
    balanced: pf ? null : totals.closing_debit === totals.closing_credit && totals.period_debit === totals.period_credit,
    totals,
    rows,
  };
}

// ---------------------------------------------------------------- account ledger (fisa contului)

export async function accountLedger(
  q: Q,
  a: { account: string; match?: MatchMode; date_from: string; date_to: string; limit?: number; offset?: number },
  maxRows: number,
) {
  const { from, to, fromS, toS } = dateRange(a.date_from, a.date_to);
  const mode = a.match ?? 'account';
  const d = accountCond('CONT_D', a.account, mode);
  const c = accountCond('CONT_C', a.account, mode);
  const k = accountCond('CONT', a.account, mode);

  const init = await q.one(
    `SELECT COALESCE(SUM(DEB_INIT + DEB_PREC), 0) AS D, COALESCE(SUM(CRED_INIT + CRED_PREC), 0) AS C FROM CONTURI WHERE ${k.sql}`,
    k.params,
  );
  const before = await q.one(
    `SELECT COALESCE(SUM(IIF(${d.sql}, SUMA, 0)), 0) AS D, COALESCE(SUM(IIF(${c.sql}, SUMA, 0)), 0) AS C
       FROM REGISTRU WHERE (${d.sql} OR ${c.sql}) AND DATA < ?`,
    [...d.params, ...c.params, ...d.params, ...c.params, from],
  );
  const period = await q.one(
    `SELECT COALESCE(SUM(IIF(${d.sql}, SUMA, 0)), 0) AS D, COALESCE(SUM(IIF(${c.sql}, SUMA, 0)), 0) AS C, COUNT(*) AS N
       FROM REGISTRU WHERE (${d.sql} OR ${c.sql}) AND DATA >= ? AND DATA <= ?`,
    [...d.params, ...c.params, ...d.params, ...c.params, from, to],
  );
  const openNet = num(init?.d) - num(init?.c) + num(before?.d) - num(before?.c);
  const cap = 5000;
  const { rows, truncated } = await q.limited(
    `SELECT DATA AS ENTRY_DATE, ID_NOTA AS NOTE_ID, NDP AS DOC_NO, FEL_D AS SOURCE, EXPLICATIE AS TEXT,
            CONT_D AS DEBIT_ACCOUNT, CONT_C AS CREDIT_ACCOUNT, SUMA AS AMOUNT, COD AS PARTNER_CODE,
            IIF(${d.sql}, 1, 0) AS IS_D, IIF(${c.sql}, 1, 0) AS IS_C
       FROM REGISTRU WHERE (${d.sql} OR ${c.sql}) AND DATA >= ? AND DATA <= ?
      ORDER BY DATA, ID_NOTA, PK`,
    [...d.params, ...c.params, ...d.params, ...c.params, from, to],
    cap,
  );
  let bal = openNet;
  const entries = rows.map((r) => {
    const debit = num(r.is_d) ? num(r.amount) : 0;
    const credit = num(r.is_c) ? num(r.amount) : 0;
    bal += debit - credit;
    const { is_d, is_c, amount, ...rest } = r;
    return { ...rest, debit: r2(debit), credit: r2(credit), balance: r2(bal) };
  });
  const offset = a.offset ?? 0;
  const limit = clampLimit(a.limit, maxRows, 200);
  const closeNet = openNet + num(period?.d) - num(period?.c);
  return {
    account: a.account.trim(),
    match: mode === 'account' ? 'the account and its analytic sub-accounts' : 'every account starting with this prefix',
    period: { from: fromS, to: toS },
    opening: { ...splitNet(openNet), net: r2(openNet) },
    turnover: { debit: r2(num(period?.d)), credit: r2(num(period?.c)), entries: num(period?.n) },
    closing: { ...splitNet(closeNet), net: r2(closeNet) },
    entries: entries.slice(offset, offset + limit),
    entries_shown: { offset, count: Math.max(0, Math.min(limit, entries.length - offset)), total_in_period: num(period?.n) },
    running_balance_truncated: truncated,
  };
}

// ---------------------------------------------------------------- journal

export async function journal(
  q: Q,
  a: {
    date_from: string; date_to: string; source?: string; account?: string; partner_code?: string;
    note_id?: number; doc_no?: string; text?: string; limit?: number; offset?: number;
  },
  maxRows: number,
) {
  const { from, to, fromS, toS } = dateRange(a.date_from, a.date_to);
  const where = ['DATA >= ?', 'DATA <= ?'];
  const params: Params = [from, to];
  if (a.source) { where.push('FEL_D = ?'); params.push(a.source); }
  if (a.account) {
    const d = accountCond('CONT_D', a.account, 'account');
    const c = accountCond('CONT_C', a.account, 'account');
    where.push(`(${d.sql} OR ${c.sql})`);
    params.push(...d.params, ...c.params);
  }
  if (a.partner_code) { where.push('COD = ?'); params.push(a.partner_code); }
  if (a.note_id !== undefined) { where.push('ID_NOTA = ?'); params.push(a.note_id); }
  if (a.doc_no) { where.push('NDP = ?'); params.push(a.doc_no); }
  if (a.text) { where.push('EXPLICATIE CONTAINING ?'); params.push(a.text); }
  const limit = clampLimit(a.limit, maxRows, 200);
  const offset = a.offset ?? 0;
  const count = await q.one(`SELECT COUNT(*) AS N, COALESCE(SUM(SUMA), 0) AS TOTAL FROM REGISTRU WHERE ${where.join(' AND ')}`, params);
  const rows = await q.all(
    `SELECT DATA AS ENTRY_DATE, ID_NOTA AS NOTE_ID, NDP AS DOC_NO, FEL_D AS SOURCE, TIP AS KIND, EXPLICATIE AS TEXT,
            CONT_D AS DEBIT_ACCOUNT, CONT_C AS CREDIT_ACCOUNT, SUMA AS AMOUNT, COD AS PARTNER_CODE, VALIDAT AS VALIDATED_FLAG
       FROM REGISTRU WHERE ${where.join(' AND ')}
      ORDER BY DATA, ID_NOTA, PK ROWS ? TO ?`,
    [...params, offset + 1, offset + limit],
  );
  return {
    period: { from: fromS, to: toS },
    legend: "Account '%' marks a compound entry (e.g. 421 = %): the rows that follow with the same note_id and one blank side carry the individual accounts.",
    matching_entries: num(count?.n),
    matching_total: r2(num(count?.total)),
    offset,
    entries: rows,
  };
}

export async function journalSources(q: Q) {
  const rows = await q.all(
    `SELECT TRIM(FEL_D) AS SOURCE, COUNT(*) AS ENTRIES, MIN(DATA) AS FIRST_DATE, MAX(DATA) AS LAST_DATE FROM REGISTRU GROUP BY 1 ORDER BY 2 DESC`,
  );
  return { sources: rows };
}

// ---------------------------------------------------------------- partners

export type PartnerKind = 'suppliers' | 'customers';

function partnerTable(kind: PartnerKind) {
  return kind === 'suppliers'
    ? { table: 'FURNIZORI', docs: 'INTRARI', docId: 'ID_INTRARE', docNo: 'NR_INTRARE', acc: 'CONT_FUR', valDocs: 'INTRD', valUnpaid: 'NEACHITAT_VAL' }
    : { table: 'CLIENTI', docs: 'IESIRI', docId: 'ID_IESIRE', docNo: 'NR_IESIRE', acc: 'CONT_CLI', valDocs: 'EXPORT', valUnpaid: 'NEACHITAT' };
}

export async function partners(q: Q, a: { kind: PartnerKind; search?: string; code?: string; limit?: number }, maxRows: number) {
  const t = partnerTable(a.kind);
  const where: string[] = [];
  const params: Params = [];
  if (a.code) { where.push('COD = ?'); params.push(a.code); }
  if (a.search) { where.push('(DENUMIRE CONTAINING ? OR COD_FISCAL CONTAINING ?)'); params.push(a.search, a.search); }
  const limit = clampLimit(a.limit, maxRows, 100);
  const { rows, truncated } = await q.limited(
    `SELECT COD AS CODE, DENUMIRE AS NAME, COD_FISCAL AS FISCAL_CODE, REG_COM AS TRADE_REGISTER, ANALITIC AS ACCOUNT,
            TARA AS COUNTRY, JUDET AS COUNTY, LOCALITATE AS LOCALITY, IS_TVA AS VAT_REGISTERED, BLOCAT AS BLOCKED
       FROM ${t.table} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY DENUMIRE`,
    params,
    limit,
  );
  return {
    kind: a.kind,
    partners: rows.map((r) => ({ ...r, vat_registered: num(r.vat_registered) === 1, blocked: num(r.blocked) === 1 })),
    truncated,
  };
}

// ---------------------------------------------------------------- open invoices & balances

function daysBetween(a: string, b: string): number {
  return Math.round((parseIsoDate(b).getTime() - parseIsoDate(a).getTime()) / 86400000);
}

export async function openInvoices(
  q: Q,
  a: { kind: PartnerKind; partner_code?: string; as_of?: string; only_overdue?: boolean; limit?: number },
  maxRows: number,
  today: string,
) {
  const t = partnerTable(a.kind);
  const asOf = a.as_of ? formatDate(parseIsoDate(a.as_of, 'as_of')) : today;
  const asOfD = parseIsoDate(asOf);
  const where = [`d.VALIDAT = 'V'`, 'd.DATA <= ?'];
  const params: Params = [asOfD, asOfD];
  if (a.partner_code) { where.push('d.COD = ?'); params.push(a.partner_code); }
  // Unpaid at as_of = current NEACHITAT + what was paid after as_of.
  const sql = `
    SELECT d.${t.docId} AS ID, d.${t.docNo} AS NUMBER, d.DATA AS DOC_DATE, d.SCADENT AS DUE_DATE, d.COD AS PARTNER_CODE,
           d.DENUMIRE AS PARTNER_NAME, d.${t.acc} AS ACCOUNT, d.TIP AS DOC_TYPE, d.TOTAL AS TOTAL,
           d.NEACHITAT + COALESCE((SELECT SUM(nf.SUMA) FROM NOTE_FACTURI nf WHERE nf.ID_FACTURA = d.${t.docId} AND nf.DATA > ?), 0) AS UNPAID
      FROM ${t.docs} d
     WHERE ${where.join(' AND ')}`;
  // Foreign-currency invoices: the unpaid amount is kept in the currency (payment links in NOTE_FACTURI_VAL).
  const valSql = `
    SELECT d.${t.docId} AS ID, d.${t.docNo} AS NUMBER, d.DATA AS DOC_DATE, d.SCADENT AS DUE_DATE, d.COD AS PARTNER_CODE,
           d.DENUMIRE AS PARTNER_NAME, d.${t.acc} AS ACCOUNT, d.TIP AS DOC_TYPE, TRIM(d.COD_VALUTA) AS CURRENCY, d.CURS AS EXCHANGE_RATE,
           d.${t.valUnpaid} + COALESCE((SELECT SUM(nf.SUMA) FROM NOTE_FACTURI_VAL nf WHERE nf.ID_FACTURA = d.${t.docId} AND nf.DATA > ?), 0) AS UNPAID_CURRENCY
      FROM ${t.valDocs} d
     WHERE ${where.join(' AND ')}`;
  const all = await q.all(`SELECT * FROM (${sql}) x WHERE ABS(x.UNPAID) >= 0.005 ORDER BY x.DUE_DATE, x.DOC_DATE`, params);
  const valAll = await q.all(`SELECT * FROM (${valSql}) x WHERE ABS(x.UNPAID_CURRENCY) >= 0.005`, params);
  type OpenInvoice = Row & { total?: number; unpaid: number; days_overdue: number };
  const withOverdue = (r: Row, extra: Row): OpenInvoice => {
    const due = (r.due_date as string | null) ?? (r.doc_date as string);
    return { ...r, ...extra, days_overdue: Math.max(0, daysBetween(due, asOf)) } as OpenInvoice;
  };
  let invoices: OpenInvoice[] = [
    ...all.map((r) => withOverdue(r, { total: r2(num(r.total)), unpaid: r2(num(r.unpaid)) })),
    // unpaid (lei) = the currency amount at the invoice rate, i.e. the book value before SAGA's month-end revaluation.
    ...valAll.map((r) => withOverdue(r, { unpaid_currency: r2(num(r.unpaid_currency)), unpaid: r2(num(r.unpaid_currency) * num(r.exchange_rate)) })),
  ].sort((x, y) => String(x.due_date ?? x.doc_date).localeCompare(String(y.due_date ?? y.doc_date)) || String(x.doc_date).localeCompare(String(y.doc_date)));
  if (a.only_overdue) invoices = invoices.filter((i) => i.days_overdue > 0);
  const limit = clampLimit(a.limit, maxRows, 200);
  const totalUnpaid = r2(invoices.reduce((s, i) => s + i.unpaid, 0));
  const totalOverdue = r2(invoices.filter((i) => i.days_overdue > 0).reduce((s, i) => s + i.unpaid, 0));
  return {
    kind: a.kind,
    as_of: asOf,
    invoice_count: invoices.length,
    total_unpaid: totalUnpaid,
    total_overdue: totalOverdue,
    note:
      'Negative amounts are credit notes or advances not yet offset. Reverse-charge purchases (doc_type T) exclude VAT from the unpaid amount. ' +
      'Foreign-currency invoices carry currency and unpaid_currency (pay them in that currency); their unpaid in lei is at the invoice rate.',
    invoices: invoices.slice(0, limit),
    truncated: invoices.length > limit,
  };
}

export async function partnerBalances(
  q: Q,
  a: { kind: PartnerKind; as_of?: string; partner_code?: string; limit?: number },
  maxRows: number,
  today: string,
) {
  const t = partnerTable(a.kind);
  const open = await openInvoices(q, { kind: a.kind, as_of: a.as_of, partner_code: a.partner_code, limit: 100000 }, 100000, today);
  const asOfD = parseIsoDate(open.as_of);
  const byPartner = new Map<string, {
    code: string; name: string; account: string; invoices: number; unpaid: number; overdue: number; oldest_due: string | null;
    unpaid_by_currency?: Record<string, number>;
  }>();
  for (const i of open.invoices) {
    const code = String(i.partner_code);
    let p = byPartner.get(code);
    if (!p) { p = { code, name: String(i.partner_name ?? ''), account: String(i.account ?? ''), invoices: 0, unpaid: 0, overdue: 0, oldest_due: null }; byPartner.set(code, p); }
    p.invoices++;
    p.unpaid += i.unpaid;
    if (i.currency) {
      const c = String(i.currency);
      p.unpaid_by_currency ??= {};
      p.unpaid_by_currency[c] = r2((p.unpaid_by_currency[c] ?? 0) + num(i.unpaid_currency));
    }
    if (i.days_overdue > 0) p.overdue += i.unpaid;
    const due = (i.due_date as string | null) ?? (i.doc_date as string);
    if (!p.oldest_due || due < p.oldest_due) p.oldest_due = due;
  }
  // Ledger balance of each partner's own analytic account, for reconciliation.
  const accs = [...byPartner.values()].map((p) => p.account).filter(Boolean);
  const ledger = new Map<string, number>();
  if (accs.length) {
    const partnerAccounts = await q.all(
      `SELECT TRIM(ANALITIC) AS ACC FROM ${t.table} WHERE ANALITIC <> ''${a.partner_code ? ' AND COD = ?' : ''}`,
      a.partner_code ? [a.partner_code] : [],
    );
    const wanted = new Set(partnerAccounts.map((r) => String(r.acc)));
    const sums = await q.all(
      `SELECT ACC, SUM(D) - SUM(C) AS NET FROM (
         SELECT TRIM(CONT_D) AS ACC, SUMA AS D, CAST(0 AS NUMERIC(18,2)) AS C FROM REGISTRU WHERE DATA <= ? AND CONT_D STARTING WITH ?
         UNION ALL
         SELECT TRIM(CONT_C), 0, SUMA FROM REGISTRU WHERE DATA <= ? AND CONT_C STARTING WITH ?
       ) GROUP BY ACC`,
      [asOfD, a.kind === 'suppliers' ? '40' : '41', asOfD, a.kind === 'suppliers' ? '40' : '41'],
    );
    const init = await q.all(
      `SELECT TRIM(CONT) AS ACC, DEB_INIT + DEB_PREC - CRED_INIT - CRED_PREC AS NET FROM CONTURI WHERE CONT STARTING WITH ?`,
      [a.kind === 'suppliers' ? '40' : '41'],
    );
    for (const r of [...init, ...sums]) {
      const acc = String(r.acc);
      if (wanted.has(acc)) ledger.set(acc, (ledger.get(acc) ?? 0) + num(r.net));
    }
  }
  const sign = a.kind === 'suppliers' ? -1 : 1; // suppliers: credit balance = we owe
  const rows = [...byPartner.values()]
    .map((p) => {
      const lb = ledger.has(p.account) ? r2(sign * (ledger.get(p.account) ?? 0)) : null;
      return {
        ...p,
        unpaid: r2(p.unpaid),
        overdue: r2(p.overdue),
        ledger_balance: lb,
        difference_vs_ledger: lb === null ? null : r2(lb - p.unpaid),
      };
    })
    .sort((x, y) => y.unpaid - x.unpaid);
  const limit = clampLimit(a.limit, maxRows, 200);
  return {
    kind: a.kind,
    as_of: open.as_of,
    partner_count: rows.length,
    total_unpaid: open.total_unpaid,
    total_overdue: open.total_overdue,
    note:
      'unpaid/overdue come from open invoices; ledger_balance is the balance of the partner account in the general ledger ' +
      `(${a.kind === 'suppliers' ? 'credit = owed to the supplier' : 'debit = owed by the customer'}). A difference usually means advances, ` +
      'reverse-charge VAT, opening balances or payments not linked to invoices.',
    partners: rows.slice(0, limit),
    truncated: rows.length > limit,
  };
}

// ---------------------------------------------------------------- documents

export type DocKind = 'purchases' | 'sales';

function docTables(kind: DocKind, currency = false) {
  if (currency) {
    return kind === 'purchases'
      ? { head: 'INTRD', lines: 'INTRD_DET', id: 'ID_INTRARE', no: 'NR_INTRARE', acc: 'CONT_FUR', partners: 'FURNIZORI', unpaid: 'NEACHITAT_VAL' }
      : { head: 'EXPORT', lines: 'EXPORT_DET', id: 'ID_IESIRE', no: 'NR_IESIRE', acc: 'CONT_CLI', partners: 'CLIENTI', unpaid: 'NEACHITAT' };
  }
  return kind === 'purchases'
    ? { head: 'INTRARI', lines: 'INTR_DET', id: 'ID_INTRARE', no: 'NR_INTRARE', acc: 'CONT_FUR', partners: 'FURNIZORI', unpaid: 'NEACHITAT' }
    : { head: 'IESIRI', lines: 'IES_DET', id: 'ID_IESIRE', no: 'NR_IESIRE', acc: 'CONT_CLI', partners: 'CLIENTI', unpaid: 'NEACHITAT' };
}

export async function documents(
  q: Q,
  a: {
    kind: DocKind; date_from: string; date_to: string; partner_code?: string; number?: string; only_unposted?: boolean; currency?: boolean;
    limit?: number; offset?: number;
  },
  maxRows: number,
) {
  const { from, to, fromS, toS } = dateRange(a.date_from, a.date_to);
  const t = docTables(a.kind, a.currency);
  const where = ['DATA >= ?', 'DATA <= ?'];
  const params: Params = [from, to];
  if (a.partner_code) { where.push('COD = ?'); params.push(a.partner_code); }
  if (a.number) { where.push(`${t.no} = ?`); params.push(a.number); }
  if (a.only_unposted) where.push(`VALIDAT <> 'V'`);
  const limit = clampLimit(a.limit, maxRows, 200);
  const offset = a.offset ?? 0;
  if (a.currency) {
    const sumV = await q.one(
      `SELECT COUNT(*) AS N, COALESCE(SUM(BAZA_TVA),0) AS NET, COALESCE(SUM(TVA),0) AS VAT FROM ${t.head} WHERE ${where.join(' AND ')}`,
      params,
    );
    const rowsV = await q.all(
      `SELECT ${t.id} AS ID, ${t.no} AS NUMBER, DATA AS DOC_DATE, SCADENT AS DUE_DATE, COD AS PARTNER_CODE, DENUMIRE AS PARTNER_NAME,
              ${t.acc} AS ACCOUNT, TIP AS DOC_TYPE, TRIM(COD_VALUTA) AS CURRENCY, CURS AS EXCHANGE_RATE, VAL_VAL AS NET_CURRENCY,
              BAZA_TVA AS NET, TVA AS VAT, ${t.unpaid} AS UNPAID_CURRENCY, VALIDAT AS POSTED_FLAG
         FROM ${t.head} WHERE ${where.join(' AND ')} ORDER BY DATA, ${t.id} ROWS ? TO ?`,
      [...params, offset + 1, offset + limit],
    );
    return {
      kind: a.kind,
      currency_documents: true,
      period: { from: fromS, to: toS },
      summary: { documents: num(sumV?.n), net_lei: r2(num(sumV?.net)), vat_lei: r2(num(sumV?.vat)) },
      offset,
      documents: rowsV.map((r) => ({ ...r, posted: r.posted_flag === 'V' })),
    };
  }
  const sum = await q.one(
    `SELECT COUNT(*) AS N, COALESCE(SUM(BAZA_TVA),0) AS NET, COALESCE(SUM(TVA),0) AS VAT, COALESCE(SUM(TOTAL),0) AS TOTAL, COALESCE(SUM(NEACHITAT),0) AS UNPAID
       FROM ${t.head} WHERE ${where.join(' AND ')}`,
    params,
  );
  const rows = await q.all(
    `SELECT ${t.id} AS ID, ${t.no} AS NUMBER, DATA AS DOC_DATE, SCADENT AS DUE_DATE, COD AS PARTNER_CODE, DENUMIRE AS PARTNER_NAME,
            ${t.acc} AS ACCOUNT, TIP AS DOC_TYPE, BAZA_TVA AS NET, TVA AS VAT, TOTAL, NEACHITAT AS UNPAID, VALIDAT AS POSTED_FLAG
       FROM ${t.head} WHERE ${where.join(' AND ')} ORDER BY DATA, ${t.id} ROWS ? TO ?`,
    [...params, offset + 1, offset + limit],
  );
  return {
    kind: a.kind,
    period: { from: fromS, to: toS },
    summary: {
      documents: num(sum?.n), net: r2(num(sum?.net)), vat: r2(num(sum?.vat)), total: r2(num(sum?.total)), unpaid: r2(num(sum?.unpaid)),
    },
    offset,
    documents: rows.map((r) => ({ ...r, posted: r.posted_flag === 'V' })),
  };
}

export async function documentDetail(q: Q, a: { kind: DocKind; id: number; currency?: boolean }) {
  // Ids come from one shared generator, so an id not found among lei documents is looked up among currency ones.
  let currency = Boolean(a.currency);
  let t = docTables(a.kind, currency);
  let head = await q.one(`SELECT * FROM ${t.head} WHERE ${t.id} = ?`, [a.id]);
  if (!head && a.currency === undefined) {
    currency = true;
    t = docTables(a.kind, true);
    head = await q.one(`SELECT * FROM ${t.head} WHERE ${t.id} = ?`, [a.id]);
  }
  if (!head) throw new UserError(`No ${a.kind === 'purchases' ? 'purchase' : 'sales'} document with id ${a.id}.`);
  const lineCols = !currency
    ? `PRET_UNITAR AS UNIT_PRICE, VALOARE AS NET, TVA_ART AS VAT_RATE, TVA_DED AS VAT, TOTAL`
    : a.kind === 'purchases'
      ? `PU_VAL AS UNIT_PRICE_CURRENCY, PU_LEI AS UNIT_PRICE, VAL_VAL AS NET_CURRENCY, VAL_LEI AS NET, TVA_P AS VAT_RATE, TVA AS VAT, TOTAL`
      : `PU_VAL AS UNIT_PRICE_CURRENCY, PRET_UNITAR AS UNIT_PRICE, VAL_VAL AS NET_CURRENCY, VALOARE AS NET, TVA_ART AS VAT_RATE, TVA_DED AS VAT,
         TVA_VAL AS VAT_CURRENCY`;
  const lines = await q.all(
    `SELECT COD AS ARTICLE_CODE, DENUMIRE AS DESCRIPTION, GESTIUNE AS WAREHOUSE, UM AS UNIT, CANTITATE AS QUANTITY, ${lineCols}, CONT AS ACCOUNT
       FROM ${t.lines} WHERE ${t.id} = ? ORDER BY PK`,
    [a.id],
  );
  const ledger = await q.all(
    `SELECT DATA AS ENTRY_DATE, CONT_D AS DEBIT_ACCOUNT, CONT_C AS CREDIT_ACCOUNT, SUMA AS AMOUNT${currency ? ', COD_VALUTA AS CURRENCY, SUMA_VAL AS AMOUNT_CURRENCY' : ''},
            EXPLICATIE AS TEXT, FEL_D AS SOURCE
       FROM REGISTRU WHERE ID_NOTA = ? ORDER BY PK`,
    [a.id],
  );
  const payments = await q.all(
    `SELECT nf.ID_NOTA AS NOTE_ID, nf.DATA AS PAYMENT_DATE, nf.SUMA AS AMOUNT,
            (SELECT FIRST 1 r.FEL_D FROM REGISTRU r WHERE r.ID_NOTA = nf.ID_NOTA) AS SOURCE,
            (SELECT FIRST 1 r.NDP FROM REGISTRU r WHERE r.ID_NOTA = nf.ID_NOTA) AS DOC_NO
       FROM ${currency ? 'NOTE_FACTURI_VAL' : 'NOTE_FACTURI'} nf WHERE nf.ID_FACTURA = ? ORDER BY nf.DATA`,
    [a.id],
  );
  // Keep the header readable: drop empty / zero columns.
  const header: Row = {};
  for (const [k, v] of Object.entries(head)) if (v !== null && v !== '' && v !== 0) header[k] = v;
  return { kind: a.kind, ...(currency ? { currency_document: true, payments_in: 'currency' } : {}), header, lines, ledger_entries: ledger, payments };
}

// ---------------------------------------------------------------- stock

export async function stock(
  q: Q,
  a: { as_of?: string; warehouse?: string; article?: string; search?: string; include_zero?: boolean; limit?: number },
  maxRows: number,
  today: string,
) {
  const asOf = a.as_of ? formatDate(parseIsoDate(a.as_of, 'as_of')) : today;
  const where = ['m.DATA <= ?'];
  const params: Params = [parseIsoDate(asOf)];
  if (a.warehouse) { where.push('m.GESTIUNE = ?'); params.push(a.warehouse); }
  if (a.article) { where.push('m.COD_ART = ?'); params.push(a.article); }
  if (a.search) { where.push('(ar.DENUMIRE CONTAINING ? OR m.COD_ART CONTAINING ?)'); params.push(a.search, a.search); }
  const rows = await q.all(
    `SELECT TRIM(m.GESTIUNE) AS WAREHOUSE, MAX(g.DENUMIRE) AS WAREHOUSE_NAME, TRIM(m.COD_ART) AS ARTICLE_CODE,
            MAX(ar.DENUMIRE) AS ARTICLE_NAME, MAX(ar.UM) AS UNIT, SUM(m.CANTITATE) AS QUANTITY,
            SUM(IIF(m.CANTITATE > 0, m.CANTITATE * m.PRET, 0)) AS IN_VALUE, SUM(IIF(m.CANTITATE > 0, m.CANTITATE, 0)) AS IN_QTY
       FROM MISCARI m
       LEFT JOIN ARTICOLE ar ON ar.COD = m.COD_ART
       LEFT JOIN GESTIUNI g ON g.COD = m.GESTIUNE
      WHERE ${where.join(' AND ')}
      GROUP BY 1, 3 ORDER BY 1, 3`,
    params,
  );
  // SAGA stores exits with PRET = 0, so value = quantity x weighted average entry price (an estimate).
  const items = rows
    .map((r) => {
      const { in_value, in_qty, ...rest } = r;
      const avg = num(in_qty) > 0 ? num(in_value) / num(in_qty) : 0;
      const quantity = r3(num(r.quantity));
      return { ...rest, quantity, avg_entry_price: Math.round(avg * 10000) / 10000, value_estimate: r2(quantity * avg) };
    })
    .filter((r) => a.include_zero || r.quantity !== 0);
  const limit = clampLimit(a.limit, maxRows, 300);
  return {
    as_of: asOf,
    item_count: items.length,
    total_value_estimate: r2(items.reduce((s, i) => s + i.value_estimate, 0)),
    note:
      'Quantities are the sum of stock movements (MISCARI). value_estimate = quantity x weighted average entry price over all entries; ' +
      'the official value is the balance of the stock accounts (e.g. 371, 301) in saga_trial_balance.',
    items: items.slice(0, limit),
    truncated: items.length > limit,
  };
}

export async function stockMovements(
  q: Q,
  a: { article: string; warehouse?: string; date_from: string; date_to: string; limit?: number },
  maxRows: number,
) {
  const { from, to, fromS, toS } = dateRange(a.date_from, a.date_to);
  const w = a.warehouse ? ' AND GESTIUNE = ?' : '';
  const wp = a.warehouse ? [a.warehouse] : [];
  const open = await q.one(`SELECT COALESCE(SUM(CANTITATE),0) AS Q FROM MISCARI WHERE COD_ART = ? AND DATA < ?${w}`, [a.article, from, ...wp]);
  const limit = clampLimit(a.limit, maxRows, 300);
  const { rows, truncated } = await q.limited(
    `SELECT DATA AS MOVE_DATE, TIP_DOC AS DOC_TYPE, NR_DOC AS DOC_NO, ID AS DOC_ID, GESTIUNE AS WAREHOUSE, CANTITATE AS QUANTITY, PRET AS PRICE
       FROM MISCARI WHERE COD_ART = ? AND DATA >= ? AND DATA <= ?${w} ORDER BY DATA, PK`,
    [a.article, from, to, ...wp],
    limit,
  );
  let bal = num(open?.q);
  const moves = rows.map((r) => {
    bal += num(r.quantity);
    return { ...r, running_quantity: r3(bal) };
  });
  return {
    article: a.article,
    period: { from: fromS, to: toS },
    opening_quantity: r3(num(open?.q)),
    doc_type_legend: { IN: 'purchase / receipt', FI: 'sales invoice', NT: 'transfer', R: 'price adjustment', OS: 'other', DI: 'other' },
    movements: moves,
    truncated,
  };
}

// ---------------------------------------------------------------- cash & bank

export async function cashBankAccounts(q: Q, a: { as_of?: string }, today: string) {
  const asOf = a.as_of ? formatDate(parseIsoDate(a.as_of, 'as_of')) : today;
  const d = parseIsoDate(asOf);
  const rows = await q.all(
    `SELECT ACC, SUM(D) - SUM(C) AS NET FROM (
        SELECT TRIM(CONT) AS ACC, DEB_INIT + DEB_PREC AS D, CRED_INIT + CRED_PREC AS C FROM CONTURI WHERE CONT STARTING WITH '512' OR CONT STARTING WITH '531'
        UNION ALL SELECT TRIM(CONT_D), SUMA, 0 FROM REGISTRU WHERE DATA <= ? AND (CONT_D STARTING WITH '512' OR CONT_D STARTING WITH '531')
        UNION ALL SELECT TRIM(CONT_C), 0, SUMA FROM REGISTRU WHERE DATA <= ? AND (CONT_C STARTING WITH '512' OR CONT_C STARTING WITH '531')
     ) GROUP BY ACC ORDER BY ACC`,
    [d, d],
  );
  const names = await q.all(`SELECT TRIM(CONT) AS ACC, DENUMIRE, COD_VALUTA FROM CONTURI WHERE CONT STARTING WITH '512' OR CONT STARTING WITH '531'`);
  const nm = new Map(names.map((n) => [String(n.acc), n]));
  // A synthetic account with analytic sub-accounts (5121 with 5121.1) is only shown if it has its own balance.
  const all = rows.map((r) => String(r.acc));
  const shown = rows.filter((r) => r2(num(r.net)) !== 0 || !all.some((x) => x.startsWith(`${r.acc}.`)));
  return {
    as_of: asOf,
    accounts: shown.map((r) => ({
      account: r.acc,
      name: nm.get(String(r.acc))?.denumire ?? null,
      currency: nm.get(String(r.acc))?.cod_valuta || 'RON',
      kind: String(r.acc).startsWith('531') ? 'cash' : 'bank',
      balance: r2(num(r.net)),
    })),
    note: 'Balances in RON from the general ledger. Use saga_cash_bank_register with one account for the day-by-day register.',
  };
}

// ---------------------------------------------------------------- VAT

export async function vatSummary(q: Q, a: { date_from: string; date_to: string }) {
  const { from, to, fromS, toS } = dateRange(a.date_from, a.date_to);
  const accs = ['4423', '4424', '4426', '4427', '4428'];
  const ledger: Row[] = [];
  for (const acc of accs) {
    const d = accountCond('CONT_D', acc, 'account');
    const c = accountCond('CONT_C', acc, 'account');
    const r = await q.one(
      `SELECT COALESCE(SUM(IIF(${d.sql}, SUMA, 0)),0) AS D, COALESCE(SUM(IIF(${c.sql}, SUMA, 0)),0) AS C
         FROM REGISTRU WHERE (${d.sql} OR ${c.sql}) AND DATA >= ? AND DATA <= ?`,
      [...d.params, ...c.params, ...d.params, ...c.params, from, to],
    );
    ledger.push({ account: acc, debit: r2(num(r?.d)), credit: r2(num(r?.c)) });
  }
  const sales = await q.all(
    `SELECT l.TVA_ART AS VAT_RATE, h.TIP AS DOC_TYPE, COUNT(DISTINCT h.ID_IESIRE) AS DOCS, SUM(l.VALOARE) AS NET, SUM(l.TVA_DED) AS VAT
       FROM IES_DET l JOIN IESIRI h ON h.ID_IESIRE = l.ID_IESIRE
      WHERE h.VALIDAT = 'V' AND h.DATA >= ? AND h.DATA <= ? GROUP BY 1, 2 ORDER BY 1, 2`,
    [from, to],
  );
  const purchases = await q.all(
    `SELECT l.TVA_ART AS VAT_RATE, h.TIP AS DOC_TYPE, COUNT(DISTINCT h.ID_INTRARE) AS DOCS, SUM(l.VALOARE) AS NET, SUM(l.TVA_DED) AS VAT
       FROM INTR_DET l JOIN INTRARI h ON h.ID_INTRARE = l.ID_INTRARE
      WHERE h.VALIDAT = 'V' AND h.DATA >= ? AND h.DATA <= ? GROUP BY 1, 2 ORDER BY 1, 2`,
    [from, to],
  );
  const fix = (rows: Row[]) => rows.map((r) => ({ ...r, net: r2(num(r.net)), vat: r2(num(r.vat)) }));
  return {
    period: { from: fromS, to: toS },
    ledger_vat_accounts: ledger,
    ledger_legend: {
      '4426': 'VAT deductible (debit = VAT on purchases)',
      '4427': 'VAT collected (credit = VAT on sales)',
      '4428': 'VAT not yet due (VAT on collection / unpaid)',
      '4423': 'VAT payable',
      '4424': 'VAT refundable',
    },
    sales_by_rate: fix(sales),
    purchases_by_rate: fix(purchases),
    doc_type_note: "doc_type 'T' on purchases is reverse charge (taxare inversa): VAT is both deductible and collected.",
    disclaimer: 'Working summary only; it is not the D300 return. Check against SAGA before filing.',
  };
}

// ---------------------------------------------------------------- SAF-T (D406) readiness

export async function saftCheck(q: Q, a: { date_from: string; date_to: string; limit?: number }, maxRows: number) {
  const { from, to, fromS, toS } = dateRange(a.date_from, a.date_to);
  const limit = clampLimit(a.limit, maxRows, 50);
  let mapping: Row[] = [];
  let mappingAvailable = true;
  try {
    mapping = await q.all(`SELECT TRIM(CONT) AS CONT, TRIM(CONT_N) AS CONT_N FROM SAFT_CONTURI`);
  } catch {
    mappingAvailable = false;
  }
  const mapped = new Map(mapping.map((m) => [String(m.cont), String(m.cont_n ?? '')]));
  const used = await q.all(
    `SELECT ACC, COUNT(*) AS N FROM (
       SELECT TRIM(CONT_D) AS ACC FROM REGISTRU WHERE CONT_D NOT IN ('', '%') AND DATA >= ? AND DATA <= ?
       UNION ALL SELECT TRIM(CONT_C) FROM REGISTRU WHERE CONT_C NOT IN ('', '%') AND DATA >= ? AND DATA <= ?
     ) GROUP BY ACC`,
    [from, to, from, to],
  );
  const chart = new Set((await q.all(`SELECT TRIM(CONT) AS CONT FROM CONTURI`)).map((r) => String(r.cont)));
  const notInChart = used.filter((u) => !chart.has(String(u.acc)));
  const unmapped = mappingAvailable
    ? used.filter((u) => {
        const acc = String(u.acc);
        const syn = acc.split('.')[0];
        return !(mapped.get(acc) || mapped.get(syn));
      })
    : [];
  const supNoCode = await q.all(
    `SELECT DISTINCT f.COD AS CODE, f.DENUMIRE AS NAME, f.TARA AS COUNTRY FROM INTRARI d JOIN FURNIZORI f ON f.COD = d.COD
      WHERE d.DATA >= ? AND d.DATA <= ? AND (TRIM(f.COD_FISCAL) = '' OR f.COD_FISCAL IS NULL)`,
    [from, to],
  );
  const cliNoCode = await q.all(
    `SELECT DISTINCT c.COD AS CODE, c.DENUMIRE AS NAME, c.TARA AS COUNTRY FROM IESIRI d JOIN CLIENTI c ON c.COD = d.COD
      WHERE d.DATA >= ? AND d.DATA <= ? AND (TRIM(c.COD_FISCAL) = '' OR c.COD_FISCAL IS NULL)`,
    [from, to],
  );
  const unposted = await q.one(
    `SELECT (SELECT COUNT(*) FROM INTRARI WHERE DATA >= ? AND DATA <= ? AND VALIDAT <> 'V') AS PURCHASES,
            (SELECT COUNT(*) FROM IESIRI WHERE DATA >= ? AND DATA <= ? AND VALIDAT <> 'V') AS SALES FROM RDB$DATABASE`,
    [from, to, from, to],
  );
  const issues =
    notInChart.length + unmapped.length + supNoCode.length + cliNoCode.length + num(unposted?.purchases) + num(unposted?.sales);
  return {
    period: { from: fromS, to: toS },
    issue_count: issues,
    accounts_not_in_chart: notInChart.slice(0, limit),
    accounts_without_saft_mapping: mappingAvailable ? unmapped.slice(0, limit) : 'SAFT_CONTURI table not found',
    suppliers_without_fiscal_code: supNoCode.slice(0, limit),
    customers_without_fiscal_code: cliNoCode.slice(0, limit),
    unposted_documents: unposted,
    note: 'Basic pre-checks before generating D406 (SAF-T) in SAGA. Customers without a fiscal code can be legitimate (natural persons), but SAF-T still needs an identifier.',
  };
}

// ---------------------------------------------------------------- introspection

export async function listTables(q: Q, a: { with_counts?: boolean; search?: string }, payrollTables: string[]) {
  const rows = await q.all(
    `SELECT TRIM(RDB$RELATION_NAME) AS NAME, IIF(RDB$VIEW_BLR IS NULL, 'table', 'view') AS KIND,
            IIF(RDB$RELATION_TYPE IN (4, 5), 1, 0) AS IS_TEMPORARY
       FROM RDB$RELATIONS WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0 ORDER BY 1`,
  );
  let list = rows.map((r) => ({
    name: String(r.name),
    kind: r.kind,
    temporary: num(r.is_temporary) === 1,
    payroll_restricted: payrollTables.includes(String(r.name)),
  }));
  if (a.search) list = list.filter((t) => t.name.includes(a.search!.trim().toUpperCase()));
  if (a.with_counts) {
    const withCounts: Array<(typeof list)[number] & { rows?: number }> = [];
    for (const t of list) {
      if (t.kind !== 'table' || t.temporary) { withCounts.push(t); continue; }
      const c = await q.one(`SELECT COUNT(*) AS N FROM "${t.name}"`);
      withCounts.push({ ...t, rows: num(c?.n) });
    }
    return { tables: withCounts };
  }
  return { tables: list };
}

const FIELD_TYPES: Record<number, string> = {
  7: 'SMALLINT', 8: 'INTEGER', 10: 'FLOAT', 12: 'DATE', 13: 'TIME', 14: 'CHAR', 16: 'BIGINT', 23: 'BOOLEAN',
  27: 'DOUBLE PRECISION', 35: 'TIMESTAMP', 37: 'VARCHAR', 261: 'BLOB',
};

export async function describeTable(q: Q, table: string) {
  const cols = await q.all(
    `SELECT TRIM(rf.RDB$FIELD_NAME) AS NAME, f.RDB$FIELD_TYPE AS FT, f.RDB$FIELD_SUB_TYPE AS FST, f.RDB$FIELD_PRECISION AS PREC,
            f.RDB$FIELD_SCALE AS SCALE, COALESCE(f.RDB$CHARACTER_LENGTH, f.RDB$FIELD_LENGTH) AS LEN,
            COALESCE(rf.RDB$NULL_FLAG, f.RDB$NULL_FLAG, 0) AS NOT_NULL, rf.RDB$DEFAULT_SOURCE AS DEF
       FROM RDB$RELATION_FIELDS rf JOIN RDB$FIELDS f ON f.RDB$FIELD_NAME = rf.RDB$FIELD_SOURCE
      WHERE rf.RDB$RELATION_NAME = ? ORDER BY rf.RDB$FIELD_POSITION`,
    [table],
  );
  if (!cols.length) throw new UserError(`Table ${table} not found.`);
  const pk = await q.all(
    `SELECT TRIM(s.RDB$FIELD_NAME) AS NAME FROM RDB$RELATION_CONSTRAINTS c JOIN RDB$INDEX_SEGMENTS s ON s.RDB$INDEX_NAME = c.RDB$INDEX_NAME
      WHERE c.RDB$RELATION_NAME = ? AND c.RDB$CONSTRAINT_TYPE = 'PRIMARY KEY' ORDER BY s.RDB$FIELD_POSITION`,
    [table],
  );
  return {
    table,
    primary_key: pk.map((p) => p.name),
    columns: cols.map((c) => {
      const ft = num(c.ft);
      const scale = num(c.scale);
      let type = FIELD_TYPES[ft] ?? `TYPE_${ft}`;
      if ((ft === 7 || ft === 8 || ft === 16) && (scale < 0 || num(c.fst) > 0)) type = `NUMERIC(${num(c.prec)},${-scale})`;
      if (ft === 14 || ft === 37) type = `${type}(${num(c.len)})`;
      return { name: c.name, type, not_null: num(c.not_null) === 1, default: c.def ? String(c.def).replace(/^DEFAULT\s+/i, '') : null };
    }),
  };
}
