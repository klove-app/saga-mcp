/** MCP tool registration. Read tools always; write tools only when enabled. */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Config } from './config.js';
import { withRead } from './db.js';
import { listFirms, resolveFirm } from './firms.js';
import { todayIso, UserError } from './format.js';
import { checkIdentifier, checkReadOnlySql, PAYROLL_TABLES } from './guard.js';
import * as R from './reports.js';
import * as W from './writes.js';

export const VERSION = '0.1.1';

const firm = z.string().optional().describe('Firm code (folder name such as "0001"). Optional when only one firm is configured.');
const dateFrom = z.string().describe('Start date, YYYY-MM-DD (inclusive).');
const dateTo = z.string().describe('End date, YYYY-MM-DD (inclusive).');
const limit = z.number().int().positive().optional().describe('Maximum rows to return.');
const offset = z.number().int().min(0).optional().describe('Rows to skip (for paging).');
const partnerKind = z.enum(['suppliers', 'customers']);
const docKind = z.enum(['purchases', 'sales']);

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

function ok(data: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 1) }] };
}

function fail(e: unknown): ToolResult {
  const msg = e instanceof UserError ? e.message : `Unexpected error: ${e instanceof Error ? e.message : String(e)}`;
  return { content: [{ type: 'text', text: msg }], isError: true };
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

export function buildServer(cfg: Config): McpServer {
  const server = new McpServer(
    { name: 'saga-mcp', version: VERSION },
    {
      instructions:
        'Unofficial tools for SAGA C. accounting databases (Romania). Amounts are in RON unless stated. ' +
        'Start with saga_list_firms and saga_firm_info. Read tools never change data. ' +
        (cfg.writes.enabled
          ? 'EXPERIMENTAL write tools are enabled: always run them with dry_run=true first, show the preview to the user, and only save (dry_run=false) after the user explicitly confirms.'
          : 'Write tools are disabled on this server.'),
    },
  );

  const read = <A extends Record<string, unknown>>(fn: (q: Parameters<Parameters<typeof withRead>[2]>[0], args: A) => Promise<unknown>) =>
    async (args: A): Promise<ToolResult> => {
      try {
        const f = resolveFirm(cfg, args.firm as string | undefined);
        const data = await withRead(cfg, f.dbPath, (q) => fn(q, args));
        return ok({ firm: f.code, ...(data as object) });
      } catch (e) {
        return fail(e);
      }
    };

  server.registerTool(
    'saga_list_firms',
    {
      title: 'List SAGA firms',
      description: 'Lists the SAGA firm databases this server can open (code and database path).',
      inputSchema: {},
      annotations: READ,
    },
    async () => {
      try {
        const firms = listFirms(cfg);
        return ok({
          firms: firms.map((f) => ({ code: f.code, database: f.dbPath, source: f.source })),
          default_firm: cfg.defaultFirm ?? (firms.length === 1 ? firms[0].code : null),
          writes_enabled: cfg.writes.enabled,
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'saga_firm_info',
    {
      title: 'Firm overview',
      description: 'Overview of one firm: last closed period, VAT settings, ledger date range, record counts, Firebird version.',
      inputSchema: { firm },
      annotations: READ,
    },
    read((q) => R.firmInfo(q)),
  );

  server.registerTool(
    'saga_list_accounts',
    {
      title: 'Chart of accounts',
      description: 'Accounts from the chart of accounts (planul de conturi), optionally filtered by prefix or by text in the name.',
      inputSchema: { firm, prefix: z.string().optional().describe('e.g. "401" or "5121"'), search: z.string().optional(), limit },
      annotations: READ,
    },
    read((q, a: { prefix?: string; search?: string; limit?: number }) => R.listAccounts(q, a, cfg.maxRows)),
  );

  server.registerTool(
    'saga_trial_balance',
    {
      title: 'Trial balance (balanta de verificare)',
      description:
        'Trial balance for a period: opening balance at 1 January, previous turnover, period turnover, totals and closing balance per account. ' +
        'level: synthetic (default; e.g. 401), analytic (as stored, e.g. 401.00012) or group3 (first 3 digits).',
      inputSchema: {
        firm, date_from: dateFrom, date_to: dateTo,
        prefix: z.string().optional().describe('Only accounts starting with this, e.g. "6" or "401".'),
        level: z.enum(['synthetic', 'analytic', 'group3']).optional(),
        include_zero: z.boolean().optional(),
      },
      annotations: READ,
    },
    read((q, a: Parameters<typeof R.trialBalance>[1]) => R.trialBalance(q, a)),
  );

  server.registerTool(
    'saga_account_ledger',
    {
      title: 'Account ledger (fisa contului)',
      description:
        'All entries of one account in a period with opening balance, running balance and closing balance. ' +
        'match=account (default) includes analytic sub-accounts ("401" -> 401, 401.x); match=prefix takes every account starting with the text.',
      inputSchema: { firm, account: z.string(), match: z.enum(['account', 'prefix']).optional(), date_from: dateFrom, date_to: dateTo, limit, offset },
      annotations: READ,
    },
    read((q, a: Parameters<typeof R.accountLedger>[1]) => R.accountLedger(q, a, cfg.maxRows)),
  );

  server.registerTool(
    'saga_journal',
    {
      title: 'General journal (registru jurnal)',
      description:
        'Ledger entries (REGISTRU) in a period, filterable by source (FEL_D: Intrari, Iesiri, Casa, Banca, Inchidere, Salarii, ...), ' +
        'account, partner code, note id, document number or text.',
      inputSchema: {
        firm, date_from: dateFrom, date_to: dateTo,
        source: z.string().optional(), account: z.string().optional(), partner_code: z.string().optional(),
        note_id: z.number().int().optional(), doc_no: z.string().optional(), text: z.string().optional(), limit, offset,
      },
      annotations: READ,
    },
    read((q, a: Parameters<typeof R.journal>[1]) => R.journal(q, a, cfg.maxRows)),
  );

  server.registerTool(
    'saga_journal_sources',
    {
      title: 'Journal sources',
      description: 'Which kinds of ledger entries (FEL_D values) exist and their date ranges.',
      inputSchema: { firm },
      annotations: READ,
    },
    read((q) => R.journalSources(q)),
  );

  server.registerTool(
    'saga_partners',
    {
      title: 'Suppliers / customers',
      description: 'Search suppliers or customers by name or fiscal code. Personal numeric codes (CNP) are masked.',
      inputSchema: { firm, kind: partnerKind, search: z.string().optional(), code: z.string().optional(), limit },
      annotations: READ,
    },
    read((q, a: Parameters<typeof R.partners>[1]) => R.partners(q, a, cfg.maxRows)),
  );

  server.registerTool(
    'saga_open_invoices',
    {
      title: 'Open (unpaid) invoices',
      description:
        'Unpaid supplier invoices (kind=suppliers) or customer invoices (kind=customers), with due dates and days overdue. ' +
        'Foreign-currency invoices are included with currency and unpaid_currency. as_of (YYYY-MM-DD) gives the situation at a past date.',
      inputSchema: { firm, kind: partnerKind, partner_code: z.string().optional(), as_of: z.string().optional(), only_overdue: z.boolean().optional(), limit },
      annotations: READ,
    },
    read((q, a: Parameters<typeof R.openInvoices>[1]) => R.openInvoices(q, a, cfg.maxRows, todayIso())),
  );

  server.registerTool(
    'saga_partner_balances',
    {
      title: 'Partner balances',
      description:
        'Per supplier or customer: unpaid and overdue totals from open invoices, plus the general-ledger balance of the partner account for reconciliation.',
      inputSchema: { firm, kind: partnerKind, partner_code: z.string().optional(), as_of: z.string().optional(), limit },
      annotations: READ,
    },
    read((q, a: Parameters<typeof R.partnerBalances>[1]) => R.partnerBalances(q, a, cfg.maxRows, todayIso())),
  );

  server.registerTool(
    'saga_documents',
    {
      title: 'Purchase / sales documents',
      description:
        'Purchase (intrari) or sales (iesiri) documents in a period with totals. currency=true lists the foreign-currency ones instead ' +
        '(SAGA keeps them apart: purchases in INTRD, sales in EXPORT).',
      inputSchema: {
        firm, kind: docKind, date_from: dateFrom, date_to: dateTo,
        partner_code: z.string().optional(), number: z.string().optional(), only_unposted: z.boolean().optional(),
        currency: z.boolean().optional().describe('true = foreign-currency documents.'), limit, offset,
      },
      annotations: READ,
    },
    read((q, a: Parameters<typeof R.documents>[1]) => R.documents(q, a, cfg.maxRows)),
  );

  server.registerTool(
    'saga_document',
    {
      title: 'One document with lines',
      description: 'One purchase or sales document: header, lines, the ledger entries it produced and the payments linked to it.',
      inputSchema: {
        firm, kind: docKind, id: z.number().int().describe('Document id (ID_INTRARE / ID_IESIRE) from saga_documents or saga_open_invoices.'),
        currency: z.boolean().optional().describe('true = a foreign-currency document; when omitted, both kinds are searched.'),
      },
      annotations: READ,
    },
    read((q, a: { kind: R.DocKind; id: number; currency?: boolean }) => R.documentDetail(q, a)),
  );

  server.registerTool(
    'saga_stock',
    {
      title: 'Stock by warehouse',
      description: 'Stock quantities (and an estimated value at cost) per warehouse (gestiune) and article at a date.',
      inputSchema: {
        firm, as_of: z.string().optional(), warehouse: z.string().optional(), article: z.string().optional(),
        search: z.string().optional(), include_zero: z.boolean().optional(), limit,
      },
      annotations: READ,
    },
    read((q, a: Parameters<typeof R.stock>[1]) => R.stock(q, a, cfg.maxRows, todayIso())),
  );

  server.registerTool(
    'saga_stock_movements',
    {
      title: 'Stock movements of an article',
      description: 'Movements of one article (optionally one warehouse) in a period with running quantity.',
      inputSchema: { firm, article: z.string(), warehouse: z.string().optional(), date_from: dateFrom, date_to: dateTo, limit },
      annotations: READ,
    },
    read((q, a: Parameters<typeof R.stockMovements>[1]) => R.stockMovements(q, a, cfg.maxRows)),
  );

  server.registerTool(
    'saga_cash_bank_balances',
    {
      title: 'Cash and bank balances',
      description: 'Balances of all cash (531x) and bank (512x) accounts at a date.',
      inputSchema: { firm, as_of: z.string().optional() },
      annotations: READ,
    },
    read((q, a: { as_of?: string }) => R.cashBankAccounts(q, a, todayIso())),
  );

  server.registerTool(
    'saga_cash_bank_register',
    {
      title: 'Cash / bank register',
      description: 'Register of one cash or bank account (e.g. 5311, 5121.1): opening balance, entries with running balance, closing balance.',
      inputSchema: { firm, account: z.string(), date_from: dateFrom, date_to: dateTo, limit, offset },
      annotations: READ,
    },
    read(async (q, a: { account: string; date_from: string; date_to: string; limit?: number; offset?: number }) => {
      if (!/^(512|531)/.test(a.account.trim())) throw new UserError('Use a cash (531x) or bank (512x) account; see saga_cash_bank_balances.');
      const r = await R.accountLedger(q, { ...a, match: 'account' }, cfg.maxRows);
      return { ...r, legend: 'debit = money in (incasari), credit = money out (plati)' };
    }),
  );

  server.registerTool(
    'saga_vat_summary',
    {
      title: 'VAT summary',
      description: 'VAT accounts turnover (4426, 4427, 4428, 4423, 4424) and sales/purchases net and VAT by rate for a period. Not a D300 return.',
      inputSchema: { firm, date_from: dateFrom, date_to: dateTo },
      annotations: READ,
    },
    read((q, a: { date_from: string; date_to: string }) => R.vatSummary(q, a)),
  );

  server.registerTool(
    'saga_saft_check',
    {
      title: 'SAF-T (D406) readiness check',
      description:
        'Basic checks before D406: accounts used but missing from the chart or SAF-T mapping, partners without fiscal codes, unposted documents.',
      inputSchema: { firm, date_from: dateFrom, date_to: dateTo, limit },
      annotations: READ,
    },
    read((q, a: { date_from: string; date_to: string; limit?: number }) => R.saftCheck(q, a, cfg.maxRows)),
  );

  server.registerTool(
    'saga_list_tables',
    {
      title: 'List database tables',
      description: 'Tables in the SAGA database (about 195), optionally with row counts. Payroll tables are flagged.',
      inputSchema: { firm, search: z.string().optional(), with_counts: z.boolean().optional() },
      annotations: READ,
    },
    read((q, a: { search?: string; with_counts?: boolean }) => R.listTables(q, a, PAYROLL_TABLES)),
  );

  server.registerTool(
    'saga_describe_table',
    {
      title: 'Describe a table',
      description: 'Columns (name, type, default) and primary key of one table. Shows structure only, no data.',
      inputSchema: { firm, table: z.string() },
      annotations: READ,
    },
    read((q, a: { table: string }) => R.describeTable(q, checkIdentifier(a.table))),
  );

  server.registerTool(
    'saga_query',
    {
      title: 'Read-only SQL query',
      description:
        'Runs one SELECT (Firebird 3 SQL dialect) inside a READ ONLY transaction. Use FIRST/ROWS for limits, ? for parameters. ' +
        'Text columns are padded with spaces; compare with = (trailing blanks ignored) or TRIM(). ' +
        'Payroll tables are blocked unless the server owner enabled them.',
      inputSchema: {
        firm,
        sql: z.string(),
        params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
        max_rows: z.number().int().positive().optional(),
      },
      annotations: READ,
    },
    read(async (q, a: { sql: string; params?: unknown[]; max_rows?: number }) => {
      const sql = checkReadOnlySql(a.sql, { allowPayroll: cfg.allowPayroll });
      const max = Math.min(a.max_rows ?? 200, cfg.maxRows);
      const { rows, truncated } = await q.limited(sql, a.params ?? [], max);
      return { row_count: rows.length, truncated, rows };
    }),
  );

  if (cfg.writes.enabled) registerWriteTools(server, cfg);
  return server;
}

const lineSchema = z.object({
  account: z.string().describe('Expense/stock account for purchases (e.g. 371, 628) or revenue account for sales (e.g. 707, 704).'),
  article_code: z.string().optional().describe('Existing SAGA article code (required for stock items).'),
  warehouse: z.string().optional().describe('Existing warehouse (gestiune) code, required with article_code.'),
  description: z.string().optional(),
  unit: z.string().optional().describe('Unit of measure (e.g. BUC, ORE, TONE) for a line without an article.'),
  quantity: z.number(),
  unit_price: z.number().describe('Unit price without VAT, in RON, or in the invoice currency when currency is set.'),
  vat_rate: z.number().describe('VAT percent: 0, 5, 9, 11, 19 or 21.'),
});

const writeCommon = {
  dry_run: z.boolean().optional().describe('Default true: preview only, nothing saved. Set false only after the user confirmed the preview.'),
  allow_while_saga_open: z.boolean().optional().describe('Save even if other programs (SAGA) are connected. Default false.'),
};

function registerWriteTools(server: McpServer, cfg: Config) {
  const wrap = <A extends { firm?: string }>(fn: (f: ReturnType<typeof resolveFirm>, a: A) => Promise<unknown>) =>
    async (a: A): Promise<ToolResult> => {
      try {
        const f = resolveFirm(cfg, a.firm);
        return ok({ firm: f.code, experimental: true, ...((await fn(f, a)) as object) });
      } catch (e) {
        return fail(e);
      }
    };

  const invoiceShape = {
    firm,
    partner_code: z.string().describe('Existing supplier/customer code in SAGA.'),
    number: z.string().describe('Invoice number as printed on the document.'),
    date: z.string().describe('Document date YYYY-MM-DD.'),
    due_date: z.string().optional(),
    note: z.string().optional(),
    lines: z.array(lineSchema).min(1),
    currency: z
      .string()
      .optional()
      .describe('ISO code (EUR, USD...) for a foreign-currency invoice; omit for lei. SAGA keeps these apart (purchases in INTRD, sales in EXPORT).'),
    exchange_rate: z.number().optional().describe('Required with currency: lei for one unit of the currency (e.g. the BNR rate 4.9871), max 4 decimals.'),
    reverse_charge: z
      .boolean()
      .optional()
      .describe('Reverse charge (taxare inversa). Purchases: e.g. EU services, SAGA self-assesses the VAT (4426 = 4427). Sales: every line must have vat_rate 0.'),
    allow_duplicate_number: z.boolean().optional(),
    accept_saga_warnings: z
      .boolean()
      .optional()
      .describe('SAGA may accept a document but return a warning (e.g. stock becomes negative). Saving then needs this set to true, after the user agreed.'),
    ...writeCommon,
  };

  server.registerTool(
    'saga_create_purchase_invoice',
    {
      title: '[EXPERIMENTAL] Create and post a purchase invoice',
      description:
        'EXPERIMENTAL. Inserts a supplier invoice and posts it with SAGA\'s own procedure (INTRARI_VALID, or INTRARI_V_VALID for a ' +
        'foreign-currency invoice). Dry run by default; ' +
        'saving takes a full backup first and refuses if SAGA is open on the firm. Supplier, articles, warehouses and accounts must already exist.',
      inputSchema: {
        ...invoiceShape,
        vat_on_collection: z
          .boolean()
          .optional()
          .describe('The supplier applies VAT on collection (TVA la incasare, shown on the invoice): SAGA posts the VAT to 4428 until payment.'),
      },
      annotations: WRITE,
    },
    wrap((f, a: W.InvoiceInput & { firm?: string }) => W.createPurchaseInvoice(cfg, f, a)),
  );

  server.registerTool(
    'saga_create_sales_invoice',
    {
      title: '[EXPERIMENTAL] Create and post a sales invoice',
      description:
        'EXPERIMENTAL. Inserts a customer invoice and posts it with SAGA\'s own procedure (IESIRI_VALID, or IESIRI_V_VALID for a foreign-currency ' +
        'invoice; closed-period check and stock warnings are SAGA\'s; ' +
        'cost of goods sold (607 = 371) is posted by SAGA at month-end closing, not here). ' +
        'Dry run by default; saving takes a full backup first. The invoice number must be given (no automatic series).',
      inputSchema: invoiceShape,
      annotations: WRITE,
    },
    wrap((f, a: W.InvoiceInput & { firm?: string }) => W.createSalesInvoice(cfg, f, a)),
  );

  server.registerTool(
    'saga_record_payment',
    {
      title: '[EXPERIMENTAL] Record a cash/bank payment or receipt',
      description:
        'EXPERIMENTAL. Records a supplier payment or customer receipt against posted invoices of one partner (cash 531x or bank 512x), ' +
        'the way the SAGA program does: one ledger entry, links to the invoices and lower unpaid amounts; for purchase invoices with VAT on collection ' +
        'also the 4426 = 4428 entry for the VAT share paid. Foreign-currency invoices: amounts are in the invoice currency, booked in lei at the ' +
        'invoice rate, and with payment_rate the exchange difference goes to 6651 / 7651; all invoices of one payment must share currency and rate. ' +
        'Dry run by default; saving takes a backup first.',
      inputSchema: {
        firm,
        direction: z.enum(['supplier_payment', 'customer_receipt']),
        method: z.enum(['cash', 'bank']),
        treasury_account: z.string().describe('e.g. 5311 or 5121.1; 5124x / 5314x are foreign-currency bank / cash accounts.'),
        date: z.string(),
        document_number: z.string().describe('Receipt, payment order or bank statement number.'),
        explanation: z.string().optional(),
        allocations: z
          .array(z.object({ invoice_id: z.number().int(), amount: z.number().describe('In lei, or in the invoice currency for a foreign-currency invoice.') }))
          .min(1),
        payment_rate: z
          .number()
          .optional()
          .describe(
            'Foreign-currency invoices: the exchange rate on the payment day (e.g. BNR). The invoice is paid off at its own rate and ' +
              'the difference is booked like SAGA does, treasury account against 6651 (loss) or 7651 (gain). Omit to book no difference.',
          ),
        ...writeCommon,
      },
      annotations: WRITE,
    },
    wrap((f, a: W.PaymentInput & { firm?: string }) => W.recordPayment(cfg, f, a)),
  );

  const master = {
    dry_run: writeCommon.dry_run,
    allow_while_saga_open: writeCommon.allow_while_saga_open,
  };

  server.registerTool(
    'saga_create_partner',
    {
      title: '[EXPERIMENTAL] Create a supplier or customer',
      description:
        'EXPERIMENTAL. Creates a supplier or customer with SAGA\'s own INSERTFC procedure: SAGA picks the next code and creates the analytic ' +
        'account (e.g. 401.00123 / 4111.00123). Refuses when a partner with the same name or fiscal code exists. Dry run by default; saving takes a backup first.',
      inputSchema: {
        firm,
        kind: z.enum(['supplier', 'customer']),
        name: z.string(),
        fiscal_code: z.string().optional().describe('CUI (with or without RO), foreign VAT number, or CNP for a natural person.'),
        trade_register: z.string().optional().describe('Nr. Reg. Com., e.g. J40/123/2020'),
        country: z.string().optional().describe('2-letter code, default RO'),
        county: z.string().optional().describe('County code, e.g. B, CJ, IS'),
        city: z.string().optional(),
        address: z.string().optional(),
        bank: z.string().optional(),
        iban: z.string().optional(),
        phone: z.string().optional(),
        email: z.string().optional(),
        note: z.string().optional(),
        allow_duplicate: z.boolean().optional(),
        ...master,
      },
      annotations: WRITE,
    },
    wrap((f, a: W.PartnerInput & { firm?: string }) => W.createPartner(cfg, f, a)),
  );

  server.registerTool(
    'saga_create_account',
    {
      title: '[EXPERIMENTAL] Create an analytic account',
      description:
        'EXPERIMENTAL. Adds an analytic account under an existing synthetic account (e.g. 5121.2 for a new bank account, 628.01) with SAGA\'s own ' +
        'INSSIN procedure; the account type is copied from the synthetic account. Synthetic accounts come from the official chart and are not created here.',
      inputSchema: { firm, account: z.string().describe('e.g. 5121.2'), name: z.string(), ...master },
      annotations: WRITE,
    },
    wrap((f, a: W.AccountInput & { firm?: string }) => W.createAccount(cfg, f, a)),
  );

  server.registerTool(
    'saga_create_article',
    {
      title: '[EXPERIMENTAL] Create an article (product or service)',
      description:
        'EXPERIMENTAL. Adds an article (nomenclator) with name, unit, VAT rate and type (ART_TIP, default 01 Marfuri; e.g. 17 = services sold). ' +
        'The code is generated the way SAGA does unless given. Refuses a duplicate name unless allowed.',
      inputSchema: {
        firm,
        name: z.string(),
        unit: z.string().describe('e.g. BUC, KG, ORE'),
        vat_rate: z.number(),
        type: z.string().optional().describe('ART_TIP code or name, default 01 (Marfuri)'),
        code: z.string().optional(),
        sale_price: z.number().optional().describe('Sale price without VAT, RON'),
        allow_duplicate_name: z.boolean().optional(),
        ...master,
      },
      annotations: WRITE,
    },
    wrap((f, a: W.ArticleInput & { firm?: string }) => W.createArticle(cfg, f, a)),
  );

  server.registerTool(
    'saga_create_warehouse',
    {
      title: '[EXPERIMENTAL] Create a warehouse (gestiune)',
      description: 'EXPERIMENTAL. Adds a warehouse with the next code; the valuation method is copied from the firm settings.',
      inputSchema: { firm, name: z.string(), code: z.string().optional(), keeper: z.string().optional().describe('Gestionar'), ...master },
      annotations: WRITE,
    },
    wrap((f, a: W.WarehouseInput & { firm?: string }) => W.createWarehouse(cfg, f, a)),
  );

  server.registerTool(
    'saga_backup',
    {
      title: '[EXPERIMENTAL] Back up a firm database',
      description: 'Takes a full Firebird backup (.fbk) of the firm database on the database server.',
      inputSchema: { firm },
      annotations: { ...WRITE, idempotentHint: true },
    },
    wrap((f) => W.backupNow(cfg, f)),
  );
}
