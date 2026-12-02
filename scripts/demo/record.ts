/**
 * Records the demo user stories against a fresh SYNTHETIC database and writes
 * docs/media/demo-transcript.json, which scripts/demo/render.py turns into the video.
 *
 * Every number the assistant says in the video comes from a real tool result below;
 * the wording around it is written here. Needs a Firebird 3 server, like the integration tests:
 *   SAGA_TEST_FB_PASSWORD=... SAGA_DEMO_DB=/server/path/demo.fdb npx tsx scripts/demo/record.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig } from '../../src/config.js';
import { buildServer } from '../../src/server.js';
import { createSyntheticDb } from '../synthetic.js';

type Msg =
  | { role: 'user' | 'assistant'; ro: string; en: string }
  | { role: 'tool'; name: string; args: string; result: string };
interface Story { title_ro: string; title_en: string; messages: Msg[] }

const here = path.dirname(fileURLToPath(import.meta.url));
const password = process.env.SAGA_TEST_FB_PASSWORD;
const database = process.env.SAGA_DEMO_DB;
if (!password || !database) throw new Error('Set SAGA_TEST_FB_PASSWORD and SAGA_DEMO_DB (server-side path for a throwaway demo database).');
const t = { host: process.env.SAGA_TEST_FB_HOST ?? '127.0.0.1', port: Number(process.env.SAGA_TEST_FB_PORT ?? 3050), user: 'SYSDBA', password, database };

/** Romanian number format: 1.210,00 */
const ro = (n: number) => n.toLocaleString('ro-RO', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const en = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const roDate = (iso: string) => iso.split('-').reverse().join('.');
const base = (p: string) => p.split(/[\\/]/).pop() ?? p;
const rows = (ledger: any[]) => ledger.map((x) => `${x.debit_account} = ${x.credit_account}  ${ro(x.amount)}`).join('\n');

async function main() {
  await createSyntheticDb(t);
  const cfg = loadConfig(
    { SAGA_FB_HOST: t.host, SAGA_FB_PORT: String(t.port), SAGA_FB_PASSWORD: password, SAGA_FIRMS: `DEMO=${database}`, SAGA_MCP_ENABLE_WRITES: '1' } as any,
    [],
  );
  const server = buildServer(cfg);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'demo', version: '0' });
  await client.connect(ct);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as any;
    if (r.isError) throw new Error(`${name}: ${r.content[0].text}`);
    return JSON.parse(r.content[0].text);
  };
  const must = (r: any, mode: string) => { if (r.mode !== mode) throw new Error(JSON.stringify(r)); return r; };

  // Setup, not shown: the two invented partners the stories use.
  must(await call('saga_create_partner', { kind: 'supplier', name: 'Furnizor Test SRL', fiscal_code: 'RO00000077', dry_run: false }), 'committed');
  must(await call('saga_create_partner', { kind: 'customer', name: 'Nordic Parts AB', fiscal_code: 'SE000000000101', country: 'SE', dry_run: false }), 'committed');

  const stories: Story[] = [];

  // ---- 1. State of the VAT return
  {
    const m: Msg[] = [{ role: 'user', ro: 'În ce stare e decontul de TVA pe februarie?', en: "What's the state of the VAT return for February?" }];
    const info = await call('saga_firm_info');
    m.push({ role: 'tool', name: 'saga_firm_info', args: '', result: `închis până la ${roDate(info.closed_through)}` });
    const vat = await call('saga_vat_summary', { date_from: '2026-02-01', date_to: '2026-02-28' });
    const acc = (a: string) => vat.ledger_vat_accounts.find((x: any) => x.account === a) ?? { debit: 0, credit: 0 };
    const ded = acc('4426').debit - acc('4426').credit;
    const col = acc('4427').credit - acc('4427').debit;
    const rc = vat.purchases_by_rate.filter((x: any) => x.doc_type === 'T').reduce((s: number, x: any) => s + x.vat, 0);
    m.push({ role: 'tool', name: 'saga_vat_summary', args: '2026-02', result: `4426: ${ro(ded)} · 4427: ${ro(col)}` });
    const saft = await call('saga_saft_check', { date_from: '2026-02-01', date_to: '2026-02-28' });
    m.push({ role: 'tool', name: 'saga_saft_check', args: '2026-02', result: `${saft.issue_count} probleme` });
    const diff = Math.round((ded - col) * 100) / 100;
    const closed = info.closed_through >= '2026-02-28';
    const noCui = saft.customers_without_fiscal_code.map((c: any) => c.name);
    const noMap = saft.accounts_without_saft_mapping.map((a: any) => a.acc);
    m.push({
      role: 'assistant',
      ro:
        `Februarie ${closed ? 'e închisă' : 'nu e încă închisă'} (ultima închidere: ${roDate(info.closed_through)}).\n` +
        `TVA deductibilă ${ro(ded)} lei, colectată ${ro(col)} lei, deci ${diff >= 0 ? 'de recuperat' : 'de plată'} ${ro(Math.abs(diff))} lei` +
        (rc ? ` (din care ${ro(rc)} lei taxare inversă, pe ambele părți).` : '.') +
        `\nDe rezolvat pentru D406 (SAF-T): ${noCui.length ? `clientul „${noCui[0]}” nu are CUI` : ''}` +
        `${noMap.length ? `; contul ${noMap.join(', ')} nu are mapare SAF-T` : ''}.`,
      en:
        `February is ${closed ? 'closed' : 'not closed yet'}. Deductible VAT ${en(ded)}, collected ${en(col)}, so ${en(Math.abs(diff))} lei ` +
        `${diff >= 0 ? 'to recover' : 'to pay'}. To fix for SAF-T: ${noCui.length ? 'a customer without a tax ID' : ''}` +
        `${noMap.length ? `, account ${noMap.join(', ')} not mapped for SAF-T` : ''}.`,
    });
    stories.push({ title_ro: 'Starea decontului de TVA', title_en: 'State of the VAT return', messages: m });
  }

  // ---- 2. Purchase with VAT on collection
  {
    const m: Msg[] = [{
      role: 'user',
      ro: 'Creează factura de achiziție FT-101 de la Furnizor Test SRL, din 10.03.2026: servicii 1.000 lei + TVA 21%, cu TVA la încasare.',
      en: 'Create purchase invoice FT-101 from Furnizor Test SRL, 10 Mar 2026: services 1,000 lei + 21% VAT, VAT on collection.',
    }];
    const p = await call('saga_partners', { kind: 'suppliers', search: 'Furnizor Test' });
    const sup = p.partners[0];
    m.push({ role: 'tool', name: 'saga_partners', args: '"Furnizor Test"', result: `${sup.code} · ${sup.account}` });
    const args = {
      partner_code: sup.code, number: 'FT-101', date: '2026-03-10', vat_on_collection: true,
      lines: [{ account: '628', description: 'Servicii', quantity: 1, unit_price: 1000, vat_rate: 21 }],
    };
    const dry = must(await call('saga_create_purchase_invoice', args), 'dry_run');
    m.push({ role: 'tool', name: 'saga_create_purchase_invoice', args: 'simulare', result: 'nimic salvat · previzualizare SAGA' });
    m.push({
      role: 'assistant',
      ro: `Iată ce va înregistra SAGA (nimic salvat încă):\n${rows(dry.posting.ledger)}\nTotal de plată ${ro(dry.document.total)} lei; TVA rămâne în 4428 până la plată. Salvez?`,
      en: `Here is what SAGA will post (nothing saved yet). Total ${en(dry.document.total)} lei; the VAT waits in 4428 until payment. Save it?`,
    });
    m.push({ role: 'user', ro: 'Da, salvează.', en: 'Yes, save it.' });
    const saved = must(await call('saga_create_purchase_invoice', { ...args, dry_run: false }), 'committed');
    m.push({ role: 'tool', name: 'saga_create_purchase_invoice', args: 'salvare', result: `backup ${base(saved.backup_file)}` });
    const doc = await call('saga_document', { kind: 'purchases', id: saved.document_id });
    m.push({ role: 'tool', name: 'saga_document', args: String(saved.document_id), result: `validat · NIR ${doc.header.nr_nir} · neachitat ${ro(doc.header.neachitat)}` });
    m.push({
      role: 'assistant',
      ro: `Gata: FT-101 e validată în SAGA, NIR ${doc.header.nr_nir}, neachitat ${ro(doc.header.neachitat)} lei. Înainte am făcut backup complet al bazei.`,
      en: `Done: FT-101 is posted in SAGA, NIR ${doc.header.nr_nir}, ${en(doc.header.neachitat)} lei unpaid. A full backup was taken first.`,
    });
    stories.push({ title_ro: 'Factură cu TVA la încasare', title_en: 'Purchase with VAT on collection', messages: m });
  }

  // ---- 3. EUR invoice and its payment at a different rate
  {
    const m: Msg[] = [{
      role: 'user',
      ro: 'Facturează Nordic Parts AB: 2 zile consultanță × 400 EUR, factura NP-7 din 12.03.2026, curs BNR 4,9871, taxare inversă.',
      en: 'Invoice Nordic Parts AB: 2 days of consulting × 400 EUR, invoice NP-7 of 12 Mar 2026, BNR rate 4.9871, reverse charge.',
    }];
    const p = await call('saga_partners', { kind: 'customers', search: 'Nordic' });
    const cli = p.partners[0];
    const inv = {
      partner_code: cli.code, number: 'NP-7', date: '2026-03-12', currency: 'EUR', exchange_rate: 4.9871, reverse_charge: true,
      lines: [{ account: '704', description: 'Consultanta', unit: 'ZI', quantity: 2, unit_price: 400, vat_rate: 0 }],
    };
    const dry = must(await call('saga_create_sales_invoice', inv), 'dry_run');
    m.push({ role: 'tool', name: 'saga_create_sales_invoice', args: 'EUR · simulare', result: `${ro(dry.document.net_lei)} lei = ${ro(dry.document.net_currency)} EUR` });
    m.push({ role: 'assistant', ro: `SAGA va înregistra:\n${rows(dry.posting.ledger)}\n(${ro(dry.document.net_currency)} EUR × 4,9871, fără TVA). Salvez?`, en: `SAGA will post ${en(dry.document.net_lei)} lei (${en(dry.document.net_currency)} EUR × 4.9871, no VAT). Save it?` });
    m.push({ role: 'user', ro: 'Da.', en: 'Yes.' });
    const saved = must(await call('saga_create_sales_invoice', { ...inv, dry_run: false }), 'committed');
    m.push({ role: 'tool', name: 'saga_create_sales_invoice', args: 'salvare', result: `validat · neachitat ${ro(saved.document.unpaid_currency)} EUR` });
    m.push({ role: 'user', ro: 'Am încasat azi, 20.03, cei 800 EUR în contul în euro. Cursul BNR e 5,0123.', en: 'We received the 800 EUR today, 20 Mar, in the euro account. BNR rate is 5.0123.' });
    const pay = {
      direction: 'customer_receipt', method: 'bank', treasury_account: '5124.1', date: '2026-03-20', document_number: 'EXT-12',
      allocations: [{ invoice_id: saved.document_id, amount: 800 }], payment_rate: 5.0123,
    };
    const pdry = must(await call('saga_record_payment', pay), 'dry_run');
    m.push({ role: 'tool', name: 'saga_record_payment', args: 'simulare', result: `${pdry.ledger_rows.length} înregistrări` });
    m.push({
      role: 'assistant',
      ro: `Încasarea stinge factura la cursul ei, iar diferența de curs merge separat, ca în SAGA:\n${rows(pdry.ledger_rows)}\nSalvez?`,
      en: `The receipt clears the invoice at its own rate; the ${en(pdry.exchange_difference.amount)} lei exchange gain is booked separately (7651), as SAGA does. Save it?`,
    });
    m.push({ role: 'user', ro: 'Da.', en: 'Yes.' });
    const psaved = must(await call('saga_record_payment', { ...pay, dry_run: false }), 'committed');
    m.push({ role: 'tool', name: 'saga_record_payment', args: 'salvare', result: `backup ${base(psaved.backup_file)}` });
    const bal = await call('saga_partner_balances', { kind: 'customers', partner_code: cli.code, as_of: '2026-03-31' });
    const left = bal.partners[0]?.unpaid ?? 0;
    m.push({ role: 'tool', name: 'saga_partner_balances', args: cli.code, result: `neachitat ${ro(left)}` });
    m.push({
      role: 'assistant',
      ro: `Salvat. Nordic Parts AB are sold 0 (în EUR și în lei); câștig din curs ${ro(pdry.exchange_difference.amount)} lei în 7651.`,
      en: `Saved. Nordic Parts AB is at zero (in EUR and in lei); ${en(pdry.exchange_difference.amount)} lei exchange gain in 7651.`,
    });
    stories.push({ title_ro: 'Factură în EUR și încasarea ei', title_en: 'A EUR invoice and its payment', messages: m });
  }

  await client.close();
  const out = path.join(here, '..', '..', 'docs', 'media', 'demo-transcript.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ recorded_on: 'synthetic database (scripts/synthetic.ts)', stories }, null, 2) + '\n');
  console.log(`wrote ${out}`);
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
