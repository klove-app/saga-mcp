/**
 * EXPERIMENTAL write operations. Off unless the person running the server
 * enables them (SAGA_MCP_ENABLE_WRITES=1 or --enable-writes).
 *
 * Safety model:
 *  1. Inputs are validated against the firm's own data (partner, articles,
 *     warehouses, accounts must already exist; nothing is created implicitly:
 *     master data is created only by its own explicit tools).
 *  2. Every call first runs as a DRY RUN inside a transaction that is rolled
 *     back. For invoices, SAGA's own posting procedure (INTRARI_VALID /
 *     IESIRI_VALID, or INTRARI_V_VALID / IESIRI_V_VALID for foreign-currency
 *     invoices) runs in that transaction, so SAGA's own checks (closed
 *     period, stock, ...) decide, and the preview shows the exact ledger rows.
 *  3. Only when dry_run=false and the dry run succeeded: refuse if other
 *     connections (e.g. the SAGA program) are attached, unless explicitly
 *     allowed; take a full Firebird backup; then repeat the same work and commit.
 *  4. Ledger rows are never inserted directly for invoices; SAGA's procedure
 *     writes them. Payments follow the row pattern the SAGA program itself
 *     writes (one REGISTRU row + NOTE_FACTURI links + lower NEACHITAT, plus
 *     one 4426 = 4428 row per invoice with VAT on collection; for currency
 *     invoices NOTE_FACTURI_VAL links and SAGA's REACTNEACHITATVAL).
 *  5. Partners and analytic accounts are created by SAGA's own procedures
 *     (INSERTFC, INSSIN), codes come from SAGA's MAXCOD. Articles and
 *     warehouses, for which SAGA has no procedure, get a plain row with the
 *     fields the SAGA program fills, everything else left at its default.
 *
 * Side effect even in dry run: SAGA's shared id counter (generator GEN_DB)
 * advances, because Firebird generators are outside transaction control.
 * That only leaves a gap in internal ids, which SAGA itself also produces.
 */
import type { Config } from './config.js';
import { backupDatabase, withRead, withWrite, type WriteTx } from './db.js';
import type { Firm } from './firms.js';
import { clip, formatDate, parseIsoDate, r2, type Row, toWin1252Safe, UserError } from './format.js';

const VAT_RATES = [0, 5, 9, 11, 19, 21];

export interface InvoiceLineInput {
  account: string;
  article_code?: string;
  warehouse?: string;
  description?: string;
  /** Unit of measure for a line without an article (an article brings its own). */
  unit?: string;
  quantity: number;
  unit_price: number;
  vat_rate: number;
}

export interface InvoiceInput {
  partner_code: string;
  number: string;
  date: string;
  due_date?: string;
  reverse_charge?: boolean;
  vat_on_collection?: boolean;
  /** ISO code of a foreign currency (EUR, USD...); omitted or RON = lei. unit_price is then in that currency. */
  currency?: string;
  /** Lei for one unit of the currency, at most 4 decimals. */
  exchange_rate?: number;
  note?: string;
  lines: InvoiceLineInput[];
  dry_run?: boolean;
  allow_while_saga_open?: boolean;
  allow_duplicate_number?: boolean;
  accept_saga_warnings?: boolean;
}

export interface PaymentInput {
  direction: 'supplier_payment' | 'customer_receipt';
  method: 'cash' | 'bank';
  treasury_account: string;
  date: string;
  document_number: string;
  explanation?: string;
  allocations: { invoice_id: number; amount: number }[];
  /** Foreign-currency invoices: the exchange rate of the payment day; the difference to the invoice rate goes to 665 / 765. */
  payment_rate?: number;
  dry_run?: boolean;
  allow_while_saga_open?: boolean;
}

function num(v: unknown): number {
  return typeof v === 'number' ? v : v === null || v === undefined ? 0 : Number(v);
}

function text(s: string | undefined, max: number): string {
  return clip(toWin1252Safe((s ?? '').trim()), max);
}

async function nextId(tx: WriteTx): Promise<number> {
  const r = await tx.q.one(`SELECT GEN_ID(GEN_DB, 1) AS ID FROM RDB$DATABASE`);
  const id = num(r?.id);
  if (!id) throw new UserError('Could not obtain a new id from generator GEN_DB.');
  return id;
}

async function otherAttachments(cfg: Config, firm: Firm): Promise<Row[]> {
  return withRead(cfg, firm.dbPath, (q) =>
    q.all(
      `SELECT MON$ATTACHMENT_ID AS ID, MON$USER AS DB_USER, MON$REMOTE_PROCESS AS PROGRAM, MON$REMOTE_ADDRESS AS ADDRESS,
              MON$TIMESTAMP AS SINCE
         FROM MON$ATTACHMENTS
        WHERE MON$ATTACHMENT_ID <> CURRENT_CONNECTION AND COALESCE(MON$SYSTEM_FLAG, 0) = 0`,
    ),
  );
}

function backupPathFor(cfg: Config, firm: Firm): string {
  const p = firm.dbPath;
  const sep = p.includes('\\') ? '\\' : '/';
  const cut = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
  const dir = cfg.writes.backupDir ?? (cut >= 0 ? p.slice(0, cut) : '.');
  const base = (cut >= 0 ? p.slice(cut + 1) : p).replace(/\.fdb$/i, '');
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `${dir.replace(/[\\/]+$/, '')}${sep}${base}-saga-mcp-${stamp}.fbk`;
}

/**
 * Shared driver: dry run, then (if asked) safety checks, backup and the real run.
 */
async function runGuarded<T extends { ok: boolean; saga_message?: string | null }>(
  cfg: Config,
  firm: Firm,
  opts: { dry_run?: boolean; allow_while_saga_open?: boolean; accept_saga_warnings?: boolean },
  work: (tx: WriteTx) => Promise<T>,
): Promise<Record<string, unknown>> {
  if (!cfg.writes.enabled) throw new UserError('Write tools are disabled. The person running this server must start it with SAGA_MCP_ENABLE_WRITES=1.');
  const preview = await withWrite(cfg, firm.dbPath, false, work);
  const dryRun = opts.dry_run !== false;
  // SAGA's procedures can post a document and still return a message (e.g. "Stocul devine
  // negativ" = stock goes negative). The SAGA program shows such messages to the user;
  // here saving requires an explicit accept_saga_warnings=true.
  const warning = preview.ok && preview.saga_message ? preview.saga_message : null;
  if (dryRun || !preview.ok) {
    return {
      mode: 'dry_run',
      committed: false,
      ...preview,
      saga_warning: warning,
      next_step: !preview.ok
        ? 'SAGA (or the input checks) refused this document; nothing was saved.'
        : warning
          ? 'Nothing was saved. SAGA returned a warning (saga_warning): show it to the user. To save anyway call again with dry_run=false and accept_saga_warnings=true.'
          : 'Nothing was saved. Review the preview with the user; call again with dry_run=false to save it.',
    };
  }
  if (warning && !opts.accept_saga_warnings) {
    return {
      mode: 'needs_confirmation',
      committed: false,
      ok: false,
      saga_warning: warning,
      reason: 'SAGA returned a warning for this document. Nothing was saved. Repeat with accept_saga_warnings=true only if the user accepts it.',
    };
  }
  const others = await otherAttachments(cfg, firm);
  if (others.length && !opts.allow_while_saga_open) {
    return {
      mode: 'refused',
      committed: false,
      ok: false,
      reason:
        'Other programs are connected to this firm database (probably SAGA itself). Close the firm in SAGA first, ' +
        'or pass allow_while_saga_open=true if you are sure.',
      other_connections: others,
    };
  }
  const backupPath = backupPathFor(cfg, firm);
  await backupDatabase(cfg, firm.dbPath, backupPath);
  const result = await withWrite(cfg, firm.dbPath, true, async (tx) => {
    const r = await work(tx);
    if (!r.ok) throw new UserError(`The real run was refused although the dry run passed; nothing was saved. ${JSON.stringify(r)}`);
    return r;
  });
  return {
    mode: 'committed',
    committed: true,
    backup_file: backupPath,
    backup_note: 'Full Firebird backup (.fbk) taken just before saving, on the database server. Restore it with gbak -c if needed.',
    ...result,
    next_step: 'Saved. Open the document in SAGA to check it.',
  };
}

// ---------------------------------------------------------------- invoices

interface PreparedLine {
  account: string; article: string; name: string; warehouse: string; warehouseName: string; type: string; unit: string;
  qty: number; price: number; net: number; vatRate: number; vat: number; total: number;
}

async function prepareInvoice(tx: WriteTx, kind: 'purchase' | 'sale', a: InvoiceInput) {
  const problems: string[] = [];
  if (!a.lines?.length) throw new UserError('At least one line is required.');
  const date = parseIsoDate(a.date, 'date');
  const due = a.due_date ? parseIsoDate(a.due_date, 'due_date') : date;
  if (due < date) problems.push('due_date is before the document date.');
  const number = text(a.number, 16);
  if (!number) problems.push('number is required.');
  const soc = await tx.q.one(`SELECT FIRST 1 IS_TVAI FROM SOCIET`);
  if (num(soc?.is_tvai) === 1) problems.push('The firm applies VAT on collection (TVA la incasare); invoices for such firms are not supported. Enter them in SAGA.');

  const partnerTable = kind === 'purchase' ? 'FURNIZORI' : 'CLIENTI';
  const partner = await tx.q.one(`SELECT COD, DENUMIRE, ANALITIC, BLOCAT FROM ${partnerTable} WHERE COD = ?`, [a.partner_code]);
  if (!partner) throw new UserError(`${kind === 'purchase' ? 'Supplier' : 'Customer'} with code "${a.partner_code}" does not exist in SAGA. Create it in SAGA first.`);
  if (num(partner.blocat) === 1) problems.push('The partner is marked as blocked in SAGA.');
  if (!partner.analitic) problems.push('The partner has no analytic account (ANALITIC) in SAGA.');

  if (!a.allow_duplicate_number) {
    const dup =
      kind === 'purchase'
        ? await tx.q.one(`SELECT FIRST 1 ID_INTRARE AS ID FROM INTRARI WHERE COD = ? AND NR_INTRARE = ?`, [a.partner_code, number])
        : await tx.q.one(`SELECT FIRST 1 ID_IESIRE AS ID FROM IESIRI WHERE NR_IESIRE = ? AND EXTRACT(YEAR FROM DATA) = ?`, [number, date.getFullYear()]);
    if (dup) problems.push(`A document with number ${number} already exists (id ${dup.id}).`);
  }

  const lines: PreparedLine[] = [];
  for (const [i, l] of a.lines.entries()) {
    const n = `line ${i + 1}`;
    if (!(l.quantity > 0) && !(l.quantity < 0)) problems.push(`${n}: quantity must be non-zero.`);
    if (!(l.unit_price >= 0)) problems.push(`${n}: unit_price must be >= 0 (use a negative quantity for returns).`);
    if (!VAT_RATES.includes(l.vat_rate)) problems.push(`${n}: vat_rate must be one of ${VAT_RATES.join(', ')}.`);
    const acc = await tx.q.one(`SELECT TRIM(CONT) AS CONT, BLOCAT FROM CONTURI WHERE CONT = ?`, [l.account.trim()]);
    if (!acc) problems.push(`${n}: account ${l.account} does not exist in the chart of accounts.`);
    else if (num(acc.blocat) === 1) problems.push(`${n}: account ${l.account} is blocked.`);
    let article: Row | undefined;
    let wh: Row | undefined;
    if (l.article_code) {
      article = await tx.q.one(`SELECT COD, DENUMIRE, UM, DEN_TIP FROM ARTICOLE WHERE COD = ?`, [l.article_code]);
      if (!article) problems.push(`${n}: article ${l.article_code} does not exist in SAGA.`);
      if (!l.warehouse) problems.push(`${n}: warehouse is required for an article line.`);
    }
    if (l.warehouse) {
      wh = await tx.q.one(`SELECT COD, DENUMIRE FROM GESTIUNI WHERE COD = ?`, [l.warehouse]);
      if (!wh) problems.push(`${n}: warehouse ${l.warehouse} does not exist.`);
    }
    if (!l.article_code && !l.description) problems.push(`${n}: give an article_code or a description.`);
    const net = r2(l.quantity * l.unit_price);
    const vat = r2((net * l.vat_rate) / 100);
    lines.push({
      account: l.account.trim(),
      article: l.article_code ?? '',
      name: text(l.description ?? String(article?.denumire ?? ''), 60),
      warehouse: l.warehouse ?? '',
      warehouseName: text(String(wh?.denumire ?? ''), 24),
      // The SAGA program stores the type name "Nedefinit" on lines without an article.
      type: text(article ? String(article.den_tip ?? '') : 'Nedefinit', 36),
      unit: text(article ? String(article.um ?? '') : (l.unit ?? ''), 5),
      qty: l.quantity, price: l.unit_price, net, vatRate: l.vat_rate, vat, total: r2(net + vat),
    });
  }
  const totals = {
    net: r2(lines.reduce((s, l) => s + l.net, 0)),
    vat: r2(lines.reduce((s, l) => s + l.vat, 0)),
  };
  return {
    problems, date, due, number, partner, lines,
    totals: { ...totals, total: r2(totals.net + totals.vat) },
  };
}

async function postingPreview(tx: WriteTx, id: number, currency = false) {
  const ledger = await tx.q.all(
    `SELECT CONT_D AS DEBIT_ACCOUNT, CONT_C AS CREDIT_ACCOUNT, SUMA AS AMOUNT${currency ? ', COD_VALUTA AS CURRENCY, SUMA_VAL AS AMOUNT_CURRENCY' : ''},
            EXPLICATIE AS TEXT FROM REGISTRU WHERE ID_NOTA = ? ORDER BY PK`,
    [id],
  );
  const stock = await tx.q.all(
    `SELECT COD_ART AS ARTICLE, GESTIUNE AS WAREHOUSE, CANTITATE AS QUANTITY, PRET AS PRICE FROM MISCARI WHERE ID = ? ORDER BY PK`,
    [id],
  ).catch(() => []);
  return { ledger, stock };
}

function procResult(r: Row | undefined): { message: string; code: number } {
  return { message: String(r?.mtextmesaj ?? '').trim(), code: num(r?.succes) };
}

/** Round half away from zero to 4 decimals (Firebird ROUND), tolerant of float noise. */
function r4(n: number): number {
  const v = (Math.sign(n) * Math.round(Math.abs(n) * 10000 * (1 + 1e-12))) / 10000;
  return Object.is(v, -0) ? 0 : v;
}

/** Currency of an invoice request: null for lei. */
function currencyOf(a: InvoiceInput, problems: string[]): { code: string; rate: number } | null {
  const code = (a.currency ?? '').trim().toUpperCase();
  if (!code || code === 'RON' || code === 'LEI') {
    if (a.exchange_rate !== undefined) problems.push('exchange_rate is only used together with a foreign currency.');
    return null;
  }
  if (!/^[A-Z]{3}$/.test(code)) problems.push('currency must be a 3-letter ISO code such as EUR or USD.');
  const rate = Number(a.exchange_rate);
  if (!(rate > 0)) problems.push('exchange_rate (lei for one unit of the currency, e.g. 4.9871) is required for a foreign-currency invoice.');
  else if (r4(rate) !== rate) problems.push('exchange_rate may have at most 4 decimals (SAGA stores 4).');
  return { code, rate };
}

/** Next NIR (goods-received note) number, from SAGA's own MAXCOD, as the SAGA program does. */
async function nextNir(tx: WriteTx, table: 'INTRARI' | 'INTRD'): Promise<string> {
  const r = await tx.q.one(`EXECUTE PROCEDURE MAXCOD(?, 'NR_NIR', NULL, NULL, '', NULL, 1)`, [table]);
  const nir = String(r?.mmaxcod ?? '').trim();
  if (!nir) throw new UserError(`SAGA's MAXCOD returned no NIR number for ${table}.`);
  return clip(nir, 16);
}

/** SAGA's document type code (TIP_O): 001 for purchase invoices, 007 for sales invoices. */
const TIP_O = { purchase: '001', sale: '007' } as const;

export async function createPurchaseInvoice(cfg: Config, firm: Firm, a: InvoiceInput) {
  return runGuarded(cfg, firm, a, async (tx) => {
    const p = await prepareInvoice(tx, 'purchase', a);
    const cur = currencyOf(a, p.problems);
    if (a.vat_on_collection && a.reverse_charge) p.problems.push('vat_on_collection and reverse_charge cannot both be set.');
    if (a.vat_on_collection && cur) p.problems.push('vat_on_collection is not supported for foreign-currency invoices.');
    if (a.vat_on_collection && new Set(p.lines.filter((l) => l.vatRate !== 0).map((l) => l.vatRate)).size > 1) {
      p.problems.push('With vat_on_collection all lines must use the same VAT rate.');
    }
    if (cur && !a.allow_duplicate_number) {
      const dup = await tx.q.one(`SELECT FIRST 1 ID_INTRARE AS ID FROM INTRD WHERE COD = ? AND NR_INTRARE = ?`, [a.partner_code, p.number]);
      if (dup) p.problems.push(`A foreign-currency document with number ${p.number} already exists (id ${dup.id}).`);
    }
    if (p.problems.length) return { ok: false, problems: p.problems };
    return cur ? purchaseInCurrency(tx, a, p, cur) : purchaseInLei(tx, a, p);
  });
}

type Prepared = Awaited<ReturnType<typeof prepareInvoice>>;

async function purchaseInLei(tx: WriteTx, a: InvoiceInput, p: Prepared) {
  const id = await nextId(tx);
  const nir = await nextNir(tx, 'INTRARI');
  const unpaid = a.reverse_charge ? p.totals.net : p.totals.total;
  await tx.exec(
    `INSERT INTO INTRARI (ID_INTRARE, NR_NIR, NR_INTRARE, COD, DENUMIRE, TVAI, DATA, SCADENT, NEACHITAT, BAZA_TVA, TVA, TOTAL,
                          VALIDAT, CONT_FUR, TIP, DATA_DOC, INF_SUPLM, TIP_O)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, NULL, ?, ?)`,
    [id, nir, p.number, p.partner.cod, text(String(p.partner.denumire), 64), a.vat_on_collection ? 1 : 0, p.date, p.due, unpaid, p.totals.net, p.totals.vat,
      p.totals.total, p.partner.analitic, a.reverse_charge ? 'T' : '', text(a.note, 250), TIP_O.purchase],
  );
  for (const l of p.lines) {
    const idu = await nextId(tx);
    await tx.exec(
      `INSERT INTO INTR_DET (ID_U, ID_INTRARE, COD, DENUMIRE, GESTIUNE, DEN_GEST, DEN_TIP, UM, TVA_ART, CANTITATE, PRET_UNITAR,
                             VALOARE, TVA_DED, TOTAL, CONT)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [idu, id, l.article, l.name, l.warehouse, l.warehouseName, l.type, l.unit, l.vatRate, l.qty, l.price, l.net, l.vat, l.total, l.account],
    );
  }
  const res = procResult(await tx.q.one(`EXECUTE PROCEDURE INTRARI_VALID(?)`, [id]));
  if (res.code !== 0) return { ok: false, saga_message: res.message || `INTRARI_VALID returned SUCCES=${res.code}`, document_id: id };
  const posted = await tx.q.one(`SELECT VALIDAT FROM INTRARI WHERE ID_INTRARE = ?`, [id]);
  return {
    ok: posted?.validat === 'V',
    document_id: id,
    document: {
      kind: 'purchase', number: p.number, nir, date: formatDate(p.date), supplier: p.partner.denumire, account: p.partner.analitic, ...p.totals, unpaid,
      vat_on_collection: Boolean(a.vat_on_collection),
    },
    saga_message: res.message || null,
    posting: await postingPreview(tx, id),
  };
}

/**
 * Foreign-currency purchase: header INTRD + lines INTRD_DET, posted by SAGA's INTRARI_V_VALID.
 * Amounts follow what the SAGA program stores: unit price in lei = ROUND(price * rate, 4),
 * line value in lei = ROUND(quantity * unit price in lei, 2), VAT in lei = ROUND(value in currency * VAT% * rate, 2).
 */
async function purchaseInCurrency(tx: WriteTx, a: InvoiceInput, p: Prepared, cur: { code: string; rate: number }) {
  const lines = p.lines.map((l) => {
    const puLei = r4(l.price * cur.rate);
    const valLei = r2(l.qty * puLei);
    // SAGA computes the VAT from the currency value: ROUND(value in currency * rate% * exchange rate, 2).
    const vat = r2(((l.net * l.vatRate) / 100) * cur.rate);
    return { ...l, puLei, valLei, vat, total: r2(valLei + vat) };
  });
  const valVal = r2(lines.reduce((s, l) => s + l.net, 0));
  const valLei = r2(lines.reduce((s, l) => s + l.valLei, 0));
  const vat = r2(lines.reduce((s, l) => s + l.vat, 0));
  // Reverse charge: the supplier is owed only the net amount; otherwise also the VAT, converted at the same rate.
  const unpaidVal = a.reverse_charge ? valVal : r2(valVal + vat / cur.rate);
  const id = await nextId(tx);
  const nir = await nextNir(tx, 'INTRD');
  await tx.exec(
    `INSERT INTO INTRD (ID_INTRARE, NR_NIR, NR_INTRARE, COD, DENUMIRE, TVAI, CONT_FUR, DATA, SCADENT, NEACHITAT, NEACHITAT_VAL,
                        COD_VALUTA, CURS, CURS_TVA, VAL_VAL, VAL_LEI, BAZA_TVA, TOTAL, VALIDAT, TVA, TIP, DATA_DOC, INF_SUPLM, TIP_O)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, NULL, ?, ?)`,
    [id, nir, p.number, p.partner.cod, text(String(p.partner.denumire), 64), p.partner.analitic, p.date, p.due, unpaidVal,
      cur.code, cur.rate, cur.rate, valVal, valLei, valLei, r2(valLei + vat), vat, a.reverse_charge ? 'T' : '', text(a.note, 250), TIP_O.purchase],
  );
  for (const l of lines) {
    const idu = await nextId(tx);
    await tx.exec(
      `INSERT INTO INTRD_DET (ID_U, ID_INTRARE, GESTIUNE, DEN_GEST, COD, DENUMIRE, DEN_TIP, UM, CANTITATE, PU_VAL, PU_LEI,
                              VAL_VAL, VAL_LEI, BAZA_TVA, TVA_P, TVA, TOTAL, CONT)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [idu, id, l.warehouse, l.warehouseName, l.article, l.name, l.type, l.unit, l.qty, l.price, l.puLei,
        l.net, l.valLei, l.valLei, l.vatRate, l.vat, l.total, l.account],
    );
  }
  const res = procResult(await tx.q.one(`EXECUTE PROCEDURE INTRARI_V_VALID(?)`, [id]));
  if (res.code !== 0) return { ok: false, saga_message: res.message || `INTRARI_V_VALID returned SUCCES=${res.code}`, document_id: id };
  const posted = await tx.q.one(`SELECT VALIDAT, NEACHITAT_VAL FROM INTRD WHERE ID_INTRARE = ?`, [id]);
  return {
    ok: posted?.validat === 'V',
    document_id: id,
    document: {
      kind: 'purchase', number: p.number, nir, date: formatDate(p.date), supplier: p.partner.denumire, account: p.partner.analitic,
      currency: cur.code, exchange_rate: cur.rate, net_currency: valVal, net_lei: valLei, vat_lei: vat, total_lei: r2(valLei + vat),
      unpaid_currency: num(posted?.neachitat_val), reverse_charge: Boolean(a.reverse_charge),
    },
    saga_message: res.message || null,
    posting: await postingPreview(tx, id, true),
  };
}

export async function createSalesInvoice(cfg: Config, firm: Firm, a: InvoiceInput) {
  return runGuarded(cfg, firm, a, async (tx) => {
    if (a.vat_on_collection) return { ok: false, problems: ['vat_on_collection is only supported for purchases.'] };
    const p = await prepareInvoice(tx, 'sale', a);
    const cur = currencyOf(a, p.problems);
    if (a.reverse_charge && p.lines.some((l) => l.vatRate !== 0)) {
      p.problems.push('With reverse_charge (taxare inversa) on a sale every line must have vat_rate 0: the customer accounts for the VAT.');
    }
    if (cur && !a.allow_duplicate_number) {
      const dup = await tx.q.one(`SELECT FIRST 1 ID_IESIRE AS ID FROM EXPORT WHERE NR_IESIRE = ? AND EXTRACT(YEAR FROM DATA) = ?`, [p.number, p.date.getFullYear()]);
      if (dup) p.problems.push(`A foreign-currency document with number ${p.number} already exists (id ${dup.id}).`);
    }
    if (p.problems.length) return { ok: false, problems: p.problems };
    return cur ? saleInCurrency(tx, a, p, cur) : saleInLei(tx, a, p);
  });
}

async function saleInLei(tx: WriteTx, a: InvoiceInput, p: Prepared) {
  const id = await nextId(tx);
  await tx.exec(
    `INSERT INTO IESIRI (NR_IESIRE, ID_IESIRE, COD, DENUMIRE, TVAI, DATA, SCADENT, BAZA_TVA, TVA, VALIDAT, TOTAL, NEACHITAT,
                         CONT_CLI, TIP, DATA_DOC, INF_SUPLM, TIP_O)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, '', ?, ?, ?, ?, NULL, ?, ?)`,
    [p.number, id, p.partner.cod, text(String(p.partner.denumire), 64), p.date, p.due, p.totals.net, p.totals.vat, p.totals.total,
      p.totals.total, p.partner.analitic, a.reverse_charge ? 'T' : '', text(a.note, 250), TIP_O.sale],
  );
  for (const l of p.lines) {
    const idu = await nextId(tx);
    await tx.exec(
      `INSERT INTO IES_DET (ID_U, ID_IESIRE, GESTIUNE, DEN_GEST, COD, DENUMIRE, DEN_TIP, UM, TVA_ART, CANTITATE, PRET_UNITAR, PU_TVA,
                            VALOARE, TVA_DED, TOTAL, CONT)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [idu, id, l.warehouse, l.warehouseName, l.article, l.name, l.type, l.unit, l.vatRate, l.qty, l.price,
        r2(l.price * (1 + l.vatRate / 100)), l.net, l.vat, l.total, l.account],
    );
  }
  const res = procResult(await tx.q.one(`EXECUTE PROCEDURE IESIRI_VALID(?)`, [id]));
  if (res.code !== 0) return { ok: false, saga_message: res.message || `IESIRI_VALID returned SUCCES=${res.code}`, document_id: id };
  const posted = await tx.q.one(`SELECT VALIDAT FROM IESIRI WHERE ID_IESIRE = ?`, [id]);
  return {
    ok: posted?.validat === 'V',
    document_id: id,
    document: {
      kind: 'sale', number: p.number, date: formatDate(p.date), customer: p.partner.denumire, account: p.partner.analitic, ...p.totals,
      reverse_charge: Boolean(a.reverse_charge),
    },
    saga_message: res.message || null,
    posting: await postingPreview(tx, id),
  };
}

/**
 * Foreign-currency sale: header EXPORT + lines EXPORT_DET, posted by SAGA's IESIRI_V_VALID.
 * Line value in lei = ROUND(value in currency * rate, 2); VAT is kept both in lei and in the currency.
 * EXPORT.NEACHITAT holds the unpaid amount in the currency.
 */
async function saleInCurrency(tx: WriteTx, a: InvoiceInput, p: Prepared, cur: { code: string; rate: number }) {
  const lines = p.lines.map((l) => {
    const valLei = r2(l.net * cur.rate);
    return {
      ...l, valLei, priceLei: r4(valLei / l.qty),
      vat: r2((valLei * l.vatRate) / 100), vatVal: r2((l.net * l.vatRate) / 100),
    };
  });
  const valVal = r2(lines.reduce((s, l) => s + l.net, 0));
  const valLei = r2(lines.reduce((s, l) => s + l.valLei, 0));
  const vat = r2(lines.reduce((s, l) => s + l.vat, 0));
  const vatVal = r2(lines.reduce((s, l) => s + l.vatVal, 0));
  const id = await nextId(tx);
  await tx.exec(
    `INSERT INTO EXPORT (NR_IESIRE, ID_IESIRE, COD, DENUMIRE, TVAI, DATA, SCADENT, COD_VALUTA, CURS, VAL_VAL, BAZA_TVA, TVA, TVA_VAL,
                         VALIDAT, TOTAL, NEACHITAT, CONT_CLI, TIP, INF_SUPLM, DATA_DOC, TIP_O)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, ?, ?, ?, ?, NULL, ?)`,
    [p.number, id, p.partner.cod, text(String(p.partner.denumire), 64), p.date, p.due, cur.code, cur.rate, valVal, valLei, vat, vatVal,
      r2(valVal + vatVal), p.partner.analitic, a.reverse_charge ? 'T' : '', text(a.note, 250), TIP_O.sale],
  );
  for (const l of lines) {
    const idu = await nextId(tx);
    await tx.exec(
      `INSERT INTO EXPORT_DET (ID_U, ID_IESIRE, GESTIUNE, DEN_GEST, COD, DENUMIRE, UM, TVA_ART, CANTITATE, PU_VAL, PRET_UNITAR,
                               VAL_VAL, VALOARE, TVA_DED, TVA_VAL, TOTAL, CONT, DEN_TIP)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [idu, id, l.warehouse, l.warehouseName, l.article, l.name, l.unit, l.vatRate, l.qty, l.price, l.priceLei,
        l.net, l.valLei, l.vat, l.vatVal, l.account, l.type],
    );
  }
  const res = procResult(await tx.q.one(`EXECUTE PROCEDURE IESIRI_V_VALID(?)`, [id]));
  if (res.code !== 0) return { ok: false, saga_message: res.message || `IESIRI_V_VALID returned SUCCES=${res.code}`, document_id: id };
  const posted = await tx.q.one(`SELECT VALIDAT, NEACHITAT FROM EXPORT WHERE ID_IESIRE = ?`, [id]);
  return {
    ok: posted?.validat === 'V',
    document_id: id,
    document: {
      kind: 'sale', number: p.number, date: formatDate(p.date), customer: p.partner.denumire, account: p.partner.analitic,
      currency: cur.code, exchange_rate: cur.rate, net_currency: valVal, vat_currency: vatVal, net_lei: valLei, vat_lei: vat,
      unpaid_currency: num(posted?.neachitat), reverse_charge: Boolean(a.reverse_charge),
    },
    saga_message: res.message || null,
    posting: await postingPreview(tx, id, true),
  };
}

// ---------------------------------------------------------------- payments

export async function recordPayment(cfg: Config, firm: Firm, a: PaymentInput) {
  return runGuarded(cfg, firm, a, async (tx) => {
    const problems: string[] = [];
    const date = parseIsoDate(a.date, 'date');
    if (!a.allocations?.length) throw new UserError('allocations must list at least one invoice.');
    const supplier = a.direction === 'supplier_payment';
    const idCol = supplier ? 'ID_INTRARE' : 'ID_IESIRE';
    const noCol = supplier ? 'NR_INTRARE' : 'NR_IESIRE';
    const accCol = supplier ? 'CONT_FUR' : 'CONT_CLI';
    // Lei invoices live in INTRARI / IESIRI, foreign-currency ones in INTRD / EXPORT.
    const leiHead = supplier ? 'INTRARI' : 'IESIRI';
    const valHead = supplier ? 'INTRD' : 'EXPORT';
    const valUnpaid = supplier ? 'NEACHITAT_VAL' : 'NEACHITAT';
    const treasury = a.treasury_account.trim();
    const docNo = text(a.document_number, 16);
    if (!docNo) problems.push('document_number is required (receipt / payment order / statement number).');

    // No SAGA procedure exists for payments, so the closed-period rule is checked here.
    const soc = await tx.q.one(`SELECT FIRST 1 DATA_INCH, IS_TVAI FROM SOCIET`);
    const conf = await tx.q.one(
      `SELECT FIRST 1 TRIM(TVADE) AS TVADE, TRIM(TVANEP) AS TVANEP, TRIM(CHELTDC) AS CHELTDC, TRIM(VENDC) AS VENDC FROM C_CONF`,
    );
    if (soc?.data_inch && formatDate(date) <= String(soc.data_inch)) {
      problems.push(`The date ${formatDate(date)} is in a closed period (closed through ${soc.data_inch}).`);
    }
    if (a.method === 'cash' && !treasury.startsWith('531')) problems.push('For cash, treasury_account must be a 531x account (e.g. 5311).');
    if (a.method === 'bank' && !treasury.startsWith('512')) problems.push('For bank, treasury_account must be a 512x account (e.g. 5121 or 5121.1).');
    // SAGA leaves CONTURI.COD_VALUTA empty even for currency accounts; the plan of accounts
    // marks them by number: 5124 (bank) and 5314 (cash) are foreign-currency treasury accounts.
    const treasuryInCurrency = treasury.startsWith('5124') || treasury.startsWith('5314');
    const tAcc = await tx.q.one(`SELECT TRIM(CONT) AS CONT, BLOCAT FROM CONTURI WHERE CONT = ?`, [treasury]);
    if (!tAcc) problems.push(`Account ${treasury} does not exist in the chart of accounts.`);
    else if (num(tAcc.blocat) === 1) problems.push(`Account ${treasury} is blocked.`);

    const invoices: Row[] = [];
    let partnerCode: string | undefined;
    let partnerAcc: string | undefined;
    let currency: string | undefined;
    let rate: number | undefined;
    for (const al of a.allocations) {
      if (!(al.amount > 0)) { problems.push(`Invoice ${al.invoice_id}: amount must be > 0.`); continue; }
      let inv = await tx.q.one(
        `SELECT ${idCol} AS ID, ${noCol} AS NUMBER, COD, DENUMIRE, ${accCol} AS ACC, NEACHITAT AS UNPAID, VALIDAT, TVAI, DATA,
                'RON' AS CURRENCY, 0 AS RATE
           FROM ${leiHead} WHERE ${idCol} = ?`,
        [al.invoice_id],
      );
      if (!inv) {
        inv = await tx.q.one(
          `SELECT ${idCol} AS ID, ${noCol} AS NUMBER, COD, DENUMIRE, ${accCol} AS ACC, ${valUnpaid} AS UNPAID, VALIDAT, TVAI, DATA,
                  TRIM(COD_VALUTA) AS CURRENCY, CURS AS RATE
             FROM ${valHead} WHERE ${idCol} = ?`,
          [al.invoice_id],
        );
      }
      if (!inv) { problems.push(`Invoice ${al.invoice_id} not found among ${supplier ? 'purchases' : 'sales'}.`); continue; }
      const inCurrency = inv.currency !== 'RON';
      if (inv.validat !== 'V') problems.push(`Invoice ${inv.number} is not posted (validated) in SAGA.`);
      if (num(soc?.is_tvai) === 1) problems.push('The firm applies VAT on collection (TVA la incasare); payments for such firms are not supported. Enter them in SAGA.');
      if (currency !== undefined && currency !== inv.currency) problems.push('All allocated invoices must be in the same currency (lei and foreign-currency invoices are paid separately).');
      if (rate !== undefined && inCurrency && rate !== num(inv.rate)) problems.push('All allocated foreign-currency invoices must have the same exchange rate; record one payment per invoice.');
      currency = String(inv.currency);
      rate = num(inv.rate);
      if (!inCurrency && treasuryInCurrency) problems.push(`Account ${treasury} is a foreign-currency account; invoice ${inv.number} is in lei.`);
      let vatPart = 0;
      let vatRate = 0;
      if (num(inv.tvai) === 1 && inCurrency) {
        problems.push(`Invoice ${inv.number}: VAT on collection on a foreign-currency invoice is not supported.`);
      } else if (num(inv.tvai) === 1) {
        // Purchase from a supplier that applies VAT on collection: SAGA moves the paid share of the VAT
        // from 4428 (C_CONF.TVANEP) to 4426 (C_CONF.TVADE) with the payment.
        if (!supplier) problems.push(`Invoice ${inv.number}: customer invoices with VAT on collection are not supported.`);
        else if (!conf?.tvade || !conf?.tvanep) problems.push('C_CONF has no VAT accounts (TVADE / TVANEP) configured.');
        else {
          const v = await tx.q.one(
            `SELECT i.TVA, i.TOTAL, (SELECT COALESCE(SUM(nf.TVAINC), 0) FROM NOTE_FACTURI nf WHERE nf.ID_FACTURA = i.ID_INTRARE) AS PAID_VAT,
                    (SELECT COUNT(DISTINCT d.TVA_ART) FROM INTR_DET d WHERE d.ID_INTRARE = i.ID_INTRARE AND d.TVA_ART <> 0) AS RATES,
                    (SELECT MAX(d.TVA_ART) FROM INTR_DET d WHERE d.ID_INTRARE = i.ID_INTRARE) AS RATE
               FROM INTRARI i WHERE i.ID_INTRARE = ?`,
            [inv.id],
          );
          if (num(v?.rates) > 1) problems.push(`Invoice ${inv.number}: VAT on collection with several VAT rates is not supported.`);
          const closes = r2(al.amount) === r2(num(inv.unpaid));
          vatPart = closes ? r2(num(v?.tva) - num(v?.paid_vat)) : num(v?.total) ? r2((al.amount * num(v?.tva)) / num(v?.total)) : 0;
          vatRate = num(v?.rate);
        }
      }
      const unit = inCurrency ? ` ${inv.currency}` : '';
      if (r2(al.amount) > r4(num(inv.unpaid))) problems.push(`Invoice ${inv.number}: amount ${al.amount}${unit} exceeds the unpaid ${num(inv.unpaid)}${unit}.`);
      if (partnerCode && partnerCode !== inv.cod) problems.push('All allocated invoices must belong to the same partner.');
      if (partnerAcc && partnerAcc !== inv.acc) problems.push('All allocated invoices must use the same partner account.');
      partnerCode = String(inv.cod);
      partnerAcc = String(inv.acc);
      invoices.push({ ...inv, pay: r2(al.amount), vat_part: vatPart, vat_rate: vatRate });
    }
    const inCurrency = currency !== 'RON';
    const payRate = a.payment_rate === undefined ? undefined : Number(a.payment_rate);
    if (payRate !== undefined) {
      if (!inCurrency) problems.push('payment_rate is only used for foreign-currency invoices.');
      else if (!(payRate > 0) || r4(payRate) !== payRate) problems.push('payment_rate must be > 0 with at most 4 decimals.');
      else if (!conf?.cheltdc || !conf?.vendc) problems.push('C_CONF has no exchange-difference accounts (CHELTDC / VENDC, normally 6651 / 7651).');
    }
    if (problems.length) return { ok: false, problems };

    // A foreign-currency payment is booked in lei at the invoice's own rate, as the SAGA program does;
    // exchange differences are left to SAGA's month-end closing (Diferente de curs).
    const totalVal = r2(invoices.reduce((s, i) => s + num(i.pay), 0));
    const total = inCurrency ? r2(totalVal * rate!) : totalVal;
    const name = String(invoices[0].denumire ?? '');
    const numbers = invoices.map((i) => i.number).join(',');
    const explanation = text(a.explanation ?? `${supplier ? 'Achit.' : 'Incas.'} ${name} nr.: ${numbers}`, 70);
    const noteId = await nextId(tx);
    const debit = supplier ? partnerAcc! : treasury;
    const credit = supplier ? treasury : partnerAcc!;
    const tip = a.method === 'cash' ? 'A' : '';
    const fel = (a.method === 'cash' ? 'Casa' : 'Banca') + (treasuryInCurrency ? ' - valuta' : '');
    const entries: Row[] = [{
      debit_account: debit, credit_account: credit, amount: total,
      ...(inCurrency ? { currency, exchange_rate: rate, amount_currency: totalVal } : {}), text: explanation,
    }];
    await tx.exec(
      `INSERT INTO REGISTRU (ID_NOTA, VALIDAT, CONT_D, CONT_C, ID_CONT_D, ID_CONT_C, SUMA, COD_VALUTA, CURS, SUMA_VAL, EXPLICATIE, DATA, NDP, FEL_D, TIP, COD)
       VALUES (?, 'l', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [noteId, debit, credit, debit, credit, total, inCurrency ? currency : '', inCurrency ? rate : 0, inCurrency ? totalVal : 0,
        explanation, date, docNo, fel, tip, partnerCode],
    );
    for (const inv of invoices) {
      if (inCurrency) {
        await tx.exec(`INSERT INTO NOTE_FACTURI_VAL (ID_NOTA, ID_FACTURA, DATA, SUMA) VALUES (?, ?, ?, ?)`, [noteId, inv.id, date, inv.pay]);
        // SAGA's own function recomputes the unpaid amount in the currency from all payment links.
        await tx.q.one(`SELECT REACTNEACHITATVAL(?, ?) AS R FROM RDB$DATABASE`, [inv.id, supplier ? 'Intrari - valuta' : 'Iesiri - valuta']);
        const after = await tx.q.one(`SELECT ${valUnpaid} AS UNPAID FROM ${valHead} WHERE ${idCol} = ?`, [inv.id]);
        const expected = r4(num(inv.unpaid) - num(inv.pay));
        if (!after || Math.abs(num(after.unpaid) - expected) > 0.0001) {
          throw new UserError(`Invoice ${inv.number}: SAGA computed an unpaid amount of ${num(after?.unpaid)} instead of ${expected}; nothing was saved.`);
        }
        inv.unpaid_after = num(after.unpaid);
        continue;
      }
      if (num(inv.vat_part) !== 0) {
        const vatText = text(`TVA deductibila la plata ${name} nr.: ${inv.number}`, 70);
        await tx.exec(
          `INSERT INTO REGISTRU (ID_NOTA, VALIDAT, CONT_D, CONT_C, ID_CONT_D, ID_CONT_C, SUMA, EXPLICATIE, DATA, NDP, FEL_D, TIP, COD)
           VALUES (?, 'l', ?, ?, ?, ?, ?, ?, ?, ?, 'TVA - plata', ?, '')`,
          [noteId, conf!.tvade, conf!.tvanep, conf!.tvade, conf!.tvanep, inv.vat_part, vatText, date, text(String(inv.number), 16), tip],
        );
        entries.push({ debit_account: conf!.tvade, credit_account: conf!.tvanep, amount: inv.vat_part, text: vatText });
      }
      await tx.exec(`INSERT INTO NOTE_FACTURI (ID_NOTA, ID_FACTURA, DATA, SUMA, TVAINC, TVA_P) VALUES (?, ?, ?, ?, ?, ?)`, [
        noteId, inv.id, date, inv.pay, num(inv.vat_part), num(inv.vat_part) ? num(inv.vat_rate) : 0,
      ]);
      const upd = await tx.exec(
        `UPDATE ${leiHead} SET NEACHITAT = NEACHITAT - ? WHERE ${idCol} = ? AND NEACHITAT >= ? RETURNING NEACHITAT`,
        [inv.pay, inv.id, inv.pay],
      );
      // Firebird returns one all-NULL row from UPDATE ... RETURNING when nothing matched.
      if (!upd.length || upd[0].neachitat === null) throw new UserError(`Invoice ${inv.number} changed meanwhile; nothing was saved.`);
      inv.unpaid_after = upd[0].neachitat;
    }
    // Exchange difference, the way the SAGA program records it: a separate note on the same document number,
    // treasury account against 6651 / 7651 (C_CONF.CHELTDC / VENDC), in lei only. The partner account stays at the
    // invoice rate, so the invoices close at zero both in the currency and in lei.
    let difference: Row | null = null;
    if (inCurrency && payRate !== undefined && payRate !== rate) {
      const atPayRate = r2(totalVal * payRate);
      const diff = r2(atPayRate - total); // lei moved through the treasury account beyond the book value
      if (diff !== 0) {
        // Supplier payment: more lei left the bank -> loss (665); customer receipt: more lei came in -> gain (765).
        const loss = supplier ? diff > 0 : diff < 0;
        const dDebit = loss ? String(conf!.cheltdc) : treasury;
        const dCredit = loss ? treasury : String(conf!.vendc);
        const dText = text(`Dif. curs ${name}`, 70);
        const diffNote = await nextId(tx);
        await tx.exec(
          // Recent SAGA versions also mark this row as receipt / payment (IP I / P) with the document type (TIP_O 007 / 001).
          `INSERT INTO REGISTRU (ID_NOTA, VALIDAT, CONT_D, CONT_C, ID_CONT_D, ID_CONT_C, SUMA, EXPLICATIE, DATA, NDP, FEL_D, TIP, COD, IP, TIP_O)
           VALUES (?, 'l', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)`,
          [diffNote, dDebit, dCredit, dDebit, dCredit, Math.abs(diff), dText, date, docNo, fel, tip, supplier ? 'P' : 'I', supplier ? '001' : '007'],
        );
        difference = {
          note_id: diffNote, debit_account: dDebit, credit_account: dCredit, amount: Math.abs(diff), text: dText,
          kind: loss ? 'loss (665)' : 'gain (765)', invoice_rate: rate, payment_rate: payRate, lei_at_payment_rate: atPayRate,
        };
        entries.push({ debit_account: dDebit, credit_account: dCredit, amount: Math.abs(diff), text: dText });
      }
    }
    return {
      ok: true,
      note_id: noteId,
      ...(difference ? { exchange_difference: difference } : {}),
      entry: {
        date: formatDate(date), debit_account: debit, credit_account: credit, amount: total, document_number: docNo, text: explanation,
        ...(inCurrency ? { currency, exchange_rate: rate, amount_currency: totalVal } : {}),
      },
      ledger_rows: entries,
      invoices: invoices.map((i) => ({
        id: i.id, number: i.number, ...(inCurrency ? { currency } : {}),
        paid_now: i.pay, unpaid_before: num(i.unpaid), unpaid_after: num(i.unpaid_after),
        ...(num(i.vat_part) ? { vat_on_collection_moved: i.vat_part } : {}),
      })),
      caveat:
        'SAGA has no stored procedure for payments; this follows the rows the SAGA program writes. Check the register in SAGA (Casa/Banca) after saving.' +
        (inCurrency
          ? ' The invoice is paid off at its own rate; ' +
            (payRate === undefined ? 'no payment_rate was given, so no exchange difference was booked. ' : '') +
            'Revaluation of open balances at month end is left to SAGA\'s closing.'
          : ''),
    };
  });
}

// ---------------------------------------------------------------- master data

interface MasterCommon {
  dry_run?: boolean;
  allow_while_saga_open?: boolean;
}

export interface PartnerInput extends MasterCommon {
  kind: 'supplier' | 'customer';
  name: string;
  fiscal_code?: string;
  trade_register?: string;
  country?: string;
  county?: string;
  city?: string;
  address?: string;
  bank?: string;
  iban?: string;
  phone?: string;
  email?: string;
  note?: string;
  allow_duplicate?: boolean;
}

export interface AccountInput extends MasterCommon {
  account: string;
  name: string;
}

export interface ArticleInput extends MasterCommon {
  name: string;
  unit: string;
  vat_rate: number;
  type?: string;
  code?: string;
  sale_price?: number;
  allow_duplicate_name?: boolean;
}

export interface WarehouseInput extends MasterCommon {
  name: string;
  code?: string;
  keeper?: string;
}

/** SAGA's INSERTFC builds its INSERT by concatenating the values, so quotes must be doubled. */
function sagaLiteral(s: string): string {
  return s.replace(/'/g, "''");
}

function digits(s: string): string {
  return s.replace(/\D/g, '');
}

async function nextCode(tx: WriteTx, table: string, len: number, indexFlag: string): Promise<string> {
  const soc = await tx.q.one(`SELECT FIRST 1 INDICE, ${indexFlag} AS USE_INDEX FROM SOCIET`);
  const series = soc?.indice && num(soc.use_index) === 1 ? String(soc.indice).trim() : '';
  const r = await tx.q.one(`EXECUTE PROCEDURE MAXCOD(?, 'COD', 0, ?, ?, NULL, 1)`, [table, len, series]);
  const code = String(r?.mmaxcod ?? '').trim();
  if (!code) throw new UserError(`SAGA's MAXCOD returned no code for ${table}.`);
  return code;
}

export async function createPartner(cfg: Config, firm: Firm, a: PartnerInput) {
  return runGuarded(cfg, firm, a, async (tx) => {
    const problems: string[] = [];
    const table = a.kind === 'supplier' ? 'FURNIZORI' : 'CLIENTI';
    const name = text(a.name, 64);
    if (!name) problems.push('name is required.');
    const country = (a.country ?? 'RO').trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(country)) problems.push('country must be a 2-letter code such as RO, DE, FR.');
    const county = (a.county ?? '').trim().toUpperCase();
    if (county && !/^[A-Z]{1,2}$/.test(county)) problems.push('county must be the 1-2 letter county code (e.g. B, CJ, IS).');
    const fiscal = text(a.fiscal_code, 20).toUpperCase();
    if (country === 'RO' && fiscal && !/^(RO\s?)?\d{2,13}$/.test(fiscal)) problems.push('fiscal_code for a Romanian partner must be a CUI (optionally with RO) or a CNP.');
    const email = text(a.email, 100);
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) problems.push('email does not look valid.');
    const conf = await tx.q.one(`SELECT FIRST 1 TRIM(FUR) AS FUR, TRIM(CLI) AS CLI FROM C_CONF`);
    if (!conf?.fur || !conf?.cli) problems.push('The firm has no default supplier/customer accounts configured in SAGA (C_CONF).');

    if (!a.allow_duplicate) {
      const fd = digits(fiscal);
      const same = await tx.q.all(
        `SELECT COD, DENUMIRE, COD_FISCAL FROM ${table}
          WHERE COALESCE(BLOCAT, 0) <> 1 AND (UPPER(TRIM(DENUMIRE)) = UPPER(?) ${fd ? `OR COD_FISCAL IN (?, ?, ?)` : ''})`,
        fd ? [name, fd, `RO${fd}`, `RO ${fd}`] : [name],
      );
      if (same.length) {
        return {
          ok: false,
          problems: [`A ${a.kind} with the same name or fiscal code already exists. Use it, or pass allow_duplicate=true.`],
          existing: same,
        };
      }
    }
    if (problems.length) return { ok: false, problems };

    const r = await tx.q.one(
      `EXECUTE PROCEDURE INSERTFC(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0)`,
      [table, name, fiscal, county, text(a.city, 46), text(a.address, 100), country, text(a.bank, 48), text(a.iban, 36).replace(/\s/g, ''),
        text(a.note, 200), text(a.trade_register, 16), text(a.phone, 20), email].map((v) => sagaLiteral(String(v))),
    );
    const code = String(r?.mcodtert ?? '').trim();
    const created = code ? await tx.q.one(`SELECT COD, DENUMIRE, COD_FISCAL, ANALITIC, TARA FROM ${table} WHERE COD = ?`, [code]) : undefined;
    if (!created) return { ok: false, problems: ['SAGA (INSERTFC) did not create the partner.'] };
    if (name.includes("'")) {
      // INSERTFC passes the (quote-doubled) name straight to INSSIN as well; store the real name on the account.
      await tx.exec(`UPDATE CONTURI SET DENUMIRE = ? WHERE CONT = ? AND DENUMIRE = ?`, [name, created.analitic, sagaLiteral(name)]);
    }
    const acc = await tx.q.one(`SELECT TRIM(CONT) AS CONT, DENUMIRE FROM CONTURI WHERE CONT = ?`, [created.analitic]);
    const shared = await tx.q.one(`SELECT COUNT(*) AS N FROM ${table} WHERE ANALITIC = ?`, [created.analitic]);
    if (!acc) return { ok: false, problems: [`SAGA did not create the analytic account ${created.analitic}.`] };
    if (num(shared?.n) > 1) {
      return { ok: false, problems: [`The new partner's account ${created.analitic} is already used by another partner; fix the partner codes in SAGA first.`] };
    }
    return { ok: true, saga_message: null, partner: { kind: a.kind, code, ...created }, analytic_account: acc };
  });
}

export async function createAccount(cfg: Config, firm: Firm, a: AccountInput) {
  return runGuarded(cfg, firm, a, async (tx) => {
    const problems: string[] = [];
    const account = (a.account ?? '').trim().toUpperCase();
    const name = text(a.name, 64);
    if (!/^\d{3,4}(\.[0-9A-Z]{1,10})+$/.test(account) || account.length > 20) {
      problems.push('account must be an analytic account: an existing 3-4 digit synthetic account, a dot and a suffix (e.g. 5121.2, 628.01, 401.ABC).');
    }
    if (!name) problems.push('name is required.');
    if (problems.length) return { ok: false, problems };
    const synthetic = account.slice(0, account.indexOf('.'));
    if (await tx.q.one(`SELECT CONT FROM CONTURI WHERE CONT = ?`, [account])) return { ok: false, problems: [`Account ${account} already exists.`] };
    const syn = await tx.q.one(`SELECT TRIM(CONT) AS CONT, DENUMIRE, TIP, BLOCAT FROM CONTURI WHERE CONT = ?`, [synthetic]);
    if (!syn) return { ok: false, problems: [`Synthetic account ${synthetic} is not in the chart of accounts.`] };
    if (num(syn.blocat) === 1) return { ok: false, problems: [`Synthetic account ${synthetic} is blocked.`] };
    await tx.q.one(`EXECUTE PROCEDURE INSSIN(?, ?)`, [account, name]);
    const levels: string[] = [];
    for (let i = account.indexOf('.'); i > 0; i = account.indexOf('.', i + 1)) levels.push(account.slice(0, i));
    levels.push(account);
    const rows = await tx.q.all(
      `SELECT TRIM(CONT) AS CONT, DENUMIRE, TIP FROM CONTURI WHERE CONT IN (${levels.map(() => '?').join(', ')}) ORDER BY CONT`,
      levels,
    );
    if (!rows.some((r) => r.cont === account)) return { ok: false, problems: ['SAGA (INSSIN) did not create the account.'] };
    const direct = await tx.q.one(`SELECT COUNT(*) AS N FROM REGISTRU WHERE CONT_D = ? OR CONT_C = ?`, [synthetic, synthetic]);
    return {
      ok: true,
      saga_message: null,
      account: rows.find((r) => r.cont === account),
      chart_rows: rows,
      note: num(direct?.n)
        ? `${num(direct?.n)} existing ledger rows use ${synthetic} directly; they stay there. New entries should use the analytic account.`
        : undefined,
    };
  });
}

export async function createArticle(cfg: Config, firm: Firm, a: ArticleInput) {
  return runGuarded(cfg, firm, a, async (tx) => {
    const problems: string[] = [];
    const name = text(a.name, 60);
    const unit = text(a.unit, 5);
    if (!name) problems.push('name is required.');
    if (!unit) problems.push('unit is required (e.g. BUC, KG, ORE).');
    if (!VAT_RATES.includes(a.vat_rate)) problems.push(`vat_rate must be one of ${VAT_RATES.join(', ')}.`);
    if (a.sale_price !== undefined && !(a.sale_price >= 0)) problems.push('sale_price must be >= 0.');
    const typeCode = (a.type ?? '01').trim();
    const type =
      typeCode.length <= 2
        ? await tx.q.one(`SELECT COD, DENUMIRE FROM ART_TIP WHERE COD = ?`, [typeCode])
        : await tx.q.one(`SELECT FIRST 1 COD, DENUMIRE FROM ART_TIP WHERE UPPER(TRIM(DENUMIRE)) = UPPER(?)`, [typeCode]);
    if (!type) {
      const types = await tx.q.all(`SELECT COD, DENUMIRE FROM ART_TIP ORDER BY COD`);
      return { ok: false, problems: [`Article type "${typeCode}" does not exist.`], available_types: types };
    }
    let code = text(a.code, 16).toUpperCase();
    if (code && (await tx.q.one(`SELECT COD FROM ARTICOLE WHERE COD = ?`, [code]))) problems.push(`Article code ${code} already exists.`);
    if (!a.allow_duplicate_name && name) {
      const same = await tx.q.all(`SELECT COD, DENUMIRE FROM ARTICOLE WHERE UPPER(TRIM(DENUMIRE)) = UPPER(?)`, [name]);
      if (same.length) return { ok: false, problems: ['An article with the same name exists. Use it, or pass allow_duplicate_name=true.'], existing: same };
    }
    if (problems.length) return { ok: false, problems };
    if (!code) code = await nextCode(tx, 'ARTICOLE', 8, 'INDICE_ART');
    const price = r2(a.sale_price ?? 0);
    await tx.exec(
      `INSERT INTO ARTICOLE (COD, DENUMIRE, UM, TVA, TIP, DEN_TIP, PRET_VANZ, PRET_V_TVA) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [code, name, unit, a.vat_rate, type.cod, type.denumire, price, r2(price * (1 + a.vat_rate / 100))],
    );
    return {
      ok: true,
      saga_message: null,
      article: await tx.q.one(`SELECT COD, DENUMIRE, UM, TVA, TIP, DEN_TIP, PRET_VANZ, PRET_V_TVA FROM ARTICOLE WHERE COD = ?`, [code]),
      note: 'Only the basic fields are filled; set the rest (bar code, group, e-Factura code ...) in SAGA if needed.',
    };
  });
}

export async function createWarehouse(cfg: Config, firm: Firm, a: WarehouseInput) {
  return runGuarded(cfg, firm, a, async (tx) => {
    const name = text(a.name, 24);
    if (!name) return { ok: false, problems: ['name is required.'] };
    let code = text(a.code, 4).toUpperCase();
    if (code && (await tx.q.one(`SELECT COD FROM GESTIUNI WHERE COD = ?`, [code]))) return { ok: false, problems: [`Warehouse code ${code} already exists.`] };
    const same = await tx.q.all(`SELECT COD, DENUMIRE FROM GESTIUNI WHERE UPPER(TRIM(DENUMIRE)) = UPPER(?)`, [name]);
    if (same.length) return { ok: false, problems: ['A warehouse with the same name exists.'], existing: same };
    if (!code) code = await nextCode(tx, 'GESTIUNI', 4, 'INDICE_GEST');
    const soc = await tx.q.one(`SELECT FIRST 1 TIP_EVAL FROM SOCIET`);
    await tx.exec(`INSERT INTO GESTIUNI (COD, DENUMIRE, GESTIONAR, TIP_EVAL) VALUES (?, ?, ?, ?)`, [code, name, text(a.keeper, 48), num(soc?.tip_eval)]);
    return {
      ok: true,
      saga_message: null,
      warehouse: await tx.q.one(`SELECT COD, DENUMIRE, GESTIONAR, TIP_EVAL FROM GESTIUNI WHERE COD = ?`, [code]),
      note: 'The valuation method is copied from the firm settings; check the warehouse in SAGA.',
    };
  });
}

export async function backupNow(cfg: Config, firm: Firm) {
  if (!cfg.writes.enabled) throw new UserError('Backups through this server are available only when write tools are enabled.');
  const path = backupPathFor(cfg, firm);
  await backupDatabase(cfg, firm.dbPath, path);
  return { backup_file: path, note: 'Created by the Firebird server on its own disk.' };
}
