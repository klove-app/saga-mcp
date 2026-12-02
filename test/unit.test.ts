import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configProblems, firmCodeFromPath, loadConfig, parseFirms } from '../src/config.js';
import { formatDate, isCnp, maskPersonalIds, normalizeRow, parseIsoDate, r2, splitNet, toWin1252Safe } from '../src/format.js';
import { checkIdentifier, checkReadOnlySql } from '../src/guard.js';
import { splitSqlScript } from '../scripts/synthetic.js';

test('read-only SQL guard accepts plain selects', () => {
  assert.equal(checkReadOnlySql('SELECT * FROM REGISTRU;', { allowPayroll: false }), 'SELECT * FROM REGISTRU');
  assert.ok(checkReadOnlySql('with x as (select 1 a from rdb$database) select * from x', { allowPayroll: false }));
  // keywords inside string literals and comments are fine
  assert.ok(checkReadOnlySql("SELECT * FROM REGISTRU WHERE EXPLICATIE = 'DELETE ME' -- update", { allowPayroll: false }));
});

test('read-only SQL guard rejects writes, generators, multiple statements', () => {
  const bad = [
    "UPDATE INTRARI SET NEACHITAT = 0",
    "DELETE FROM REGISTRU",
    "SELECT GEN_ID(GEN_DB, 1) FROM RDB$DATABASE",
    "SELECT NEXT VALUE FOR GEN_DB FROM RDB$DATABASE",
    "SELECT 1 FROM RDB$DATABASE; DROP TABLE REGISTRU",
    "EXECUTE BLOCK AS BEGIN END",
    "SELECT * FROM INTRARI WITH LOCK",
    "INSERT INTO GESTIUNI (COD) VALUES ('X')",
  ];
  for (const sql of bad) assert.throws(() => checkReadOnlySql(sql, { allowPayroll: true }), undefined, sql);
});

test('payroll tables are blocked unless allowed', () => {
  assert.throws(() => checkReadOnlySql('SELECT * FROM SALARIATI', { allowPayroll: false }), /Payroll/);
  assert.throws(() => checkReadOnlySql('select c.* from "CALCULE" c', { allowPayroll: false }), /Payroll/);
  assert.ok(checkReadOnlySql('SELECT * FROM SALARIATI', { allowPayroll: true }));
});

test('identifier check', () => {
  assert.equal(checkIdentifier('registru'), 'REGISTRU');
  assert.throws(() => checkIdentifier('REGISTRU; DROP'));
  assert.throws(() => checkIdentifier('"X"'));
});

test('CNP detection and masking', () => {
  assert.ok(isCnp('1900101000006'));
  assert.ok(!isCnp('1900101000007'));
  assert.equal(maskPersonalIds('1900101000006'), '1**********06');
  assert.equal(maskPersonalIds('Ion, CNP 1900101000006.'), 'Ion, CNP 1**********06.');
  // not a valid CNP (e.g. a barcode) stays
  assert.equal(maskPersonalIds('5941234567890'), '5941234567890');
  const row = normalizeRow({ COD_FISCAL: '1900101000006   ', DATA: new Date(2026, 1, 3) }, { showPersonalIds: false });
  assert.deepEqual(row, { cod_fiscal: '1**********06', data: '2026-02-03' });
  assert.equal(normalizeRow({ X: '1900101000006' }, { showPersonalIds: true }).x, '1900101000006');
});

test('dates', () => {
  assert.equal(formatDate(parseIsoDate('2026-03-01')), '2026-03-01');
  assert.throws(() => parseIsoDate('2026-02-30'));
  assert.throws(() => parseIsoDate('01.02.2026'));
});

test('money helpers', () => {
  assert.equal(r2(0.1 + 0.2), 0.3);
  assert.equal(r2(-0.001), 0);
  assert.deepEqual(splitNet(-5), { debit: 0, credit: 5 });
  assert.deepEqual(splitNet(7.005), { debit: 7.01, credit: 0 });
});

test('WIN1252 folding for text written to SAGA', () => {
  assert.equal(toWin1252Safe('Societate Ștefănescu și Țară'), 'Societate Stefanescu si Tara');
  assert.equal(toWin1252Safe('Câmpina Întâi'), 'Câmpina Întâi');
  assert.equal(toWin1252Safe('Łódź €'), '?ódz €'); // ó is in WIN1252, Ł has no ASCII base
  assert.equal(toWin1252Safe('日本'), '??');
});

test('config parsing', () => {
  const firms = parseFirms('0001=C:\\SAGA C.3.0\\0001\\cont_baza.fdb; 0002=/srv/saga/0002/cont_baza.fdb', undefined);
  assert.deepEqual(firms.map((f) => f.code), ['0001', '0002']);
  assert.equal(firmCodeFromPath('C:\\SAGA C.3.0\\0007\\CONT_BAZA.FDB'), '0007');
  assert.throws(() => parseFirms('A=x;A=y', undefined), /twice/);
  const cfg = loadConfig({ SAGA_DB: 'C:\\SAGA C.3.0\\0001\\cont_baza.fdb' } as NodeJS.ProcessEnv, []);
  assert.equal(cfg.writes.enabled, false);
  assert.equal(cfg.port, 3050);
  assert.match(configProblems(cfg).join(' '), /SAGA_FB_PASSWORD/);
  assert.equal(loadConfig({ SAGA_MCP_ENABLE_WRITES: '1' } as NodeJS.ProcessEnv, []).writes.enabled, true);
  assert.equal(loadConfig({} as NodeJS.ProcessEnv, ['node', 'x', '--enable-writes']).writes.enabled, true);
});

test('SQL script splitter handles SET TERM', () => {
  const s = splitSqlScript(`/* c */ CREATE TABLE A (X INT);\nSET TERM ^ ;\nCREATE PROCEDURE P AS BEGIN EXIT; END^\nSET TERM ; ^\nSELECT 1 FROM RDB$DATABASE;`);
  assert.equal(s.length, 3);
  assert.match(s[1], /EXIT; END$/);
});
