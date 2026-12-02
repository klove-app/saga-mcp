/**
 * Builds the synthetic SAGA-shaped test database (fixtures/synthetic-schema.sql)
 * and fills it with an invented firm. Every name, code and amount here is
 * fictional. Used by the tests and by `npm run fixture:create`.
 *
 * The documents are posted by calling the synthetic INTRARI_VALID /
 * IESIRI_VALID stand-ins, so ledger and stock rows are consistent.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Firebird from 'node-firebird';
import { attachClosingOnError } from '../src/db.js';

export interface FbTarget {
  host: string;
  port: number;
  user: string;
  password: string;
  /** Database path as the Firebird server sees it. */
  database: string;
}

const here = path.dirname(fileURLToPath(import.meta.url));

/** Splits an isql-style script (with SET TERM) into statements. */
export function splitSqlScript(src: string): string[] {
  const noComments = src.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: string[] = [];
  let term = ';';
  let buf = '';
  for (const line of noComments.split('\n')) {
    const m = /^\s*SET\s+TERM\s+(\S+)\s*(\S+)\s*$/i.exec(line);
    if (m) {
      if (buf.trim()) out.push(buf.trim());
      buf = '';
      term = m[1];
      continue;
    }
    buf += line + '\n';
    let idx: number;
    while ((idx = buf.indexOf(term)) >= 0) {
      const stmt = buf.slice(0, idx).trim();
      if (stmt) out.push(stmt);
      buf = buf.slice(idx + term.length);
    }
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

const opts = (t: FbTarget) =>
  ({ host: t.host, port: t.port, database: t.database, user: t.user, password: t.password, encoding: 'UTF8', lowercase_keys: false }) as Firebird.Options;

async function dropIfExists(t: FbTarget) {
  try {
    const db = await attachClosingOnError<Firebird.Database>(opts(t));
    await db.dropAsync();
  } catch {
    /* did not exist */
  }
}

const d = (s: string) => {
  const [y, m, day] = s.split('-').map(Number);
  return new Date(y, m - 1, day);
};

export async function createSyntheticDb(t: FbTarget): Promise<void> {
  await dropIfExists(t);
  let db = await Firebird.createAsync(opts(t));
  await db.queryAsync('ALTER DATABASE SET DEFAULT CHARACTER SET WIN1252');
  await db.detachAsync();
  db = await attachClosingOnError<Firebird.Database>(opts(t));
  const schema = fs.readFileSync(path.join(here, '..', 'fixtures', 'synthetic-schema.sql'), 'utf8');
  for (const stmt of splitSqlScript(schema)) await db.queryAsync(stmt);
  await db.detachAsync();

  db = await attachClosingOnError<Firebird.Database>(opts(t));
  const tr = await db.transactionAsync(Firebird.ISOLATION_READ_COMMITTED);
  const x = (sql: string, p: unknown[] = []) => tr.queryAsync(sql, p as any[]);
  const one = async (sql: string, p: unknown[] = []) => {
    const r = (await tr.queryAsync(sql, p as any[])) as any;
    return Array.isArray(r) ? r[0] : r;
  };
  const nextId = async () => Number((await one('SELECT GEN_ID(GEN_DB, 1) AS ID FROM RDB$DATABASE')).ID);

  await x("SET GENERATOR GEN_DB TO 1000");
  await x(
    `INSERT INTO SOCIET (ID_NUMAR, DATA_INCH, DATA_PREL, LOCALITATE, JUDET, STRADA, NR, MICRO, COD_CAEN, PLATA_TVA, PK)
     VALUES (1, NULL, ?, 'Orasul Exemplu', 'Judetul Exemplu', 'Strada Exemplu', '1', 1, '4690', 1, 1)`,
    [d('2025-12-31')],
  );

  const accounts: [string, string, string, number, number][] = [
    ['1012', 'Capital subscris varsat', 'P', 0, 10000],
    ['121', 'Profit sau pierdere', 'B', 0, 0],
    ['371', 'Marfuri', 'A', 0, 0],
    ['401', 'Furnizori', 'P', 0, 0],
    ['401.00001', 'Alfa Distributie SRL', 'P', 0, 0],
    ['401.00002', 'Beta Servicii SRL', 'P', 0, 0],
    ['401.00003', 'Gamma Consulting GmbH', 'P', 0, 0],
    ['4111', 'Clienti', 'A', 0, 0],
    ['4111.00001', 'Delta Retail SRL', 'A', 0, 0],
    ['4111.00002', 'Ion Exemplu', 'A', 0, 0],
    ['4111.00003', 'Clienti diversi', 'A', 0, 0],
    ['4423', 'TVA de plata', 'P', 0, 0],
    ['4426', 'TVA deductibila', 'A', 0, 0],
    ['4427', 'TVA colectata', 'P', 0, 0],
    ['4428', 'TVA neexigibila', 'B', 0, 0],
    ['4428.TP', 'TVA neexigibila la plata', 'B', 0, 0],
    ['5121', 'Conturi la banci in lei', 'A', 0, 0],
    ['5121.1', 'Banca Exemplu', 'A', 8000, 0],
    ['5124', 'Conturi la banci in valuta', 'A', 0, 0],
    ['5124.1', 'Banca Exemplu EUR', 'A', 0, 0],
    ['5311', 'Casa in lei', 'A', 2000, 0],
    ['607', 'Cheltuieli privind marfurile', 'A', 0, 0],
    ['627', 'Cheltuieli cu serviciile bancare', 'A', 0, 0],
    ['628', 'Alte cheltuieli cu serviciile executate de terti', 'A', 0, 0],
    ['6651', 'Diferente nefavorabile de curs valutar', 'A', 0, 0],
    ['704', 'Venituri din servicii prestate', 'P', 0, 0],
    ['707', 'Venituri din vanzarea marfurilor', 'P', 0, 0],
    ['7651', 'Diferente favorabile de curs valutar', 'P', 0, 0],
  ];
  accounts.push(['%', '', '', 0, 0]); // SAGA keeps the compound-entry placeholder in the chart
  for (const [c, n, tip, di, ci] of accounts) {
    await x('INSERT INTO CONTURI (CONT, DENUMIRE, TIP, DEB_INIT, CRED_INIT) VALUES (?, ?, ?, ?, ?)', [c, n, tip, di, ci]);
  }
  for (const c of ['1012', '121', '371', '401', '4111', '4423', '4426', '4427', '5121', '5311', '607', '704', '707']) {
    await x('INSERT INTO SAFT_CONTURI (CONT_N, CONT, ANALITIC) VALUES (?, ?, 0)', [c, c]);
  }

  await x(`INSERT INTO FURNIZORI (COD, DENUMIRE, COD_FISCAL, ANALITIC, TARA, IS_TVA) VALUES ('00001', 'Alfa Distributie SRL', 'RO00000001', '401.00001', 'RO', 1)`);
  await x(`INSERT INTO FURNIZORI (COD, DENUMIRE, COD_FISCAL, ANALITIC, TARA, IS_TVA) VALUES ('00002', 'Beta Servicii SRL', 'RO00000002', '401.00002', 'RO', 1)`);
  await x(`INSERT INTO FURNIZORI (COD, DENUMIRE, COD_FISCAL, ANALITIC, TARA, IS_TVA) VALUES ('00003', 'Gamma Consulting GmbH', 'DE000000003', '401.00003', 'DE', 1)`);
  await x(`INSERT INTO CLIENTI (COD, DENUMIRE, COD_FISCAL, ANALITIC, TARA, IS_TVA) VALUES ('00001', 'Delta Retail SRL', 'RO00000004', '4111.00001', 'RO', 1)`);
  // Natural person: fake but checksum-valid personal code, to test masking.
  await x(`INSERT INTO CLIENTI (COD, DENUMIRE, COD_FISCAL, ANALITIC, TARA, BI_SERIE, BI_NUMAR) VALUES ('00002', 'Ion Exemplu', '1900101000006', '4111.00002', 'RO', 'XX', '000000')`);
  await x(`INSERT INTO CLIENTI (COD, DENUMIRE, COD_FISCAL, ANALITIC, TARA) VALUES ('00003', 'Client fara cod', '', '4111.00003', 'RO')`);
  await x(`INSERT INTO C_CONF (FUR, CLI, CASA, BANCA, TVANE, TVANEP, TVADE, TVACO, CHELTDC, VENDC) VALUES ('401', '4111', '5311', '5121.1', '4428', '4428.TP', '4426', '4427', '6651', '7651')`);
  for (const [c, n, cont, che, ven, nest] of [
    ['01', 'Marfuri', '371', '607', '707', 0],
    ['17', 'Servicii vandute', '', '704', '704', 1],
  ] as const) {
    await x('INSERT INTO ART_TIP (COD, DENUMIRE, CONT, CONT_CHE, CONT_VEN, NESTOCAT) VALUES (?, ?, ?, ?, ?, ?)', [c, n, cont, che, ven, nest]);
  }
  await x(`INSERT INTO GESTIUNI (COD, DENUMIRE) VALUES ('G1', 'Depozit central')`);
  await x(`INSERT INTO GESTIUNI (COD, DENUMIRE) VALUES ('G2', 'Magazin')`);
  await x(`INSERT INTO ARTICOLE (COD, DENUMIRE, UM, TVA, DEN_TIP, TIP) VALUES ('ART01', 'Produs exemplu A', 'buc', 21, 'Marfuri', '01')`);
  await x(`INSERT INTO ARTICOLE (COD, DENUMIRE, UM, TVA, DEN_TIP, TIP) VALUES ('ART02', 'Produs exemplu B', 'buc', 21, 'Marfuri', '01')`);
  await x(`INSERT INTO SALARIATI (COD, NUME, PRENUME, CN, SALAR_BRUT) VALUES ('S01', 'Exemplu', 'Ana', '2900505000003', 5000)`);
  await x(`INSERT INTO CALCULE (COD, LUNA, "an", BRUT, PK) VALUES ('S01', 1, 2026, 5000, 1)`);

  type L = { acc: string; art?: string; g?: string; desc?: string; q: number; p: number; vat: number };
  const docs: Record<string, number> = {};
  const purchase = async (key: string, sup: string, acc: string, nr: string, date: string, due: string, lines: L[], rc = false) => {
    const id = await nextId();
    docs[key] = id;
    const net = lines.reduce((s, l) => s + l.q * l.p, 0);
    const vat = lines.reduce((s, l) => s + Math.round(l.q * l.p * l.vat) / 100, 0);
    const name = (await one('SELECT DENUMIRE FROM FURNIZORI WHERE COD = ?', [sup])).DENUMIRE;
    await x(
      `INSERT INTO INTRARI (ID_INTRARE, NR_NIR, NR_INTRARE, COD, DENUMIRE, DATA, SCADENT, NEACHITAT, BAZA_TVA, TVA, TOTAL, VALIDAT, CONT_FUR, TIP, DATA_DOC)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?)`,
      [id, nr, nr, sup, name, d(date), d(due), rc ? net : net + vat, net, vat, net + vat, acc, rc ? 'T' : '', d(date)],
    );
    for (const l of lines) {
      const v = l.q * l.p;
      const t = Math.round(v * l.vat) / 100;
      await x(
        `INSERT INTO INTR_DET (ID_U, ID_INTRARE, COD, DENUMIRE, GESTIUNE, UM, TVA_ART, CANTITATE, PRET_UNITAR, VALOARE, TVA_DED, TOTAL, CONT)
         VALUES (?, ?, ?, ?, ?, 'buc', ?, ?, ?, ?, ?, ?, ?)`,
        [await nextId(), id, l.art ?? '', l.desc ?? l.art ?? '', l.g ?? '', l.vat, l.q, l.p, v, t, v + t, l.acc],
      );
    }
    const r = await one('EXECUTE PROCEDURE INTRARI_VALID(?)', [id]);
    if (Number(r.SUCCES) !== 0) throw new Error(`seed purchase ${nr}: ${r.MTEXTMESAJ}`);
  };
  const sale = async (key: string, cli: string, acc: string, nr: string, date: string, due: string, lines: L[]) => {
    const id = await nextId();
    docs[key] = id;
    const net = lines.reduce((s, l) => s + l.q * l.p, 0);
    const vat = lines.reduce((s, l) => s + Math.round(l.q * l.p * l.vat) / 100, 0);
    const name = (await one('SELECT DENUMIRE FROM CLIENTI WHERE COD = ?', [cli])).DENUMIRE;
    await x(
      `INSERT INTO IESIRI (NR_IESIRE, ID_IESIRE, COD, DENUMIRE, DATA, SCADENT, BAZA_TVA, TVA, VALIDAT, TOTAL, NEACHITAT, CONT_CLI, DATA_DOC)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?)`,
      [nr, id, cli, name, d(date), d(due), net, vat, net + vat, net + vat, acc, d(date)],
    );
    for (const l of lines) {
      const v = l.q * l.p;
      const t = Math.round(v * l.vat) / 100;
      await x(
        `INSERT INTO IES_DET (ID_U, ID_IESIRE, GESTIUNE, COD, DENUMIRE, UM, TVA_ART, CANTITATE, PRET_UNITAR, VALOARE, TVA_DED, TOTAL, CONT)
         VALUES (?, ?, ?, ?, ?, 'buc', ?, ?, ?, ?, ?, ?, ?)`,
        [await nextId(), id, l.g ?? '', l.art ?? '', l.desc ?? l.art ?? '', l.vat, l.q, l.p, v, t, v + t, l.acc],
      );
    }
    const r = await one('EXECUTE PROCEDURE IESIRI_VALID(?)', [id]);
    if (Number(r.SUCCES) !== 0) throw new Error(`seed sale ${nr}: ${r.MTEXTMESAJ}`);
  };
  const pay = async (kind: 'sup' | 'cli', method: 'Casa' | 'Banca', treasury: string, date: string, ndp: string, key: string, amount: number) => {
    const sup = kind === 'sup';
    const inv = sup
      ? await one('SELECT ID_INTRARE AS ID, COD, DENUMIRE, CONT_FUR AS ACC, NR_INTRARE AS NR FROM INTRARI WHERE ID_INTRARE = ?', [docs[key]])
      : await one('SELECT ID_IESIRE AS ID, COD, DENUMIRE, CONT_CLI AS ACC, NR_IESIRE AS NR FROM IESIRI WHERE ID_IESIRE = ?', [docs[key]]);
    const note = await nextId();
    await x(
      `INSERT INTO REGISTRU (ID_NOTA, VALIDAT, CONT_D, CONT_C, SUMA, EXPLICATIE, DATA, NDP, FEL_D, TIP, COD) VALUES (?, 'l', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [note, sup ? inv.ACC : treasury, sup ? treasury : inv.ACC, amount, `${sup ? 'Achit.' : 'Incas.'} ${inv.DENUMIRE} nr.: ${inv.NR}`, d(date), ndp, method, method === 'Casa' ? 'A' : '', inv.COD],
    );
    await x('INSERT INTO NOTE_FACTURI (ID_NOTA, ID_FACTURA, DATA, SUMA) VALUES (?, ?, ?, ?)', [note, inv.ID, d(date), amount]);
    await x(`UPDATE ${sup ? 'INTRARI' : 'IESIRI'} SET NEACHITAT = NEACHITAT - ? WHERE ${sup ? 'ID_INTRARE' : 'ID_IESIRE'} = ?`, [amount, inv.ID]);
  };
  const reg = async (date: string, cd: string, cc: string, sum: number, text: string, fel: string, tip: string, validat = 'l', ndp = '') => {
    await x(
      `INSERT INTO REGISTRU (ID_NOTA, VALIDAT, CONT_D, CONT_C, SUMA, EXPLICATIE, DATA, NDP, FEL_D, TIP) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [await nextId(), validat, cd, cc, sum, text, d(date), ndp, fel, tip],
    );
  };

  await purchase('P1', '00001', '401.00001', 'A-101', '2026-01-10', '2026-02-09', [{ acc: '371', art: 'ART01', g: 'G1', q: 100, p: 10, vat: 21 }]);
  await sale('S1', '00001', '4111.00001', 'EX-0001', '2026-01-15', '2026-01-30', [{ acc: '707', art: 'ART01', g: 'G1', q: 40, p: 25, vat: 21 }]);
  await pay('sup', 'Banca', '5121.1', '2026-01-20', 'OP1', 'P1', 1210);
  await pay('cli', 'Banca', '5121.1', '2026-01-25', 'EXTRAS1', 'S1', 1210);
  await reg('2026-01-31', '627', '5121.1', 15, 'CHELT. BANCARE', 'Banca', '');
  // January month-end closing as SAGA stores compound entries: a header row
  // against the placeholder account '%' plus one-sided detail rows.
  await reg('2026-01-31', '121', '%', 415, 'Inchidere cheltuieli', 'Inchidere', 'S');
  await reg('2026-01-31', '', '607', 400, 'Inchidere cheltuieli', 'Inchidere', 'I', ' ');
  await reg('2026-01-31', '', '627', 15, 'Inchidere cheltuieli', 'Inchidere', 'I', ' ');
  await reg('2026-01-31', '%', '121', 1000, 'Inchidere venituri', 'Inchidere', 'S');
  await reg('2026-01-31', '707', '', 1000, 'Inchidere venituri', 'Inchidere', 'I', ' ');

  await purchase('P2', '00002', '401.00002', 'B-55', '2026-02-05', '2026-02-20', [{ acc: '628', desc: 'Servicii transport', q: 1, p: 500, vat: 21 }]);
  await purchase('P3', '00001', '401.00001', 'A-130', '2026-02-12', '2026-03-14', [{ acc: '371', art: 'ART02', g: 'G1', q: 50, p: 20, vat: 21 }]);
  await purchase('P4', '00003', '401.00003', 'G-7', '2026-02-18', '2026-03-20', [{ acc: '628', desc: 'Consultanta', q: 1, p: 300, vat: 21 }], true);
  await sale('S2', '00002', '4111.00002', 'EX-0002', '2026-02-10', '2026-02-25', [{ acc: '704', desc: 'Servicii montaj', q: 1, p: 400, vat: 21 }]);
  await sale('S3', '00001', '4111.00001', 'EX-0003', '2026-02-20', '2026-03-07', [{ acc: '707', art: 'ART02', g: 'G1', q: 10, p: 40, vat: 21 }]);
  await sale('S4', '00003', '4111.00003', 'EX-0004', '2026-02-25', '2026-02-25', [{ acc: '704', desc: 'Reparatie', q: 1, p: 100, vat: 21 }]);
  await pay('sup', 'Casa', '5311', '2026-02-15', '1', 'P3', 500);
  await pay('cli', 'Casa', '5311', '2026-02-22', '2', 'S3', 200);
  await pay('cli', 'Casa', '5311', '2026-02-25', '3', 'S4', 121);

  await x('UPDATE SOCIET SET DATA_INCH = ?', [d('2026-01-31')]);
  await x('INSERT INTO INCHIDERI (LUNA_I, AN_I, INCH_GEST, INCH_TVA, PK) VALUES (1, 2026, 1, 1, 1)');
  await tr.commitAsync();
  await db.detachAsync();
}

export function targetFromEnv(env = process.env): FbTarget {
  const host = env.SAGA_TEST_FB_HOST ?? '127.0.0.1';
  const password = env.SAGA_TEST_FB_PASSWORD;
  const database = env.SAGA_TEST_DB;
  if (!password || !database) {
    throw new Error('Set SAGA_TEST_FB_PASSWORD and SAGA_TEST_DB (server-side path for the synthetic database).');
  }
  return { host, port: Number(env.SAGA_TEST_FB_PORT ?? 3050), user: env.SAGA_TEST_FB_USER ?? 'SYSDBA', password, database };
}
