/**
 * End-to-end tests: a real MCP client talks to the server in-process, and the
 * server talks to a Firebird 3 server holding the SYNTHETIC database built by
 * scripts/synthetic.ts (fictional firm, no real data).
 *
 * Needs a Firebird 3 server. Set:
 *   SAGA_TEST_FB_PASSWORD  SYSDBA password of the test server
 *   SAGA_TEST_DB           server-side path where the synthetic DB is (re)created
 *   SAGA_TEST_FB_HOST / SAGA_TEST_FB_PORT (default 127.0.0.1:3050)
 * Skipped when these are missing.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { after, before, describe, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import Firebird from 'node-firebird';
import { loadConfig, type Config } from '../src/config.js';
import { attachClosingOnError } from '../src/db.js';
import { buildServer } from '../src/server.js';
import { createSyntheticDb, targetFromEnv, type FbTarget } from '../scripts/synthetic.js';

const enabled = Boolean(process.env.SAGA_TEST_FB_PASSWORD && process.env.SAGA_TEST_DB);

async function connect(cfg: Config) {
  const server = buildServer(cfg);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(ct);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    const text = r.content[0].text;
    if (r.isError) return { error: text } as any;
    return JSON.parse(text);
  };
  return { client, server, call };
}

function cfgFor(t: FbTarget, writes: boolean): Config {
  return loadConfig(
    {
      SAGA_FB_HOST: t.host,
      SAGA_FB_PORT: String(t.port),
      SAGA_FB_USER: t.user,
      SAGA_FB_PASSWORD: t.password,
      SAGA_FIRMS: `TEST=${t.database}`,
      SAGA_MCP_ENABLE_WRITES: writes ? '1' : '',
    } as NodeJS.ProcessEnv,
    [],
  );
}

describe('saga-mcp against the synthetic SAGA-shaped database', { skip: !enabled && 'SAGA_TEST_FB_PASSWORD / SAGA_TEST_DB not set' }, () => {
  let t: FbTarget;
  let ro: Awaited<ReturnType<typeof connect>>;
  let rw: Awaited<ReturnType<typeof connect>>;

  before(async () => {
    t = targetFromEnv();
    await createSyntheticDb(t);
    ro = await connect(cfgFor(t, false));
    rw = await connect(cfgFor(t, true));
  });
  after(async () => {
    await ro?.client.close();
    await rw?.client.close();
  });

  test('tool list: read tools only unless writes are enabled', async () => {
    const roTools = (await ro.client.listTools()).tools.map((x) => x.name);
    const rwTools = (await rw.client.listTools()).tools.map((x) => x.name);
    assert.ok(roTools.includes('saga_trial_balance'));
    assert.ok(!roTools.some((n) => n.startsWith('saga_create') || n === 'saga_record_payment'));
    assert.ok(rwTools.includes('saga_create_purchase_invoice'));
    for (const tool of (await ro.client.listTools()).tools) assert.equal(tool.annotations?.readOnlyHint, true, tool.name);
  });

  test('firms and firm info', async () => {
    const f = await ro.call('saga_list_firms');
    assert.deepEqual(f.firms.map((x: any) => x.code), ['TEST']);
    const info = await ro.call('saga_firm_info');
    assert.equal(info.closed_through, '2026-01-31');
    assert.equal(info.vat_payer, true);
    assert.match(info.firebird_version, /^3\./);
  });

  test('trial balance January 2026 (synthetic level)', async () => {
    const tb = await ro.call('saga_trial_balance', { date_from: '2026-01-01', date_to: '2026-01-31' });
    const row = (a: string) => tb.rows.find((r: any) => r.account === a);
    assert.equal(tb.balanced, true);
    assert.equal(tb.totals.closing_debit, 10795);
    assert.equal(tb.totals.closing_credit, 10795);
    assert.equal(row('1012').opening_credit, 10000);
    assert.equal(row('5121').opening_debit, 8000);
    assert.equal(row('5121').closing_debit, 7985);
    assert.equal(row('371').closing_debit, 600);
    assert.deepEqual([row('401').period_debit, row('401').period_credit, row('401').closing_credit], [1210, 1210, 0]);
    assert.equal(row('607').closing_debit, 0); // closed into 121 by one-sided rows
    assert.equal(row('121').closing_credit, 585);
    assert.equal(row('401').name, 'Furnizori');
  });

  test('trial balance February: previous turnover column and analytic level', async () => {
    const tb = await ro.call('saga_trial_balance', { date_from: '2026-02-01', date_to: '2026-02-28', level: 'analytic', prefix: '401' });
    const r = tb.rows.find((x: any) => x.account === '401.00001');
    assert.equal(r.previous_debit, 1210);
    assert.equal(r.previous_credit, 1210);
    assert.equal(r.period_credit, 1210);
    assert.equal(r.period_debit, 500);
    assert.equal(r.closing_credit, 710);
    assert.equal(tb.balanced, null);
  });

  test('account ledger and cash register', async () => {
    const l = await ro.call('saga_account_ledger', { account: '5121', date_from: '2026-01-01', date_to: '2026-01-31' });
    assert.equal(l.opening.debit, 8000);
    assert.equal(l.closing.debit, 7985);
    assert.equal(l.entries.length, 3);
    assert.equal(l.entries.at(-1).balance, 7985);
    const c = await ro.call('saga_cash_bank_register', { account: '5311', date_from: '2026-02-01', date_to: '2026-02-28' });
    assert.equal(c.opening.debit, 2000);
    assert.equal(c.closing.debit, 2000 - 500 + 200 + 121);
    const bal = await ro.call('saga_cash_bank_balances', { as_of: '2026-02-28' });
    assert.deepEqual(bal.accounts.map((a: any) => [a.account, a.balance]), [['5121.1', 7985], ['5124.1', 0], ['5311', 1821]]);
    const bad = await ro.call('saga_cash_bank_register', { account: '401', date_from: '2026-02-01', date_to: '2026-02-28' });
    assert.match(bad.error, /cash \(531x\) or bank \(512x\)/);
  });

  test('journal with filters and paging', async () => {
    const j = await ro.call('saga_journal', { date_from: '2026-01-01', date_to: '2026-12-31', source: 'Casa' });
    assert.equal(j.matching_entries, 3);
    const p = await ro.call('saga_journal', { date_from: '2026-01-01', date_to: '2026-12-31', limit: 2, offset: 2 });
    assert.equal(p.entries.length, 2);
    const s = await ro.call('saga_journal_sources');
    assert.ok(s.sources.some((x: any) => x.source === 'Inchidere'));
  });

  test('open invoices now and as of a past date', async () => {
    const sup = await ro.call('saga_open_invoices', { kind: 'suppliers', as_of: '2026-02-28' });
    assert.deepEqual(sup.invoices.map((i: any) => [i.number, i.unpaid]).sort(), [['A-130', 710], ['B-55', 605], ['G-7', 300]]);
    assert.equal(sup.total_overdue, 605);
    assert.equal(sup.invoices.find((i: any) => i.number === 'B-55').days_overdue, 8);
    const past = await ro.call('saga_open_invoices', { kind: 'suppliers', as_of: '2026-01-19' });
    assert.deepEqual(past.invoices.map((i: any) => [i.number, i.unpaid]), [['A-101', 1210]]);
    const cli = await ro.call('saga_open_invoices', { kind: 'customers', as_of: '2026-02-28' });
    assert.equal(cli.total_unpaid, 484 + 284);
  });

  test('partner balances reconcile with the ledger', async () => {
    const b = await ro.call('saga_partner_balances', { kind: 'customers', as_of: '2026-02-28' });
    for (const p of b.partners) assert.equal(p.difference_vs_ledger, 0, p.code);
    const s = await ro.call('saga_partner_balances', { kind: 'suppliers', as_of: '2026-02-28' });
    const gamma = s.partners.find((p: any) => p.code === '00003');
    assert.equal(gamma.unpaid, 300); // reverse charge: VAT not owed to the supplier
    assert.equal(gamma.ledger_balance, 300);
  });

  test('partners: personal numeric codes are masked', async () => {
    const p = await ro.call('saga_partners', { kind: 'customers', search: 'Ion' });
    assert.equal(p.partners[0].fiscal_code, '1**********06');
    assert.ok(!JSON.stringify(p).includes('1900101000006'));
  });

  test('documents and one document with lines, ledger and payments', async () => {
    const docs = await ro.call('saga_documents', { kind: 'purchases', date_from: '2026-02-01', date_to: '2026-02-28' });
    assert.equal(docs.summary.documents, 3);
    const a130 = docs.documents.find((d: any) => d.number === 'A-130');
    const one = await ro.call('saga_document', { kind: 'purchases', id: a130.id });
    assert.equal(one.lines[0].article_code, 'ART02');
    assert.equal(one.ledger_entries.length, 2);
    assert.deepEqual(one.payments.map((p: any) => p.amount), [500]);
  });

  test('stock, movements, VAT summary', async () => {
    const st = await ro.call('saga_stock', { as_of: '2026-02-28' });
    assert.deepEqual(st.items.map((i: any) => [i.article_code, i.quantity]), [['ART01', 60], ['ART02', 40]]);
    assert.equal(st.total_value_estimate, 1400);
    const mv = await ro.call('saga_stock_movements', { article: 'ART01', date_from: '2026-01-01', date_to: '2026-12-31' });
    assert.equal(mv.movements.at(-1).running_quantity, 60);
    const vat = await ro.call('saga_vat_summary', { date_from: '2026-02-01', date_to: '2026-02-28' });
    const acc = (a: string) => vat.ledger_vat_accounts.find((x: any) => x.account === a);
    assert.equal(acc('4426').debit, 105 + 210 + 63);
    assert.equal(acc('4427').credit, 84 + 84 + 21 + 63);
  });

  test('SAF-T readiness finds the planted gaps', async () => {
    const s = await ro.call('saga_saft_check', { date_from: '2026-01-01', date_to: '2026-02-28' });
    const unmapped = s.accounts_without_saft_mapping.map((x: any) => x.acc).sort();
    assert.deepEqual(unmapped, ['627', '628']);
    assert.deepEqual(s.customers_without_fiscal_code.map((x: any) => x.code), ['00003']);
  });

  test('introspection and guarded free query', async () => {
    const tables = await ro.call('saga_list_tables', { with_counts: true });
    const sal = tables.tables.find((x: any) => x.name === 'SALARIATI');
    assert.equal(sal.payroll_restricted, true);
    const d = await ro.call('saga_describe_table', { table: 'intrari' });
    assert.deepEqual(d.primary_key, ['ID_INTRARE']);
    assert.ok(d.columns.some((c: any) => c.name === 'NEACHITAT' && c.type === 'NUMERIC(15,2)'));
    const q = await ro.call('saga_query', { sql: 'SELECT COD, DENUMIRE FROM CLIENTI WHERE COD = ?', params: ['00001'] });
    assert.deepEqual(q.rows, [{ cod: '00001', denumire: 'Delta Retail SRL' }]);
    const many = await ro.call('saga_query', { sql: 'SELECT * FROM REGISTRU', max_rows: 3 });
    assert.equal(many.rows.length, 3);
    assert.equal(many.truncated, true);
    assert.match((await ro.call('saga_query', { sql: 'SELECT * FROM SALARIATI' })).error, /Payroll/);
    assert.match((await ro.call('saga_query', { sql: "UPDATE IESIRI SET NEACHITAT = 0" })).error, /SELECT/);
    assert.match((await ro.call('saga_query', { sql: 'SELECT GEN_ID(GEN_DB, 1) FROM RDB$DATABASE' })).error, /GEN_ID/);
    // a selectable procedure cannot write either: the transaction itself is read-only
    const pc = await ro.call('saga_query', { sql: 'SELECT * FROM INTRARI_VALID(1)' });
    assert.ok(pc.error, 'executable procedure via select must fail');
  });

  test('connection errors are readable and do not leak the password', async () => {
    const bad = await connect({ ...cfgFor(t, false), password: 'definitely-wrong-pw' });
    const r = await bad.call('saga_firm_info');
    assert.match(r.error, /password/i);
    assert.ok(!r.error.includes('definitely-wrong-pw'));
    await bad.client.close();
  });

  // ---------------------------------------------------------------- experimental writes

  const purchase = {
    partner_code: '00002',
    number: 'B-77',
    date: '2026-03-05',
    due_date: '2026-03-20',
    lines: [{ account: '628', description: 'Servicii transport martie', quantity: 2, unit_price: 150, vat_rate: 21 }],
  };

  test('write: dry run previews SAGA posting and saves nothing', async () => {
    const r = await rw.call('saga_create_purchase_invoice', purchase);
    assert.equal(r.mode, 'dry_run');
    assert.equal(r.ok, true);
    assert.equal(r.committed, false);
    assert.deepEqual(
      r.posting.ledger.map((x: any) => [x.debit_account, x.credit_account, x.amount]),
      [['628', '401.00002', 300], ['4426', '401.00002', 63]],
    );
    const docs = await ro.call('saga_documents', { kind: 'purchases', date_from: '2026-03-01', date_to: '2026-03-31' });
    assert.equal(docs.summary.documents, 0);
  });

  test('write: SAGA procedure refuses a closed period', async () => {
    const r = await rw.call('saga_create_purchase_invoice', { ...purchase, date: '2026-01-20', due_date: '2026-01-30', dry_run: false });
    assert.equal(r.ok, false);
    assert.equal(r.committed, false);
    assert.match(r.saga_message, /closed accounting period/);
  });

  test('write: input checks (unknown partner, bad VAT rate, duplicate number)', async () => {
    assert.match((await rw.call('saga_create_purchase_invoice', { ...purchase, partner_code: 'NOPE' })).error, /does not exist/);
    const bad = await rw.call('saga_create_purchase_invoice', { ...purchase, lines: [{ ...purchase.lines[0], vat_rate: 20 }] });
    assert.match(bad.problems.join(' '), /vat_rate/);
    const dup = await rw.call('saga_create_purchase_invoice', { ...purchase, number: 'B-55' });
    assert.match(dup.problems.join(' '), /already exists/);
  });

  test('write: firms with VAT on collection are refused', async () => {
    const db = await attachClosingOnError<Firebird.Database>({ host: t.host, port: t.port, database: t.database, user: t.user, password: t.password });
    try {
      await db.queryAsync('UPDATE SOCIET SET IS_TVAI = 1', []);
      const r = await rw.call('saga_create_sales_invoice', { ...purchase, partner_code: '00001', number: 'TVAI-1', lines: [{ account: '704', description: 'x', quantity: 1, unit_price: 10, vat_rate: 21 }] });
      assert.equal(r.ok, false);
      assert.match(r.problems.join(' '), /VAT on collection/);
    } finally {
      await db.queryAsync('UPDATE SOCIET SET IS_TVAI = 0', []);
      await db.detachAsync();
    }
  });

  test('write: refuses to save while another program is connected', async () => {
    const other = await attachClosingOnError<Firebird.Database>({ host: t.host, port: t.port, database: t.database, user: t.user, password: t.password });
    try {
      const r = await rw.call('saga_create_purchase_invoice', { ...purchase, dry_run: false });
      assert.equal(r.mode, 'refused');
      assert.ok(r.other_connections.length >= 1);
    } finally {
      await other.detachAsync();
    }
  });

  let newId = 0;
  test('write: saving takes a backup, posts through SAGA and keeps the books balanced', async () => {
    const r = await rw.call('saga_create_purchase_invoice', { ...purchase, dry_run: false });
    assert.equal(r.mode, 'committed', JSON.stringify(r));
    assert.match(r.backup_file, /saga-mcp-\d{8}-\d{6}\.fbk$/);
    newId = r.document_id;
    const one = await ro.call('saga_document', { kind: 'purchases', id: newId });
    assert.equal(one.header.validat, 'V');
    assert.equal(one.header.neachitat, 363);
    assert.equal(one.header.tip_o, '001'); // SAGA's document type code for purchase invoices
    assert.match(String(one.header.nr_nir), /^\d+$/); // NIR comes from SAGA's MAXCOD sequence, not the invoice number
    assert.equal(one.header.data_doc, undefined);
    assert.equal(one.lines[0].description, 'Servicii transport martie');
    const tb = await ro.call('saga_trial_balance', { date_from: '2026-03-01', date_to: '2026-03-31' });
    assert.equal(tb.balanced, true);
  });

  test('write: a SAGA warning (negative stock) blocks saving until accepted', async () => {
    const big = {
      partner_code: '00001', number: 'EX-0005', date: '2026-03-06',
      lines: [{ account: '707', article_code: 'ART01', warehouse: 'G1', quantity: 1000, unit_price: 25, vat_rate: 21 }],
    };
    const dry = await rw.call('saga_create_sales_invoice', big);
    assert.equal(dry.mode, 'dry_run');
    assert.match(dry.saga_warning, /negative/);
    const save = await rw.call('saga_create_sales_invoice', { ...big, dry_run: false });
    assert.equal(save.mode, 'needs_confirmation');
    assert.equal(save.committed, false);
    const docs = await ro.call('saga_documents', { kind: 'sales', date_from: '2026-03-01', date_to: '2026-03-31' });
    assert.equal(docs.summary.documents, 0);
  });

  test('write: sales invoice saved', async () => {
    const r = await rw.call('saga_create_sales_invoice', {
      partner_code: '00001', number: 'EX-0005', date: '2026-03-06', due_date: '2026-03-21', dry_run: false,
      lines: [{ account: '707', article_code: 'ART01', warehouse: 'G1', quantity: 5, unit_price: 25, vat_rate: 21 }],
    });
    assert.equal(r.mode, 'committed', JSON.stringify(r));
    assert.equal(r.document.total, 151.25);
    const st = await ro.call('saga_stock', { article: 'ART01' });
    assert.equal(st.items[0].quantity, 55);
  });

  test('write: payments are validated', async () => {
    const over = await rw.call('saga_record_payment', {
      direction: 'supplier_payment', method: 'bank', treasury_account: '5121.1', date: '2026-03-10', document_number: 'OP9',
      allocations: [{ invoice_id: newId, amount: 9999 }],
    });
    assert.match(over.problems.join(' '), /exceeds the unpaid/);
    const closed = await rw.call('saga_record_payment', {
      direction: 'supplier_payment', method: 'bank', treasury_account: '5121.1', date: '2026-01-10', document_number: 'OP9',
      allocations: [{ invoice_id: newId, amount: 10 }],
    });
    assert.match(closed.problems.join(' '), /closed period/);
    const wrongAcc = await rw.call('saga_record_payment', {
      direction: 'supplier_payment', method: 'cash', treasury_account: '5121.1', date: '2026-03-10', document_number: '9',
      allocations: [{ invoice_id: newId, amount: 10 }],
    });
    assert.match(wrongAcc.problems.join(' '), /531x/);
  });

  test('write: supplier payment saved and invoice closed', async () => {
    const docs = await ro.call('saga_documents', { kind: 'purchases', date_from: '2026-02-01', date_to: '2026-02-28', number: 'B-55' });
    const b55 = docs.documents[0].id;
    const r = await rw.call('saga_record_payment', {
      direction: 'supplier_payment', method: 'bank', treasury_account: '5121.1', date: '2026-03-10', document_number: 'OP9',
      allocations: [{ invoice_id: b55, amount: 605 }, { invoice_id: newId, amount: 63 }], dry_run: false,
    });
    assert.equal(r.mode, 'committed', JSON.stringify(r));
    assert.deepEqual([r.entry.debit_account, r.entry.credit_account, r.entry.amount], ['401.00002', '5121.1', 668]);
    assert.deepEqual(r.invoices.map((i: any) => i.unpaid_after), [0, 300]);
    const open = await ro.call('saga_open_invoices', { kind: 'suppliers', partner_code: '00002', as_of: '2026-03-31' });
    assert.deepEqual(open.invoices.map((i: any) => [i.number, i.unpaid]), [['B-77', 300]]);
    const bal = await ro.call('saga_partner_balances', { kind: 'suppliers', partner_code: '00002', as_of: '2026-03-31' });
    assert.equal(bal.partners[0].difference_vs_ledger, 0);
    const tb = await ro.call('saga_trial_balance', { date_from: '2026-03-01', date_to: '2026-03-31' });
    assert.equal(tb.balanced, true);
  });

  test('write: purchase with VAT on collection, then partial and final payment move the VAT 4428 -> 4426', async () => {
    const inv = await rw.call('saga_create_purchase_invoice', {
      partner_code: '00001', number: 'TI-1', date: '2026-03-12', vat_on_collection: true, dry_run: false,
      lines: [{ account: '628', description: 'Servicii', quantity: 1, unit_price: 1000, vat_rate: 21 }],
    });
    assert.equal(inv.mode, 'committed', JSON.stringify(inv));
    assert.deepEqual(
      inv.posting.ledger.map((x: any) => [x.debit_account, x.credit_account, x.amount]),
      [['628', '401.00001', 1000], ['4428.TP', '401.00001', 210]],
    );
    const pay = (amount: number, doc: string) =>
      rw.call('saga_record_payment', {
        direction: 'supplier_payment', method: 'bank', treasury_account: '5121.1', date: '2026-03-15', document_number: doc,
        allocations: [{ invoice_id: inv.document_id, amount }], dry_run: false,
      });
    const p1 = await pay(600, 'OP10');
    assert.equal(p1.mode, 'committed', JSON.stringify(p1));
    assert.deepEqual(
      p1.ledger_rows.map((x: any) => [x.debit_account, x.credit_account, x.amount]),
      [['401.00001', '5121.1', 600], ['4426', '4428.TP', 104.13]],
    );
    const p2 = await pay(610, 'OP11');
    assert.equal(p2.invoices[0].vat_on_collection_moved, 105.87); // the rest of the 210, no rounding drift
    const tb = await ro.call('saga_trial_balance', { date_from: '2026-03-01', date_to: '2026-03-31', level: 'analytic' });
    assert.equal(tb.balanced, true);
    const t = tb.rows.find((x: any) => x.account === '4428.TP');
    assert.equal((t.closing_debit ?? 0) - (t.closing_credit ?? 0), 0);
    const reject = await rw.call('saga_create_purchase_invoice', {
      partner_code: '00001', number: 'TI-2', date: '2026-03-12', vat_on_collection: true, reverse_charge: true,
      lines: [{ account: '628', description: 'x', quantity: 1, unit_price: 1, vat_rate: 21 }],
    });
    assert.match(reject.problems.join(' '), /cannot both/);
  });

  test('write: create a supplier through SAGA\'s INSERTFC (next code, analytic account, duplicates refused)', async () => {
    const dry = await rw.call('saga_create_partner', { kind: 'supplier', name: "O'Neill Trade SRL", fiscal_code: 'RO00000099', county: 'CJ' });
    assert.equal(dry.mode, 'dry_run', JSON.stringify(dry));
    assert.equal(dry.partner.code, '00004');
    assert.equal(dry.partner.analitic, '401.00004');
    const dup = await rw.call('saga_create_partner', { kind: 'supplier', name: 'beta servicii srl' });
    assert.match(dup.problems.join(' '), /already exists/);
    assert.equal(dup.existing[0].cod, '00002');
    const dupFiscal = await rw.call('saga_create_partner', { kind: 'supplier', name: 'Alt nume', fiscal_code: '00000001' });
    assert.match(dupFiscal.problems.join(' '), /already exists/);
    const save = await rw.call('saga_create_partner', { kind: 'supplier', name: "O'Neill Trade SRL", fiscal_code: 'RO00000099', dry_run: false });
    assert.equal(save.mode, 'committed', JSON.stringify(save));
    const p = await ro.call('saga_partners', { kind: 'suppliers', code: '00004' });
    assert.equal(p.partners[0].name, "O'Neill Trade SRL");
    const acc = await ro.call('saga_list_accounts', { prefix: '401.00004' });
    assert.equal(acc.accounts.length, 1);
    assert.equal(acc.accounts[0].name, "O'Neill Trade SRL");
  });

  test('write: create an analytic account, an article and a warehouse', async () => {
    assert.match((await rw.call('saga_create_account', { account: '5121', name: 'x' })).problems.join(' '), /analytic/);
    assert.match((await rw.call('saga_create_account', { account: '5121.1', name: 'x' })).problems.join(' '), /already exists/);
    assert.match((await rw.call('saga_create_account', { account: '999.1', name: 'x' })).problems.join(' '), /not in the chart/);
    const acc = await rw.call('saga_create_account', { account: '5121.2', name: 'Banca Doi', dry_run: false });
    assert.equal(acc.mode, 'committed', JSON.stringify(acc));
    assert.equal(acc.account.tip, 'A');

    const badType = await rw.call('saga_create_article', { name: 'Consultanta', unit: 'ORE', vat_rate: 21, type: '99' });
    assert.ok(badType.available_types.length >= 2);
    const art = await rw.call('saga_create_article', { name: 'Consultanta', unit: 'ORE', vat_rate: 21, type: 'Servicii vandute', sale_price: 100, dry_run: false });
    assert.equal(art.mode, 'committed', JSON.stringify(art));
    assert.deepEqual([art.article.cod, art.article.tip, art.article.den_tip, art.article.pret_v_tva], ['00000001', '17', 'Servicii vandute', 121]);
    assert.match((await rw.call('saga_create_article', { name: 'consultanta', unit: 'ORE', vat_rate: 21 })).problems.join(' '), /same name/);

    const wh = await rw.call('saga_create_warehouse', { name: 'Depozit nou', dry_run: false });
    assert.equal(wh.mode, 'committed', JSON.stringify(wh));
    assert.equal(wh.warehouse.cod, '0001');
  });

  test('write: foreign-currency purchases (reverse charge and normal) and sales, posted by SAGA\'s V_VALID procedures', async () => {
    const rc = await rw.call('saga_create_purchase_invoice', {
      partner_code: '00003', number: 'G-EUR-1', date: '2026-03-20', currency: 'eur', exchange_rate: 4.9871, reverse_charge: true, dry_run: false,
      lines: [{ account: '628', description: 'Consultanta EUR', quantity: 1, unit_price: 1000, vat_rate: 21 }],
    });
    assert.equal(rc.mode, 'committed', JSON.stringify(rc));
    assert.deepEqual(
      rc.posting.ledger.map((x: any) => [x.debit_account, x.credit_account, x.amount, x.currency, x.amount_currency]),
      [['628', '401.00003', 4987.1, 'EUR', 1000], ['4426', '4427', 1047.29, '', 0]],
    );
    assert.equal(rc.document.unpaid_currency, 1000);
    assert.equal(rc.document.nir, '1');

    const normal = await rw.call('saga_create_purchase_invoice', {
      partner_code: '00001', number: 'A-EUR-1', date: '2026-03-20', currency: 'EUR', exchange_rate: 5, dry_run: false,
      lines: [{ account: '628', description: 'Servicii EUR', quantity: 2, unit_price: 100, vat_rate: 21 }],
    });
    assert.equal(normal.mode, 'committed', JSON.stringify(normal));
    assert.deepEqual(
      normal.posting.ledger.map((x: any) => [x.debit_account, x.credit_account, x.amount, x.amount_currency]),
      [['628', '401.00001', 1000, 200], ['4426', '401.00001', 210, 42]],
    );
    assert.equal(normal.document.unpaid_currency, 242);
    const vatRule = await rw.call('saga_create_purchase_invoice', {
      partner_code: '00003', number: 'G-EUR-2', date: '2026-03-20', currency: 'EUR', exchange_rate: 5.0123, reverse_charge: true,
      lines: [{ account: '628', description: 'x', unit: 'KG', quantity: 10000, unit_price: 0.37, vat_rate: 9 }],
    });
    // Lei value = 10000 * ROUND(0.37 * 5.0123, 4) = 18546.00. SAGA's VAT = ROUND(3700 EUR * 9% * 5.0123, 2) = 1669.10,
    // not 9% of the lei value (1669.14).
    assert.deepEqual(vatRule.posting.ledger.map((x: any) => x.amount), [18546, 1669.1]);

    const sale = await rw.call('saga_create_sales_invoice', {
      partner_code: '00001', number: 'EXP-1', date: '2026-03-21', currency: 'EUR', exchange_rate: 5.1, dry_run: false,
      lines: [{ account: '704', description: 'Servicii export', unit: 'ORE', quantity: 3, unit_price: 50, vat_rate: 21 }],
    });
    assert.equal(sale.mode, 'committed', JSON.stringify(sale));
    assert.deepEqual(
      sale.posting.ledger.map((x: any) => [x.debit_account, x.credit_account, x.amount, x.amount_currency]),
      [['4111.00001', '704', 765, 150], ['4111.00001', '4427', 160.65, 31.5]],
    );
    assert.equal(sale.document.unpaid_currency, 181.5);
    const detail = await ro.call('saga_document', { kind: 'sales', id: sale.document_id });
    assert.equal(detail.currency_document, true);
    assert.deepEqual([detail.lines[0].unit, detail.lines[0].unit_price, detail.lines[0].net, detail.lines[0].vat_currency], ['ORE', 255, 765, 31.5]);
    assert.equal(detail.header.tip_o, '007');

    const missingRate = await rw.call('saga_create_sales_invoice', {
      partner_code: '00001', number: 'EXP-2', date: '2026-03-21', currency: 'EUR',
      lines: [{ account: '704', description: 'x', quantity: 1, unit_price: 1, vat_rate: 21 }],
    });
    assert.match(missingRate.problems.join(' '), /exchange_rate/);
    const rcSale = await rw.call('saga_create_sales_invoice', {
      partner_code: '00001', number: 'EXP-3', date: '2026-03-21', currency: 'EUR', exchange_rate: 5, reverse_charge: true,
      lines: [{ account: '704', description: 'x', quantity: 1, unit_price: 1, vat_rate: 21 }],
    });
    assert.match(rcSale.problems.join(' '), /vat_rate 0/);
    const dup = await rw.call('saga_create_purchase_invoice', {
      partner_code: '00001', number: 'A-EUR-1', date: '2026-03-20', currency: 'EUR', exchange_rate: 5,
      lines: [{ account: '628', description: 'x', quantity: 1, unit_price: 1, vat_rate: 21 }],
    });
    assert.match(dup.problems.join(' '), /already exists/);

    const open = await ro.call('saga_open_invoices', { kind: 'customers', partner_code: '00001', as_of: '2026-03-31' });
    const exp = open.invoices.find((i: any) => i.number === 'EXP-1');
    assert.deepEqual([exp.currency, exp.unpaid_currency, exp.unpaid], ['EUR', 181.5, 925.65]);
    const docs = await ro.call('saga_documents', { kind: 'purchases', date_from: '2026-03-01', date_to: '2026-03-31', currency: true });
    assert.equal(docs.summary.documents, 2);

    // Customer receipt into the EUR bank account, at the invoice rate.
    const tooMuch = await rw.call('saga_record_payment', {
      direction: 'customer_receipt', method: 'bank', treasury_account: '5124.1', date: '2026-03-25', document_number: 'EXT-E1',
      allocations: [{ invoice_id: sale.document_id, amount: 200 }],
    });
    assert.match(tooMuch.problems.join(' '), /exceeds the unpaid 181.5 EUR/);
    const receipt = await rw.call('saga_record_payment', {
      direction: 'customer_receipt', method: 'bank', treasury_account: '5124.1', date: '2026-03-25', document_number: 'EXT-E1',
      allocations: [{ invoice_id: sale.document_id, amount: 100 }], dry_run: false,
    });
    assert.equal(receipt.mode, 'committed', JSON.stringify(receipt));
    assert.deepEqual(
      [receipt.entry.debit_account, receipt.entry.credit_account, receipt.entry.amount, receipt.entry.currency, receipt.entry.amount_currency],
      ['5124.1', '4111.00001', 510, 'EUR', 100],
    );
    assert.equal(receipt.invoices[0].unpaid_after, 81.5);
    const paid = await ro.call('saga_document', { kind: 'sales', id: sale.document_id });
    assert.deepEqual(paid.payments.map((p: any) => [p.amount, p.source, p.doc_no]), [[100, 'Banca - valuta', 'EXT-E1']]);
    const half = await ro.call('saga_partner_balances', { kind: 'customers', partner_code: '00001', as_of: '2026-03-31' });
    assert.deepEqual(half.partners[0].unpaid_by_currency, { EUR: 81.5 });

    // The rest arrives when the euro is at 5.2 instead of the invoice's 5.1: SAGA books the invoice off at 5.1 and the
    // extra 81.5 * 0.1 = 8.15 lei as a separate gain entry 5124.1 = 7651.
    const rest = await rw.call('saga_record_payment', {
      direction: 'customer_receipt', method: 'bank', treasury_account: '5124.1', date: '2026-03-28', document_number: 'EXT-E2',
      allocations: [{ invoice_id: sale.document_id, amount: 81.5 }], payment_rate: 5.2, dry_run: false,
    });
    assert.equal(rest.mode, 'committed', JSON.stringify(rest));
    assert.deepEqual(
      rest.ledger_rows.map((x: any) => [x.debit_account, x.credit_account, x.amount]),
      [['5124.1', '4111.00001', 415.65], ['5124.1', '7651', 8.15]],
    );
    assert.equal(rest.exchange_difference.kind, 'gain (765)');
    assert.equal(rest.invoices[0].unpaid_after, 0);
    const closed = await ro.call('saga_partner_balances', { kind: 'customers', partner_code: '00001', as_of: '2026-03-31' });
    assert.equal(closed.partners[0].unpaid_by_currency, undefined); // nothing open in EUR any more
    const eurBank = await ro.call('saga_account_ledger', { account: '5124.1', date_from: '2026-03-01', date_to: '2026-03-31' });
    assert.equal(eurBank.closing.debit, 510 + 415.65 + 8.15); // 181.5 EUR received: 100 at 5.1 and 81.5 at 5.2

    // Supplier payment of a EUR invoice from the lei bank account closes it.
    const pay = await rw.call('saga_record_payment', {
      direction: 'supplier_payment', method: 'bank', treasury_account: '5121.1', date: '2026-03-25', document_number: 'OP-E1',
      allocations: [{ invoice_id: normal.document_id, amount: 242 }], payment_rate: 5.05, dry_run: false,
    });
    assert.equal(pay.mode, 'committed', JSON.stringify(pay));
    assert.deepEqual([pay.entry.amount, pay.invoices[0].unpaid_after], [1210, 0]);
    // Paid when the euro cost 5.05 instead of 5: 242 * 0.05 = 12.10 lei loss, 6651 = 5121.1.
    assert.deepEqual(
      [pay.exchange_difference.debit_account, pay.exchange_difference.credit_account, pay.exchange_difference.amount],
      ['6651', '5121.1', 12.1],
    );
    const sup = await ro.call('saga_partner_balances', { kind: 'suppliers', partner_code: '00001', as_of: '2026-03-31' });
    assert.equal(sup.partners[0]?.unpaid_by_currency?.EUR, undefined);


    // Mixing currencies or paying a lei invoice from the EUR account is refused.
    const lei = (await ro.call('saga_open_invoices', { kind: 'suppliers', partner_code: '00003', as_of: '2026-03-31' })).invoices.find((i: any) => !i.currency);
    const mixed = await rw.call('saga_record_payment', {
      direction: 'supplier_payment', method: 'bank', treasury_account: '5124.1', date: '2026-03-25', document_number: 'OP-E2',
      allocations: [{ invoice_id: rc.document_id, amount: 10 }, { invoice_id: lei.id, amount: 10 }],
    });
    assert.match(mixed.problems.join(' '), /same currency/);
    assert.match(mixed.problems.join(' '), /foreign-currency account/);
    const badRate = await rw.call('saga_record_payment', {
      direction: 'supplier_payment', method: 'bank', treasury_account: '5121.1', date: '2026-03-25', document_number: 'OP-X',
      allocations: [{ invoice_id: lei.id, amount: 1 }], payment_rate: 5,
    });
    assert.match(badRate.problems.join(' '), /only used for foreign-currency/);

    const tb = await ro.call('saga_trial_balance', { date_from: '2026-03-01', date_to: '2026-03-31', level: 'analytic' });
    assert.equal(tb.balanced, true);
    const bal = await ro.call('saga_partner_balances', { kind: 'customers', partner_code: '00001', as_of: '2026-03-31' });
    assert.equal(bal.partners[0].difference_vs_ledger, 0);
  });

  test('write: sales with reverse charge (TIP T, no VAT) in lei', async () => {
    const r = await rw.call('saga_create_sales_invoice', {
      partner_code: '00001', number: 'TI-RC-1', date: '2026-03-22', reverse_charge: true, dry_run: false,
      lines: [{ account: '704', description: 'Servicii taxare inversa', quantity: 1, unit_price: 500, vat_rate: 0 }],
    });
    assert.equal(r.mode, 'committed', JSON.stringify(r));
    assert.deepEqual(r.posting.ledger.map((x: any) => [x.debit_account, x.credit_account, x.amount]), [['4111.00001', '704', 500]]);
    const d = await ro.call('saga_document', { kind: 'sales', id: r.document_id });
    assert.deepEqual([d.header.tip, d.header.tip_o, d.header.neachitat], ['T', '007', 500]);
  });

  test('a failed attach leaves nothing behind that keeps the process alive', async () => {
    // node-firebird treats a closed socket as a lost connection and reattaches a second later unless the
    // connection is marked detached (src/db.ts relies on the driver's private fields for that). The orphan
    // attachment kept the process alive and held a database created meanwhile, so a full test run on a new
    // database path never ended. Checked in a child process: it must end by itself after a failed attach.
    const missing = t.database.replace(/[^\\/]+$/, `missing-${process.pid}.fdb`);
    const child = spawn(process.execPath, ['--import', 'tsx', 'test/failed-attach-child.ts', t.host, String(t.port), missing, t.user], {
      env: { ...process.env, SAGA_TEST_FB_PASSWORD: t.password },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (b) => (out += b));
    child.stderr.on('data', (b) => (out += b));
    const killer = setTimeout(() => child.kill(), 8000); // the driver's reconnect fires after 1 s
    const code = await new Promise<number | null>((r) => child.on('exit', (c) => r(c)));
    clearTimeout(killer);
    assert.equal(code, 0, `child did not end by itself (killed after 8 s): ${out}`);
    assert.match(out, /attach failed as expected/);
  });
});
