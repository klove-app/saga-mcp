/**
 * EXPERIMENTAL write operations. Off unless the person running the server
 * enables them (SAGA_MCP_ENABLE_WRITES=1 or --enable-writes).
 *
 * Safety model:
 *  1. Inputs are validated against the firm's own data (partner, articles,
 *     warehouses, accounts must already exist; nothing is created implicitly).
 *  2. Every call first runs as a DRY RUN inside a transaction that is rolled
 *     back. For invoices, SAGA's own posting procedure (INTRARI_VALID /
 *     IESIRI_VALID) runs in that transaction, so SAGA's own checks (closed
 *     period, stock, ...) decide, and the preview shows the exact ledger rows.
 *  3. Only when dry_run=false and the dry run succeeded: refuse if other
 *     connections (e.g. the SAGA program) are attached, unless explicitly
 *     allowed; take a full Firebird backup; then repeat the same work and commit.
 *  4. Ledger rows are never inserted directly for invoices; SAGA's procedure
 *     writes them. Payments follow the row pattern the SAGA program itself
 *     writes (one REGISTRU row + NOTE_FACTURI links + lower NEACHITAT).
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
      type: text(String(article?.den_tip ?? ''), 36),
      unit: text(String(article?.um ?? ''), 5),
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

async function postingPreview(tx: WriteTx, id: number) {
  const ledger = await tx.q.all(
    `SELECT CONT_D AS DEBIT_ACCOUNT, CONT_C AS CREDIT_ACCOUNT, SUMA AS AMOUNT, EXPLICATIE AS TEXT FROM REGISTRU WHERE ID_NOTA = ? ORDER BY PK`,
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

export async function createPurchaseInvoice(cfg: Config, firm: Firm, a: InvoiceInput) {
  return runGuarded(cfg, firm, a, async (tx) => {
    const p = await prepareInvoice(tx, 'purchase', a);
    if (p.problems.length) return { ok: false, problems: p.problems };
    const id = await nextId(tx);
    const unpaid = a.reverse_charge ? p.totals.net : p.totals.total;
    await tx.exec(
      `INSERT INTO INTRARI (ID_INTRARE, NR_NIR, NR_INTRARE, COD, DENUMIRE, TVAI, DATA, SCADENT, NEACHITAT, BAZA_TVA, TVA, TOTAL,
                            VALIDAT, CONT_FUR, TIP, DATA_DOC, INF_SUPLM)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?)`,
      [id, p.number, p.number, p.partner.cod, text(String(p.partner.denumire), 64), p.date, p.due, unpaid, p.totals.net, p.totals.vat,
        p.totals.total, p.partner.analitic, a.reverse_charge ? 'T' : '', p.date, text(a.note, 250)],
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
      document: { kind: 'purchase', number: p.number, date: formatDate(p.date), supplier: p.partner.denumire, account: p.partner.analitic, ...p.totals, unpaid },
      saga_message: res.message || null,
      posting: await postingPreview(tx, id),
    };
  });
}

export async function createSalesInvoice(cfg: Config, firm: Firm, a: InvoiceInput) {
  return runGuarded(cfg, firm, a, async (tx) => {
    if (a.reverse_charge) return { ok: false, problems: ['reverse_charge is only supported for purchases.'] };
    const p = await prepareInvoice(tx, 'sale', a);
    if (p.problems.length) return { ok: false, problems: p.problems };
    const id = await nextId(tx);
    await tx.exec(
      `INSERT INTO IESIRI (NR_IESIRE, ID_IESIRE, COD, DENUMIRE, TVAI, DATA, SCADENT, BAZA_TVA, TVA, VALIDAT, TOTAL, NEACHITAT,
                           CONT_CLI, TIP, DATA_DOC, INF_SUPLM)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, '', ?, ?, ?, '', ?, ?)`,
      [p.number, id, p.partner.cod, text(String(p.partner.denumire), 64), p.date, p.due, p.totals.net, p.totals.vat, p.totals.total,
        p.totals.total, p.partner.analitic, p.date, text(a.note, 250)],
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
      document: { kind: 'sale', number: p.number, date: formatDate(p.date), customer: p.partner.denumire, account: p.partner.analitic, ...p.totals },
      saga_message: res.message || null,
      posting: await postingPreview(tx, id),
    };
  });
}

// ---------------------------------------------------------------- payments

export async function recordPayment(cfg: Config, firm: Firm, a: PaymentInput) {
  return runGuarded(cfg, firm, a, async (tx) => {
    const problems: string[] = [];
    const date = parseIsoDate(a.date, 'date');
    if (!a.allocations?.length) throw new UserError('allocations must list at least one invoice.');
    const supplier = a.direction === 'supplier_payment';
    const head = supplier ? 'INTRARI' : 'IESIRI';
    const idCol = supplier ? 'ID_INTRARE' : 'ID_IESIRE';
    const noCol = supplier ? 'NR_INTRARE' : 'NR_IESIRE';
    const accCol = supplier ? 'CONT_FUR' : 'CONT_CLI';
    const treasury = a.treasury_account.trim();
    const docNo = text(a.document_number, 16);
    if (!docNo) problems.push('document_number is required (receipt / payment order / statement number).');

    // No SAGA procedure exists for payments, so the closed-period rule is checked here.
    const soc = await tx.q.one(`SELECT FIRST 1 DATA_INCH, IS_TVAI FROM SOCIET`);
    if (soc?.data_inch && formatDate(date) <= String(soc.data_inch)) {
      problems.push(`The date ${formatDate(date)} is in a closed period (closed through ${soc.data_inch}).`);
    }
    if (a.method === 'cash' && !treasury.startsWith('531')) problems.push('For cash, treasury_account must be a 531x account (e.g. 5311).');
    if (a.method === 'bank' && !treasury.startsWith('512')) problems.push('For bank, treasury_account must be a 512x account (e.g. 5121 or 5121.1).');
    const tAcc = await tx.q.one(`SELECT TRIM(CONT) AS CONT, COD_VALUTA, BLOCAT FROM CONTURI WHERE CONT = ?`, [treasury]);
    if (!tAcc) problems.push(`Account ${treasury} does not exist in the chart of accounts.`);
    else {
      if (tAcc.cod_valuta && tAcc.cod_valuta !== 'RON' && tAcc.cod_valuta !== 'LEI') problems.push('Foreign-currency accounts are not supported.');
      if (num(tAcc.blocat) === 1) problems.push(`Account ${treasury} is blocked.`);
    }

    const invoices: Row[] = [];
    let partnerCode: string | undefined;
    let partnerAcc: string | undefined;
    for (const al of a.allocations) {
      if (!(al.amount > 0)) { problems.push(`Invoice ${al.invoice_id}: amount must be > 0.`); continue; }
      const inv = await tx.q.one(
        `SELECT ${idCol} AS ID, ${noCol} AS NUMBER, COD, DENUMIRE, ${accCol} AS ACC, NEACHITAT, VALIDAT, TVAI, DATA FROM ${head} WHERE ${idCol} = ?`,
        [al.invoice_id],
      );
      if (!inv) { problems.push(`Invoice ${al.invoice_id} not found among ${supplier ? 'purchases' : 'sales'}.`); continue; }
      if (inv.validat !== 'V') problems.push(`Invoice ${inv.number} is not posted (validated) in SAGA.`);
      if (num(inv.tvai) === 1 || num(soc?.is_tvai) === 1) problems.push(`Invoice ${inv.number}: VAT on collection (TVA la incasare) is not supported.`);
      if (r2(al.amount) > r2(num(inv.neachitat))) problems.push(`Invoice ${inv.number}: amount ${al.amount} exceeds the unpaid ${num(inv.neachitat)}.`);
      if (partnerCode && partnerCode !== inv.cod) problems.push('All allocated invoices must belong to the same partner.');
      if (partnerAcc && partnerAcc !== inv.acc) problems.push('All allocated invoices must use the same partner account.');
      partnerCode = String(inv.cod);
      partnerAcc = String(inv.acc);
      invoices.push({ ...inv, pay: r2(al.amount) });
    }
    if (problems.length) return { ok: false, problems };

    const total = r2(invoices.reduce((s, i) => s + num(i.pay), 0));
    const name = String(invoices[0].denumire ?? '');
    const numbers = invoices.map((i) => i.number).join(',');
    const explanation = text(a.explanation ?? `${supplier ? 'Achit.' : 'Incas.'} ${name} nr.: ${numbers}`, 70);
    const noteId = await nextId(tx);
    const debit = supplier ? partnerAcc! : treasury;
    const credit = supplier ? treasury : partnerAcc!;
    await tx.exec(
      `INSERT INTO REGISTRU (ID_NOTA, VALIDAT, CONT_D, CONT_C, SUMA, EXPLICATIE, DATA, NDP, FEL_D, TIP, COD)
       VALUES (?, 'l', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [noteId, debit, credit, total, explanation, date, docNo, a.method === 'cash' ? 'Casa' : 'Banca', a.method === 'cash' ? 'A' : '', partnerCode],
    );
    for (const inv of invoices) {
      await tx.exec(`INSERT INTO NOTE_FACTURI (ID_NOTA, ID_FACTURA, DATA, SUMA) VALUES (?, ?, ?, ?)`, [noteId, inv.id, date, inv.pay]);
      const upd = await tx.exec(
        `UPDATE ${head} SET NEACHITAT = NEACHITAT - ? WHERE ${idCol} = ? AND NEACHITAT >= ? RETURNING NEACHITAT`,
        [inv.pay, inv.id, inv.pay],
      );
      // Firebird returns one all-NULL row from UPDATE ... RETURNING when nothing matched.
      if (!upd.length || upd[0].neachitat === null) throw new UserError(`Invoice ${inv.number} changed meanwhile; nothing was saved.`);
      inv.unpaid_after = upd[0].neachitat;
    }
    return {
      ok: true,
      note_id: noteId,
      entry: { date: formatDate(date), debit_account: debit, credit_account: credit, amount: total, document_number: docNo, text: explanation },
      invoices: invoices.map((i) => ({ id: i.id, number: i.number, paid_now: i.pay, unpaid_before: num(i.neachitat), unpaid_after: num(i.unpaid_after) })),
      caveat:
        'SAGA has no stored procedure for payments; this follows the rows the SAGA program writes. Check the register in SAGA (Casa/Banca) after saving.',
    };
  });
}

export async function backupNow(cfg: Config, firm: Firm) {
  if (!cfg.writes.enabled) throw new UserError('Backups through this server are available only when write tools are enabled.');
  const path = backupPathFor(cfg, firm);
  await backupDatabase(cfg, firm.dbPath, path);
  return { backup_file: path, note: 'Created by the Firebird server on its own disk.' };
}
