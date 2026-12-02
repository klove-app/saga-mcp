# saga-mcp

An unofficial, free and open-source [MCP](https://modelcontextprotocol.io) server that lets an AI assistant
(Claude Desktop, or any MCP client) **read** the accounting data of a **SAGA C.** firm database:
trial balance, general ledger, journal, suppliers and customers with open invoices, purchase and sales
documents, stock, cash and bank registers, VAT and a basic SAF-T (D406) readiness check.

It is **read-only by default**. A small set of **experimental** write tools (purchase invoice, sales invoice,
cash/bank payment) exists behind an explicit switch, with a backup before every save and a dry run by default.

> **Not affiliated with SAGA Software S.R.L.** "SAGA" and "SAGA C." are names of SAGA Software S.R.L., used
> here only to say which program's databases this tool reads. This project contains no SAGA code, binaries
> or database files. Use it only on databases you are entitled to access, under your own SAGA licence.

**Pe scurt (RO):** server MCP neoficial, gratuit, pentru bazele de date SAGA C. (Firebird 3). Permite unui
asistent AI să citească balanța, fișele de cont, jurnalul, furnizorii și clienții cu facturile neachitate,
documentele de intrare/ieșire, stocurile, casa și banca, TVA. Implicit doar citire. Scrierea (facturi,
plăți) este experimentală, dezactivată implicit, cu backup înainte de fiecare salvare. Fără nicio garanție.

---

## Contents

- [What it can do](#what-it-can-do)
- [Safety model](#safety-model)
- [Data protection (GDPR)](#data-protection-gdpr)
- [Setup on Windows with SAGA](#setup-on-windows-with-saga)
- [Configuration reference](#configuration-reference)
- [Experimental write tools](#experimental-write-tools)
- [How SAGA stores things (notes)](#how-saga-stores-things-notes)
- [Development and tests](#development-and-tests)
- [Licence and warranty](#licence-and-warranty)

## What it can do

Read tools (always available; every one runs in a Firebird `READ ONLY` transaction that is rolled back):

| Tool | What it returns |
|---|---|
| `saga_list_firms` | Firm databases this server can open |
| `saga_firm_info` | Last closed period, VAT settings, ledger date range, record counts |
| `saga_list_accounts` | Chart of accounts (planul de conturi), by prefix or name |
| `saga_trial_balance` | Balanța de verificare: opening at 1 January, previous and period turnover, closing; synthetic, analytic or 3-digit level; a `balanced` flag |
| `saga_account_ledger` | Fișa contului: opening balance, entries with running balance, closing balance |
| `saga_journal` | Registru jurnal: entries of a period, filterable by account, kind and text |
| `saga_journal_sources` | Which kinds of entries exist (invoices, cash, bank, closing…) |
| `saga_partners` | Suppliers / customers search (personal codes masked) |
| `saga_open_invoices` | Unpaid invoices at a date with days overdue |
| `saga_partner_balances` | Per partner: open invoices vs. the partner's ledger balance, with the difference |
| `saga_documents` / `saga_document` | Purchase (intrări) and sales (ieșiri) documents; one document with lines, ledger entries and payments |
| `saga_stock` / `saga_stock_movements` | Stock per warehouse and article at a date (with an estimated value); movements of one article |
| `saga_cash_bank_balances` / `saga_cash_bank_register` | Balances of 531x/512x accounts; register of one account |
| `saga_vat_summary` | Turnover of 4423/4424/4426/4427/4428 and net/VAT by rate (not a D300) |
| `saga_saft_check` | SAF-T (D406) readiness: accounts without a SAF-T mapping, partners without a fiscal code, unposted documents |
| `saga_list_tables` / `saga_describe_table` | Database structure, no data |
| `saga_query` | One `SELECT` of your own, read-only, row-capped |

Example questions that work well:

- "Show the trial balance for March 2026 at synthetic level. Is it balanced?"
- "Which customers owe us money more than 60 days overdue?"
- "Why does supplier F012 show a different balance in 401 than in its open invoices?"
- "What is in stock in warehouse G1 at 30 June, and what did article ART01 move this year?"
- "Before I generate the D406: which accounts have no SAF-T mapping?"

## Safety model

- **Read-only by default.** Without the write switch the server does not even register write tools.
  Every read runs in a `READ ONLY` Firebird transaction; Firebird itself rejects any change made in one.
- **`saga_query` is checked twice:** only a single `SELECT`/`WITH` statement is accepted (no `EXECUTE`,
  `INSERT`, `UPDATE`, generators, `EXECUTE BLOCK`…), and it still runs in a read-only transaction.
- **Row caps.** Results are capped (500 rows by default, `SAGA_MAX_ROWS`, at most 5000) and paged.
- **SAGA can stay open while you read.** Firebird gives each reader a consistent snapshot without locking
  SAGA's users. (Writes are different, see below.)
- **Optional read-only database user.** For extra safety you can connect with a Firebird user that has
  only `SELECT` rights and no access to payroll tables: see [`scripts/readonly-user.sql`](scripts/readonly-user.sql).
  With that user even a bug in this program cannot change data.
- **Secrets.** The password is read from the environment only. It is never written to logs or tool output;
  error messages mask it.

## Data protection (GDPR)

**Whatever a tool returns is sent to the AI model your MCP client uses** (for Claude Desktop: Anthropic's
API, under your account's terms). Accounting data contains personal data: names of individual customers and
suppliers (PFA, natural persons), sometimes personal numeric codes (CNP), and in SAGA's payroll module salaries
and employee data. Before connecting a firm's database:

- make sure you are allowed to process that firm's data this way (you are typically the controller or a
  processor for your clients; check your contracts and the AI provider's data-processing terms);
- prefer an AI provider and plan whose terms fit professional use (no training on your data, a DPA);
- tell your clients if your engagement terms require it.

What this server does to limit exposure:

- **CNP masking.** Values that pass the CNP checksum are masked (`1**********06`) in every tool result,
  including `saga_query`. Turn this off only if you really need it: `SAGA_SHOW_PERSONAL_IDS=1`.
- **Payroll is blocked.** Payroll tables (`SALARIATI`, `CALCULE`, `CONCEDII`, `REVISAL_IST`, …) cannot be
  read through `saga_query` unless you set `SAGA_ALLOW_PAYROLL=1`. No dedicated tool reads them.
- **Local only.** The server talks to your Firebird server and to the MCP client on the same computer
  (stdio). It makes no other network connections and sends no telemetry.

## Setup on Windows with SAGA

You need: SAGA C. 3.0 (with its Firebird 3 server, Windows service `Firebird30_Saga` or similar),
[Node.js](https://nodejs.org) 20 or newer (the LTS installer is fine), and an MCP client such as
[Claude Desktop](https://claude.ai/download).

### 1. Install

Open **Command Prompt** (or PowerShell) and run:

```bat
cd %USERPROFILE%
git clone <repository-url> saga-mcp
cd saga-mcp
npm install
npm run build
```

(Without git: download the repository as a ZIP, unpack it to `C:\Users\<you>\saga-mcp`, then run the last
three commands in that folder.)

### 2. Find your firm's database and the Firebird password

- **Database:** every firm is a folder in the SAGA folder, e.g. `C:\SAGA C.3.0\0001\`, containing
  `cont_baza.fdb`. The folder number is the firm number shown in SAGA.
- **Password:** the password of the Firebird user `SYSDBA` set when SAGA's Firebird was installed. Firebird's
  factory default is `masterkey`; if it was changed, ask whoever installed SAGA. Never post it anywhere.
- **Port:** usually `3050`. If the computer has more than one Firebird, check `RemoteServicePort` in
  `firebird.conf` of the Firebird folder that SAGA uses.
- **Network installs:** if SAGA's database lives on another computer, set `SAGA_FB_HOST` to that computer and
  give the path **as that computer sees it** (e.g. `D:\SAGA C.3.0\0001\cont_baza.fdb`), not a mapped drive.

### 3. Check the connection

In the same Command Prompt:

```bat
set SAGA_FB_PASSWORD=your-password
set SAGA_ROOT=C:\SAGA C.3.0
node dist\index.js --check
```

You should see one `OK` line per firm, e.g. `OK   0001  C:\SAGA C.3.0\0001\cont_baza.fdb  (Firebird 3.0.x, 12345 ledger rows)`.
A `FAIL` line says what is wrong (service not running, wrong password, wrong path…).

### 4. Add it to Claude Desktop

Open Claude Desktop → Settings → Developer → *Edit Config*, which opens
`%APPDATA%\Claude\claude_desktop_config.json`, and add (note the doubled backslashes in JSON):

```json
{
  "mcpServers": {
    "saga": {
      "command": "node",
      "args": ["C:\\Users\\you\\saga-mcp\\dist\\index.js"],
      "env": {
        "SAGA_FB_PASSWORD": "your-password",
        "SAGA_ROOT": "C:\\SAGA C.3.0"
      }
    }
  }
}
```

Restart Claude Desktop. The SAGA tools appear in the tools menu; ask "Which SAGA firms can you see?".

To expose only one firm, use `"SAGA_DB": "C:\\SAGA C.3.0\\0001\\cont_baza.fdb"` instead of `SAGA_ROOT`.
To expose a chosen list: `"SAGA_FIRMS": "0001=C:\\SAGA C.3.0\\0001\\cont_baza.fdb;0007=C:\\SAGA C.3.0\\0007\\cont_baza.fdb"`.

The configuration file holds the password in plain text: keep it on a computer only you use, or use the
read-only user from [`scripts/readonly-user.sql`](scripts/readonly-user.sql) with its own password.

## Configuration reference

| Variable | Default | Meaning |
|---|---|---|
| `SAGA_FB_PASSWORD` (or `ISC_PASSWORD`) | — | Firebird password (required) |
| `SAGA_FB_USER` | `SYSDBA` | Firebird user |
| `SAGA_FB_HOST` / `SAGA_FB_PORT` | `127.0.0.1` / `3050` | Firebird server |
| `SAGA_DB` | — | One firm database (path as the server sees it) |
| `SAGA_FIRMS` | — | Several firms: `CODE=PATH;CODE=PATH` |
| `SAGA_ROOT` | — | SAGA folder to scan for `*/cont_baza.fdb` (must be readable from this computer) |
| `SAGA_DEFAULT_FIRM` | first firm | Firm used when a tool call names none |
| `SAGA_MAX_ROWS` | `500` | Row cap per call (max 5000) |
| `SAGA_SHOW_PERSONAL_IDS` | off | `1` = do not mask CNP |
| `SAGA_ALLOW_PAYROLL` | off | `1` = allow payroll tables in `saga_query` |
| `SAGA_FB_WIRECRYPT` | on | `0` = disable Firebird wire encryption |
| `SAGA_FB_CONNECT_TIMEOUT_MS` | `10000` | Connection timeout |
| `SAGA_MCP_ENABLE_WRITES` or `--enable-writes` | off | Enable the experimental write tools |
| `SAGA_BACKUP_DIR` | firm folder | Where backups before writes go (a folder on the database server) |

`node dist/index.js --help` prints the same list.

## Experimental write tools

> **EXPERIMENTAL — read this whole section before enabling.** Writing into another program's database is
> risky. SAGA Software does not document or support third-party writes; a future SAGA update may change the
> database in ways this tool does not know about. You are responsible for every document saved and for
> checking it in SAGA. Keep your normal backups.

Enabled only with `SAGA_MCP_ENABLE_WRITES=1` (or the `--enable-writes` argument). Then four more tools appear:

| Tool | What it does |
|---|---|
| `saga_create_purchase_invoice` | Inserts a supplier invoice (header + lines) and posts it with **SAGA's own** `INTRARI_VALID` procedure |
| `saga_create_sales_invoice` | Inserts a customer invoice and posts it with **SAGA's own** `IESIRI_VALID` procedure |
| `saga_record_payment` | Records a supplier payment or customer receipt (cash 531x or bank 512x, RON) against posted invoices of one partner |
| `saga_backup` | Takes a full Firebird backup (`.fbk`) of the firm database |

How a save works:

1. **Dry run by default.** Every write tool runs the whole operation, including SAGA's posting procedure,
   in a transaction that is rolled back, and returns what would be saved: the document, the ledger
   entries SAGA would create and any message from SAGA. Nothing is stored. The assistant is instructed to show
   you this preview and to save only after you confirm.
2. **SAGA's own checks decide.** Closed periods, negative stock and other rules are checked by SAGA's procedures.
   If SAGA refuses (e.g. *"Data documentului este precedenta ultimei inchideri contabile."*), nothing is saved.
   If SAGA accepts with a **warning** (e.g. stock becomes negative), the result is `needs_confirmation` and a
   save requires `accept_saga_warnings: true`.
3. **Not while SAGA is open.** If any other program is connected to the firm database, a save is refused
   (`refused`) unless `allow_while_saga_open: true` is given. Close SAGA on all computers first.
4. **Backup first.** Before the real save a full backup is written next to the database
   (`cont_baza-saga-mcp-YYYYMMDD-HHMMSS.fbk`, or into `SAGA_BACKUP_DIR`). If the backup fails, nothing is saved.
   The result names the backup file. Restore with `gbak -c` (or SAGA's own restore) if needed.
5. **One transaction.** The document, its lines and its posting are committed together or not at all.

What these tools will not do:

- create partners, articles, warehouses or accounts (they must exist in SAGA);
- write raw ledger rows for anything other than the payment recipe above (which reproduces exactly the rows
  SAGA itself creates for a cash/bank payment: one entry, the invoice links, the reduced unpaid amount);
- foreign-currency documents, firms or invoices with VAT on collection (TVA la încasare; refused), numbering series, e-Factura upload;
- post cost of goods sold for sales: like SAGA, `607 = 371` is posted at month-end closing in SAGA.

Known side effect: SAGA uses one shared id generator (`GEN_DB`). A dry run advances it, so ids may have gaps.
This is harmless (SAGA itself leaves gaps) but you will notice it.

## How SAGA stores things (notes)

Useful if you write your own `saga_query` queries. Learned from SAGA C. 3.0 databases (Firebird 3, `WIN1252`):

- **Ledger:** table `REGISTRU` (`DATA`, `CONT_D`, `CONT_C`, `SUMA`, `EXPLICATIE`, `NDP`, `FEL_D` = kind).
  **Compound entries** ("% = 401" or "401 = %") are stored as one header row whose other side is the
  placeholder account `%`, plus detail rows with one side blank. To total debit or credit turnover, count a
  side only if it is neither blank nor `%`; that way every entry and every period balances.
- **Chart of accounts:** `CONTURI`, with opening balances (`DEB_INIT`/`CRED_INIT`) and balances brought
  forward from earlier years (`DEB_PREC`/`CRED_PREC`). Analytic accounts are written with a dot: `401.00012`.
- **Partners:** `FURNIZORI` / `CLIENTI`; the partner's analytic account is in `ANALITIC`.
- **Documents:** `INTRARI`/`INTR_DET` (purchases), `IESIRI`/`IES_DET` (sales); `NEACHITAT` is the unpaid
  amount; `VALIDAT` = posted. Payments link to invoices through `NOTE_FACTURI`.
- **Stock:** `MISCARI` (+ entries, − exits). Exits carry no price (`PRET = 0`); cost is set at month-end, so
  this server values stock at the weighted average entry price and labels it an *estimate*.
- **Closing:** `SOCIET.DATA_INCH` is the last closed date.
- Text columns are padded with trailing spaces; `=` ignores them, `LIKE` does not (use `TRIM`).

## Development and tests

```sh
npm install
npm run build        # TypeScript → dist/
npm run test:unit    # no database needed
```

Integration tests run against a **synthetic** SAGA-shaped database (a fictional firm, invented partners,
fake personal codes) that the tests build afresh from [`fixtures/synthetic-schema.sql`](fixtures/synthetic-schema.sql).
The schema is a hand-written subset of the tables and columns this server uses; its `INTRARI_VALID` /
`IESIRI_VALID` are simplified stand-ins written for the tests, not SAGA's procedures. You need a Firebird 3
server you can create databases on:

```sh
export SAGA_TEST_FB_PASSWORD=...                 # SYSDBA password of the test server
export SAGA_TEST_DB=/path/on/server/synthetic.fdb  # will be DROPPED and recreated
npm test                # unit + integration (integration is skipped without these variables)
npm run fixture:create  # optional: build the synthetic firm to explore it with --check or an MCP client
```

Optional: `SAGA_TEST_FB_HOST`, `SAGA_TEST_FB_PORT`, `SAGA_TEST_FB_USER`. Never point `SAGA_TEST_DB` at a real
firm database.

Contributions: issues and pull requests are welcome. Please never attach real SAGA databases, backups or
screenshots with real data to an issue; reproduce problems on the synthetic database.

## Licence and warranty

Licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE).

This software is provided **"AS IS", without warranties or conditions of any kind**. It is not accounting,
tax or legal advice. The authors are not liable for any loss of data, wrong postings, penalties or other
damage arising from its use, in particular from the experimental write tools. Always check the results in
SAGA and keep backups.
