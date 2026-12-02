# User guide: SAGA in Claude, step by step

For accountants and business owners who work in SAGA C. and want to ask an AI assistant about their firms.
No technical knowledge needed. [Ghid în română](GHID.md) · [Demo video, 73 s](media/saga-mcp-demo.mp4)

## What it does

Once installed, you ask Claude in plain words, e.g. *"Which supplier invoices are overdue?"*, and it reads the answer
straight from the SAGA database on your computer.

- **Read-only by default.** Nothing in SAGA is changed.
- Writing (partners, invoices, payments) exists but is **experimental** and you have to switch it on (step 5).
- Not a SAGA Software product and not offered by them.

## What you need

- The Windows computer that runs SAGA C. 3.0, or a computer on the same network as the SAGA server.
- [Claude Desktop](https://claude.ai/download) with your Claude account.
- The Firebird password of the SAGA database (step 2). Whoever installed SAGA knows it.

## 1. Install the extension

1. Download **`saga-mcp-<version>.mcpb`** from [Releases](https://github.com/klove-app/saga-mcp/releases/latest).
2. Double-click it; Claude Desktop opens its install window.
   If it does not: Claude Desktop → **Settings → Extensions**, then drag the file into the window.
3. Click **Install**.

Nothing else needs installing: Claude Desktop already has everything the extension needs.

## 2. Fill in the settings

| Field | What to enter |
|---|---|
| **SAGA folder** | Where SAGA is installed, usually `C:\SAGA C.3.0`. It holds one subfolder per firm (`0001`, `0002`, …). |
| **Firebird password** | The password set when SAGA was installed. If it was never changed, it is `masterkey`. |
| Firebird user | Leave `SYSDBA`. |
| Database computer | Leave `127.0.0.1` if SAGA runs on this computer. On a network, the server's name or IP. |
| Firebird port | Leave `3050`. |
| Allow writing | Leave **off** at first. |

Click **Save**, then switch the extension on (**Enabled**). Saving alone starts nothing: until **Enabled** is on,
Claude does not see SAGA.

## 3. Check

In a new chat:

> Which SAGA firms can you see?

Claude lists the firms (by folder number) and can tell you, for each, up to when the books are closed. If you get
an error, see [Common problems](#common-problems).

## 4. What to ask

Name the firm if you have several (*"for firm 0002 …"*).

**Balances and reports**
- *Trial balance for March.*
- *How much is in cash and in the bank today?*
- *Show the ledger of account 401 for Q1.*

**Partners and invoices**
- *Which supplier invoices are overdue, and by how many days?*
- *How much does Delta Retail SRL owe us, and does it match the books?*
- *Show sales invoice 125 with its lines and payments.*

**VAT and returns**
- *What state is the November VAT return in?*
- *What is missing before I generate D406 (SAF-T) for October?*

**Stock**
- *What stock is in the main warehouse and roughly what is it worth?*

**Foreign currency**
- *Which EUR invoices are unpaid?*

Claude shows which tools it used. The numbers come straight from SAGA. For tax returns, still check in SAGA before
filing.

## 5. Writing (optional, experimental)

To let Claude enter documents too: **Settings → Extensions → SAGA → Allow writing**.

For example:
- *Create the supplier Furnizor Test SRL, tax ID RO12345678.*
- *Enter purchase invoice FT-101 from Furnizor Test SRL: services 1,000 lei + 21% VAT, VAT on collection.*
- *We paid invoice FT-101 from the bank today.*
- *Invoice Nordic Parts AB 800 EUR at BNR rate 4.9871, reverse charge.* / *We received the 800 EUR at 5.0123.*

How it keeps you safe:
1. **Preview first.** Claude shows the exact entries SAGA would post. Nothing is saved.
2. **It saves only after you confirm** ("Yes, save it").
3. **Close SAGA on every computer before saving.** If SAGA has the firm open, saving is refused.
4. **Automatic backup.** Before every save, a full backup of the database (`.fbk`) is written next to it.
5. **SAGA's own rules apply.** Closed months, negative stock and the other checks are done by SAGA itself, through
   its own procedures.

What it does **not** do: close the month, month-end exchange revaluation, e-Factura, payroll. Those stay in SAGA.

## Safety and data

- **The firm's data reaches the AI assistant.** What Claude reads from SAGA (partner names, amounts) is sent to the
  Claude service so that it can answer. Use it only for firms you are entitled to, and read the GDPR section of the
  [README](../README.md#data-protection-gdpr).
- **Payroll is hidden by default**, and personal ID numbers (CNP) are masked.
- **The password** is kept in the extension settings as a secret. For extra safety, whoever runs SAGA can create a
  read-only Firebird user ([`scripts/readonly-user.sql`](../scripts/readonly-user.sql)) to enter under *Firebird user*.
- Switching the extension off cuts access at once.

## Common problems

| Message or situation | Meaning and fix |
|---|---|
| *connection refused* / *service not running* | SAGA's Firebird service is not running. Open SAGA once, or start the `Firebird…` service in *Services*. |
| *user name and password are not defined* | Wrong Firebird password. Fix it in the extension settings. |
| Claude sees no firm | Wrong SAGA folder: it must be the folder that contains `0001`, `0002`, … |
| SAGA on a network does not work | *Database computer* must be the server, with port 3050 open. |
| On save: *Other programs are connected* | SAGA has the firm open. Close it on every computer and ask again. |
| SAGA refuses the document (e.g. *month closed*) | That is SAGA's rule; nothing was saved. |

## Other AI assistants

- **Claude Desktop**: the extension above.
- **Other apps that run local MCP servers** (e.g. OpenAI's Codex, Cursor, VS Code): configure by hand with the
  command `npx -y saga-c-mcp` (npm package [`saga-c-mcp`](https://www.npmjs.com/package/saga-c-mcp)) and the same settings as environment variables. See the
  [manual setup in the README](../README.md#setup-on-windows-with-saga).
- **ChatGPT on the web**: it only connects to MCP servers hosted on the internet (HTTPS). saga-mcp runs locally next
  to the SAGA database, so web ChatGPT cannot use it directly. That would need a public server with
  authentication, i.e. the accounting database exposed to the internet. Not offered for now.
