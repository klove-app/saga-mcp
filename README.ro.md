# saga-mcp

[![npm](https://img.shields.io/npm/v/saga-c-mcp?label=npm%20saga-c-mcp)](https://www.npmjs.com/package/saga-c-mcp) [![Claude Desktop extension](https://img.shields.io/github/v/release/klove-app/saga-mcp?label=Claude%20Desktop%20.mcpb&include_prereleases)](https://github.com/klove-app/saga-mcp/releases/latest) [![MCP Registry](https://img.shields.io/badge/MCP%20Registry-io.github.klove--app%2Fsaga--mcp-blue)](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.klove-app/saga-mcp) [![License: Apache-2.0](https://img.shields.io/github/license/klove-app/saga-mcp)](LICENSE) [![Glama: saga-mcp MCP server](https://glama.ai/mcp/servers/klove-app/saga-mcp/badges/score.svg)](https://glama.ai/mcp/servers/klove-app/saga-mcp)

*English: [README.md](README.md)*

Server [MCP](https://modelcontextprotocol.io) neoficial, gratuit și open-source, care permite unui asistent AI
(Claude Desktop sau orice client MCP) să **citească** datele contabile dintr-o bază de date de firmă **SAGA C.**:
balanța de verificare, fișele de cont, registrul jurnal, furnizorii și clienții cu facturile neachitate,
documentele de intrare și ieșire, stocurile, casa și banca, TVA și o verificare de bază pentru SAF-T (D406).

Implicit lucrează **doar în citire**. Un set de instrumente **experimentale** de scriere (furnizori și clienți,
conturi analitice, articole, gestiuni, facturi de intrare și de ieșire, plăți și încasări prin casă/bancă) se
activează doar explicit, cu simulare (dry run) implicită și backup înainte de fiecare salvare.

> **Nu este afiliat cu SAGA Software S.R.L.** „SAGA” și „SAGA C.” sunt denumiri ale SAGA Software S.R.L.,
> folosite aici doar pentru a spune ale cărui program baze de date le citește acest instrument. Proiectul nu
> conține cod, executabile sau baze de date SAGA. Folosiți-l doar pe baze de date la care aveți dreptul de
> acces, în baza propriei licențe SAGA.

---

<a href="docs/media/saga-mcp-demo.mp4"><img src="docs/media/saga-mcp-demo.gif" width="260" align="right" alt="Demo: o conversație cu un asistent AI care folosește saga-mcp (clic pentru video complet)"></a>

**Utilizare zilnică:** [ghidul pas cu pas](docs/GHID.md) ([in English](docs/GUIDE.md)) — instalare în Claude
Desktop cu un dublu clic, ce puteți întreba, cum funcționează scrierea, probleme frecvente.

**Video demo** (73 s, [MP4](docs/media/saga-mcp-demo.mp4), în română cu subtitrare în engleză): trei situații reale
într-o conversație cu un asistent care folosește saga-mcp — *în ce stare e decontul de TVA pe februarie*, *creează o
factură de achiziție cu TVA la încasare* (previzualizare, confirmare, salvare, verificare) și *o factură în EUR încasată
la alt curs*. Toate cifrele sunt rezultate reale ale instrumentelor pe baza de test sintetică
([transcriere](docs/media/demo-transcript.json)). Se refac cu
`SAGA_TEST_FB_PASSWORD=… SAGA_DEMO_DB=/cale/demo.fdb npx tsx scripts/demo/record.ts`, apoi
`python3 scripts/demo/render.py` (Pillow și ffmpeg).

<br clear="right">

## Cuprins

- [Ce poate face](#ce-poate-face)
- [Cine îl folosește și cum](#cine-îl-folosește-și-cum)
- [Modelul de siguranță](#modelul-de-siguranță)
- [Protecția datelor (GDPR)](#protecția-datelor-gdpr)
- [Instalare pe Windows, alături de SAGA](#instalare-pe-windows-alături-de-saga)
- [Variabile de configurare](#variabile-de-configurare)
- [Instrumente experimentale de scriere](#instrumente-experimentale-de-scriere)
- [Cum stochează SAGA datele (note)](#cum-stochează-saga-datele-note)
- [Dezvoltare și teste](#dezvoltare-și-teste)
- [Licență și garanție](#licență-și-garanție)

## Ce poate face

Instrumente de citire (mereu disponibile; fiecare rulează într-o tranzacție Firebird `READ ONLY`, anulată la final):

| Instrument | Ce returnează |
|---|---|
| `saga_list_firms` | Bazele de date de firmă pe care serverul le poate deschide |
| `saga_firm_info` | Ultima lună închisă, setările de TVA, intervalul datelor din jurnal, numărul de înregistrări |
| `saga_list_accounts` | Planul de conturi, după prefix sau denumire |
| `saga_trial_balance` | Balanța de verificare: sold inițial la 1 ianuarie, rulaje precedente și ale perioadei, sold final; nivel sintetic, analitic sau grupă de 3 cifre; indicator `balanced` |
| `saga_account_ledger` | Fișa contului: sold inițial, înregistrări cu sold cumulat, sold final |
| `saga_journal` | Registrul jurnal: înregistrările unei perioade, filtrate după cont, tip și text |
| `saga_journal_sources` | Ce tipuri de înregistrări există (facturi, casă, bancă, închidere…) |
| `saga_partners` | Căutare furnizori / clienți (CNP-urile sunt mascate) |
| `saga_open_invoices` | Facturile neachitate la o dată, cu zilele de întârziere, inclusiv cele în valută (suma în valută și în lei) |
| `saga_partner_balances` | Pe partener: facturi neachitate față de soldul contului analitic, cu diferența |
| `saga_documents` / `saga_document` | Documente de intrare și de ieșire, în lei sau (`currency: true`) în valută; un document cu liniile, înregistrările contabile și plățile |
| `saga_stock` / `saga_stock_movements` | Stocul pe gestiune și articol la o dată (cu valoare estimată); mișcările unui articol |
| `saga_cash_bank_balances` / `saga_cash_bank_register` | Soldurile conturilor 531x/512x; registrul unui cont de casă sau bancă |
| `saga_vat_summary` | Rulajele 4423/4424/4426/4427/4428 și baza/TVA pe cote (nu este decontul D300) |
| `saga_saft_check` | Pregătire SAF-T (D406): conturi fără corespondență SAF-T, parteneri fără cod fiscal, documente nevalidate |
| `saga_list_tables` / `saga_describe_table` | Structura bazei de date, fără date |
| `saga_query` | Un `SELECT` propriu, doar citire, cu limită de rânduri |

Exemple de întrebări care funcționează bine:

- „Arată balanța pe martie 2026 la nivel sintetic. Este echilibrată?”
- „Care clienți au facturi restante de peste 60 de zile?”
- „De ce furnizorul F012 are în 401 alt sold decât totalul facturilor neachitate?”
- „Ce stoc are gestiunea G1 la 30 iunie și ce mișcări a avut articolul ART01 anul acesta?”
- „Înainte să generez D406: ce conturi nu au corespondență SAF-T?”

## Cine îl folosește și cum

Serverul rulează pe un calculator Windows care ajunge la serverul Firebird al SAGA (de obicei același
calculator pe care rulează SAGA sau orice calculator din rețeaua biroului). Utilizatorul pune întrebări în
limbaj obișnuit asistentului AI; asistentul apelează instrumentele și răspunde cu cifrele din baza SAGA. Nu se
instalează nimic în SAGA și nu se schimbă nimic în felul în care se lucrează în SAGA.

### 1. Cabinet de contabilitate cu mulți clienți într-un singur SAGA

Cazul obișnuit: o instalare SAGA, câte un folder pentru fiecare firmă client (`0001`, `0002`, …).

- **Configurare.** Enumerați firmele pe care vreți să le expuneți, cu coduri ușor de recunoscut, ca să puteți
  spune „ALFA” în loc de „0007” (SAGA ține denumirea firmei în afara bazei firmei, deci serverul cunoaște doar
  codurile pe care i le dați):

  ```json
  "SAGA_FIRMS": "ALFA=C:\\SAGA C.3.0\\0007\\cont_baza.fdb;BETA=C:\\SAGA C.3.0\\0012\\cont_baza.fdb"
  ```

  `SAGA_ROOT` expune în schimb toate folderele de firmă găsite. Folosiți
  [utilizatorul doar-citire](scripts/readonly-user.sql).
- **Lucru tipic.**
  - Verificarea de sfârșit de lună pe client: „Pentru ALFA, balanța pe mai este echilibrată? Ce conturi 4xx au
    sold pe partea greșită?”
  - Urmărirea încasărilor: „Listează clienții BETA cu facturi restante de peste 30 de zile, cu sumele și un text
    de reamintire pe care să-l pot trimite.”
  - Reconcilieri: „De ce soldul furnizorului F012 în 401 diferă de facturile lui neachitate?” (răspunsul arată de
    obicei plăți nealocate pe facturi sau compensări).
  - Înainte de depunere: „Fă verificarea SAF-T pentru ALFA pe trimestrul II” sau „Arată conturile de TVA pe iunie
    alături de vânzările și cumpărările pe cote”, înainte de a întocmi D300 în SAGA.
- **Protecția datelor.** Datele clienților ajung la furnizorul de AI pe care îl folosiți: prevedeți acest lucru
  în contractele cu clienții și în acordul de prelucrare a datelor cu furnizorul (vezi
  [Protecția datelor](#protecția-datelor-gdpr)).

### 2. O firmă care își ține singură contabilitatea în SAGA

Un contabil intern sau un manager care nu lucrează în SAGA, dar vrea răspunsuri din el.

- **Configurare.** Instalați pe calculatorul contabilului sau pe al managerului, dacă acesta ajunge la serverul
  Firebird al SAGA (vezi scenariul 3). Unui manager dați-i doar utilizatorul doar-citire, niciodată `SYSDBA`, și
  nu activați scrierea.
- **Întrebări tipice.** „Cât ne datorează clienții azi și cine întârzie?”, „Cât avem de plătit furnizorilor luna
  aceasta?”, „Câți bani sunt în casă și în fiecare cont bancar?”, „Ce stoc are gestiunea G1 și ce articole nu
  s-au mișcat anul acesta?”, „Arată-mi factura 1234 cu liniile și plățile ei.”
- **De reținut.** Cifrele sunt cele înregistrate în SAGA până la ultima operație; documentele nevalidate și
  închiderea de lună (de exemplu costul mărfurilor vândute) nu sunt încă în jurnal. Asistentul spune acest lucru
  când contează.

### 3. SAGA pe un server în rețeaua biroului

Serverul Firebird al SAGA rulează pe un calculator (serverul); SAGA și acest instrument rulează pe altele.

- Pe calculatorul cu acest instrument setați `SAGA_FB_HOST` la numele sau IP-ul serverului și dați calea
  fiecărei baze **așa cum o vede serverul**, prin `SAGA_DB` sau `SAGA_FIRMS` (`SAGA_ROOT` funcționează doar dacă
  folderul este accesibil de pe acest calculator, de exemplu ca folder partajat).
- Firewall-ul serverului trebuie să permită portul Firebird (de obicei 3050) doar din rețeaua biroului. Nu
  expuneți niciodată portul Firebird pe internet. Criptarea conexiunii este activă implicit.
- Rulați `node dist\index.js --check` pe calculatorul client ca să confirmați că ajunge la fiecare firmă.

### 4. O listă de verificare lunară cu asistentul

Puneți întrebările în ordine, firmă cu firmă, după ce documentele lunii sunt introduse:

1. „Informații despre ALFA: care este ultima lună închisă?”
2. „Balanța pe luna aceasta la nivel sintetic: este echilibrată? Au rămas solduri în clasele 6/7 după închidere?”
3. „Clienții și furnizorii la care facturile neachitate nu se potrivesc cu soldul din contabilitate.”
4. „Soldurile de casă și bancă la sfârșitul lunii; a fost vreun cont de casă pe minus în vreo zi?”
5. „Situația TVA pe lună.”
6. „Verificarea SAF-T pe lună: conturi fără corespondență, parteneri fără cod fiscal, documente nevalidate.”

Asistentul doar citește. Ce găsește corectați în SAGA.

### 5. Introducerea documentelor (experimental, doar pentru contabili)

Cu scrierea activată (vezi [Instrumente experimentale de scriere](#instrumente-experimentale-de-scriere)) un
contabil poate cere asistentului să introducă, de exemplu, facturile de intrare dintr-o listă sau din
documentele arătate asistentului: acesta pregătește fiecare factură ca simulare, arată înregistrările contabile
pe care le-ar face SAGA și salvează doar după confirmarea dumneavoastră, cu SAGA închis și după backup.
Recomandări:

- creați mai întâi furnizorii, clienții, articolele sau conturile bancare care lipsesc, cu instrumentele
  `saga_create_*` (asistentul verifică dublurile după denumire și cod fiscal);
- încercați mai întâi pe o **copie** a firmei (restaurați un backup SAGA într-un folder separat și indicați-l în
  `SAGA_DB`);
- activați scrierea într-o intrare separată de server MCP (de exemplu `saga-write`), pe care o porniți doar când
  aveți nevoie;
- verificați în SAGA fiecare document salvat.

### Ce clienți AI

Funcționează orice client MCP care poate porni un server local stdio: Claude Desktop (instalarea mai jos),
Claude Code și alți asistenți și editoare cu suport MCP. Configurarea este aceeași: comanda `node`, ca argument
calea către `dist/index.js` și variabilele de mai jos.

## Modelul de siguranță

- **Implicit doar citire.** Fără comutatorul de scriere, serverul nici nu înregistrează instrumentele de scriere.
  Fiecare citire rulează într-o tranzacție Firebird `READ ONLY`; Firebird însuși respinge orice modificare în ea.
- **`saga_query` este verificat de două ori:** se acceptă o singură instrucțiune `SELECT`/`WITH` (fără `EXECUTE`,
  `INSERT`, `UPDATE`, generatoare, `EXECUTE BLOCK`…) și oricum rulează într-o tranzacție doar-citire.
- **Limită de rânduri.** Rezultatele sunt limitate (implicit 500 de rânduri, `SAGA_MAX_ROWS`, maximum 5000) și
  paginate.
- **SAGA poate rămâne deschis în timpul citirii.** Firebird oferă fiecărui cititor o imagine consistentă, fără să
  blocheze utilizatorii SAGA. (La scriere este altfel, vezi mai jos.)
- **Utilizator opțional doar-citire.** Pentru siguranță suplimentară vă puteți conecta cu un utilizator Firebird
  care are doar drept de `SELECT` și nu are acces la tabelele de salarii: vezi
  [`scripts/readonly-user.sql`](scripts/readonly-user.sql). Cu acest utilizator nici o eroare din program nu
  poate modifica date.
- **Parole.** Parola se citește doar din variabilele de mediu. Nu apare niciodată în jurnale sau în rezultatele
  instrumentelor; mesajele de eroare o maschează.

## Protecția datelor (GDPR)

**Tot ce returnează un instrument este trimis modelului AI folosit de clientul MCP** (pentru Claude Desktop:
API-ul Anthropic, în condițiile contului dumneavoastră). Datele contabile conțin date personale: numele
clienților și furnizorilor persoane fizice (PFA, persoane fizice), uneori coduri numerice personale (CNP), iar în
modulul de salarii din SAGA, salarii și date despre angajați. Înainte de a conecta baza unei firme:

- asigurați-vă că aveți dreptul să prelucrați astfel datele firmei (de regulă sunteți operator sau persoană
  împuternicită pentru clienții dumneavoastră; verificați contractele și condițiile de prelucrare a datelor ale
  furnizorului de AI);
- preferați un furnizor și un abonament cu condiții potrivite pentru uz profesional (fără antrenare pe datele
  dumneavoastră, cu acord de prelucrare a datelor);
- informați-vă clienții, dacă o cer condițiile contractuale.

Ce face serverul ca să limiteze expunerea:

- **Mascarea CNP.** Valorile care trec verificarea cifrei de control CNP sunt mascate (`1**********06`) în
  toate rezultatele, inclusiv în `saga_query`. Dezactivați doar dacă este cu adevărat nevoie:
  `SAGA_SHOW_PERSONAL_IDS=1`.
- **Salariile sunt blocate.** Tabelele de salarii (`SALARIATI`, `CALCULE`, `CONCEDII`, `REVISAL_IST`, …) nu pot
  fi citite prin `saga_query` decât cu `SAGA_ALLOW_PAYROLL=1`. Niciun instrument dedicat nu le citește.
- **Doar local.** Serverul comunică doar cu serverul Firebird și cu clientul MCP de pe același calculator
  (stdio). Nu face alte conexiuni de rețea și nu trimite telemetrie.

## Instalare pe Windows, alături de SAGA

**Cel mai simplu: extensia pentru Claude Desktop.** Descărcați `saga-mcp-<versiune>.mcpb` din [Releases](https://github.com/klove-app/saga-mcp/releases/latest) și dați dublu clic pe el, completați folderul
SAGA și parola Firebird, gata; Claude Desktop are propriul Node.js. Vedeți [ghidul](docs/GHID.md). Fișierul se
construiește cu `npm install && npm run build:mcpb` (→ `build/saga-mcp-<versiune>.mcpb`).

Instalarea manuală de mai jos e pentru alți clienți MCP sau dacă preferați să-l rulați singur.

Aveți nevoie de: SAGA C. 3.0 (cu serverul său Firebird 3, serviciul Windows `Firebird30_Saga` sau similar),
[Node.js](https://nodejs.org) 20 sau mai nou (programul de instalare LTS este potrivit) și un client MCP, de
exemplu [Claude Desktop](https://claude.ai/download).

### 1. Instalare

Deschideți **Command Prompt** (sau PowerShell) și rulați:

```bat
cd %USERPROFILE%
git clone https://github.com/klove-app/saga-mcp.git
cd saga-mcp
npm install
npm run build
```

(Fără git: descărcați depozitul ca ZIP, dezarhivați-l în `C:\Users\<utilizator>\saga-mcp` și rulați ultimele
trei comenzi în acel folder.)

**Sau din npm, fără git și fără build:** pachetul se numește [`saga-c-mcp`](https://www.npmjs.com/package/saga-c-mcp).
Peste tot unde ghidul scrie `node dist\index.js`, folosiți `npx -y saga-c-mcp` (de ex. `npx -y saga-c-mcp --check`),
iar în configurația Claude Desktop de mai jos puneți `"command": "npx", "args": ["-y", "saga-c-mcp"]`.

### 2. Găsiți baza firmei și parola Firebird

- **Baza de date:** fiecare firmă este un folder în folderul SAGA, de exemplu `C:\SAGA C.3.0\0001\`, care conține
  `cont_baza.fdb`. Numărul folderului este numărul firmei din SAGA.
- **Parola:** parola utilizatorului Firebird `SYSDBA`, stabilită la instalarea Firebird pentru SAGA. Valoarea
  implicită din fabrică a Firebird este `masterkey`; dacă a fost schimbată, întrebați persoana care a instalat
  SAGA. Nu o publicați nicăieri.
- **Portul:** de obicei `3050`. Dacă pe calculator sunt mai multe instalări Firebird, verificați
  `RemoteServicePort` în `firebird.conf` din folderul Firebird folosit de SAGA.
- **Instalări în rețea:** dacă baza SAGA se află pe alt calculator, setați `SAGA_FB_HOST` la acel calculator și
  dați calea **așa cum o vede acel calculator** (de exemplu `D:\SAGA C.3.0\0001\cont_baza.fdb`), nu o unitate
  mapată.

### 3. Verificați conexiunea

În același Command Prompt:

```bat
set SAGA_FB_PASSWORD=parola-dumneavoastra
set SAGA_ROOT=C:\SAGA C.3.0
node dist\index.js --check
```

Ar trebui să vedeți câte o linie `OK` pentru fiecare firmă, de exemplu
`OK   0001  C:\SAGA C.3.0\0001\cont_baza.fdb  (Firebird 3.0.x, 12345 ledger rows)`.
O linie `FAIL` spune ce nu este în regulă (serviciu oprit, parolă greșită, cale greșită…).

### 4. Adăugați-l în Claude Desktop

Deschideți Claude Desktop → Settings → Developer → *Edit Config*, care deschide
`%APPDATA%\Claude\claude_desktop_config.json`, și adăugați (atenție la backslash-urile dublate în JSON):

```json
{
  "mcpServers": {
    "saga": {
      "command": "node",
      "args": ["C:\\Users\\utilizator\\saga-mcp\\dist\\index.js"],
      "env": {
        "SAGA_FB_PASSWORD": "parola-dumneavoastra",
        "SAGA_ROOT": "C:\\SAGA C.3.0"
      }
    }
  }
}
```

Reporniți Claude Desktop. Instrumentele SAGA apar în meniul de instrumente; întrebați „Ce firme SAGA vezi?”.

Pentru o singură firmă folosiți `"SAGA_DB": "C:\\SAGA C.3.0\\0001\\cont_baza.fdb"` în loc de `SAGA_ROOT`.
Pentru o listă aleasă: `"SAGA_FIRMS": "0001=C:\\SAGA C.3.0\\0001\\cont_baza.fdb;0007=C:\\SAGA C.3.0\\0007\\cont_baza.fdb"`.

Fișierul de configurare conține parola în clar: păstrați-l pe un calculator folosit doar de dumneavoastră sau
folosiți utilizatorul doar-citire din [`scripts/readonly-user.sql`](scripts/readonly-user.sql), cu propria parolă.

## Variabile de configurare

| Variabilă | Implicit | Semnificație |
|---|---|---|
| `SAGA_FB_PASSWORD` (sau `ISC_PASSWORD`) | — | Parola Firebird (obligatorie) |
| `SAGA_FB_USER` | `SYSDBA` | Utilizatorul Firebird |
| `SAGA_FB_HOST` / `SAGA_FB_PORT` | `127.0.0.1` / `3050` | Serverul Firebird |
| `SAGA_DB` | — | O singură bază de firmă (calea așa cum o vede serverul) |
| `SAGA_FIRMS` | — | Mai multe firme: `COD=CALE;COD=CALE` |
| `SAGA_ROOT` | — | Folderul SAGA în care se caută `*/cont_baza.fdb` (trebuie să fie accesibil de pe acest calculator) |
| `SAGA_DEFAULT_FIRM` | prima firmă | Firma folosită când un apel nu specifică alta |
| `SAGA_MAX_ROWS` | `500` | Limita de rânduri pe apel (maximum 5000) |
| `SAGA_SHOW_PERSONAL_IDS` | dezactivat | `1` = nu se maschează CNP-urile |
| `SAGA_ALLOW_PAYROLL` | dezactivat | `1` = permite tabelele de salarii în `saga_query` |
| `SAGA_FB_WIRECRYPT` | activat | `0` = dezactivează criptarea conexiunii Firebird |
| `SAGA_FB_CONNECT_TIMEOUT_MS` | `10000` | Timpul maxim de conectare |
| `SAGA_MCP_ENABLE_WRITES` sau `--enable-writes` | dezactivat | Activează instrumentele experimentale de scriere |
| `SAGA_BACKUP_DIR` | folderul firmei | Unde se scriu backup-urile dinaintea scrierii (un folder pe serverul bazei de date) |

`node dist/index.js --help` afișează aceeași listă.

## Instrumente experimentale de scriere

> **EXPERIMENTAL — citiți toată secțiunea înainte de activare.** Scrierea în baza de date a altui program este
> riscantă. SAGA Software nu documentează și nu sprijină scrierea de către terți; o actualizare SAGA poate
> schimba baza de date în moduri pe care acest instrument nu le cunoaște. Răspundeți pentru fiecare document
> salvat și pentru verificarea lui în SAGA. Păstrați backup-urile obișnuite.

Se activează doar cu `SAGA_MCP_ENABLE_WRITES=1` (sau argumentul `--enable-writes`). Apar atunci instrumentele:

| Instrument | Ce face |
|---|---|
| `saga_create_partner` | Creează un furnizor sau client cu procedura **proprie SAGA** `INSERTFC`: SAGA alege codul următor și creează contul analitic (`401.00123`, `4111.00123`). Refuză dacă există aceeași denumire sau același cod fiscal |
| `saga_create_account` | Creează un cont analitic sub un cont sintetic existent (de exemplu `5121.2` pentru un cont bancar nou) cu procedura **proprie SAGA** `INSSIN` |
| `saga_create_article` | Adaugă un articol (produs sau serviciu) cu denumire, unitate de măsură, cotă TVA și tip; codul vine din `MAXCOD` al SAGA |
| `saga_create_warehouse` | Adaugă o gestiune; codul din `MAXCOD` al SAGA, metoda de evaluare din setările firmei |
| `saga_create_purchase_invoice` | Introduce o factură de intrare (antet + linii) și o validează cu procedura **proprie SAGA** (`INTRARI_VALID`, sau `INTRARI_V_VALID` pentru o factură în valută); suportă taxarea inversă și furnizorii cu TVA la încasare |
| `saga_create_sales_invoice` | Introduce o factură de ieșire și o validează cu procedura **proprie SAGA** (`IESIRI_VALID`, sau `IESIRI_V_VALID` în valută); suportă taxarea inversă (linii cu TVA 0%) |
| `saga_record_payment` | Înregistrează o plată către furnizor sau o încasare de la client (casă 531x sau bancă 512x, inclusiv conturile în valută 5124 / 5314) pe facturile validate ale unui partener; la facturile de intrare cu TVA la încasare trece și cota de TVA plătită din 4428 în 4426, ca SAGA; la facturile în valută suma se dă în valuta facturii |
| `saga_backup` | Face un backup Firebird complet (`.fbk`) al bazei firmei |

**Valută.** Dați `currency` (de ex. `EUR`) și `exchange_rate` (lei pentru o unitate, de ex. cursul BNR `4.9871`)
și introduceți prețurile în valută. SAGA ține aceste facturi în tabele proprii (intrări în `INTRD`, ieșiri în
`EXPORT`); instrumentul le completează cum o face programul SAGA (valoarea în lei pe linie =
cantitate × `ROUND(preț × curs, 4)` la intrări, `ROUND(valoare × curs, 2)` la ieșiri; TVA la intrări =
`ROUND(valoare în valută × cota TVA × curs, 2)`) și le validează cu procedura proprie SAGA. Cursul **se dă la apel**
(SAGA nu are un tabel de cursuri zilnice, doar cursuri anuale în `CURSURI_T`); folosiți cursul BNR din data
documentului.

Plata unei astfel de facturi se dă în valută și stinge factura **la cursul facturii**, așa că furnizorul sau clientul
se închide la zero și în valută, și în lei. Dați `payment_rate` (cursul din ziua plății) și diferența se înregistrează
cum o face programul SAGA: o notă separată cu același număr de document, contul de trezorerie pe `6651` (pierdere)
sau `7651` (câștig), conturile setate în `C_CONF` din SAGA. Exemplu: 81,50 EUR facturați la 5,10 și încasați la 5,20 →
`5124 = 4111` 415,65 și `5124 = 7651` 8,15. Toate facturile dintr-o plată trebuie să aibă aceeași valută și același
curs. **Nu intră aici:** reevaluarea soldurilor în valută la sfârșitul lunii (facturi neachitate, conturi bancare în
valută, împrumuturi); o face închiderea de lună din SAGA.

Cum se face o salvare:

1. **Simulare implicită.** Fiecare instrument de scriere execută întreaga operație, inclusiv procedura de
   validare a SAGA, într-o tranzacție care se anulează, și arată ce s-ar salva: documentul, înregistrările
   contabile pe care le-ar face SAGA și orice mesaj al SAGA. Nu se salvează nimic. Asistentul are instrucțiuni
   să vă arate această previzualizare și să salveze doar după confirmarea dumneavoastră.
2. **Decid verificările SAGA.** Perioadele închise, stocul negativ și alte reguli sunt verificate de procedurile
   SAGA. Dacă SAGA refuză (de exemplu *„Data documentului este precedenta ultimei inchideri contabile.”*), nu se
   salvează nimic. Dacă SAGA acceptă cu un **avertisment** (de exemplu stocul devine negativ), rezultatul este
   `needs_confirmation`, iar salvarea cere `accept_saga_warnings: true`.
3. **Nu cu SAGA deschis.** Dacă un alt program este conectat la baza firmei, salvarea este refuzată (`refused`),
   cu excepția cazului în care se dă `allow_while_saga_open: true`. Închideți mai întâi SAGA pe toate
   calculatoarele.
4. **Întâi backup.** Înainte de salvarea reală se scrie un backup complet lângă baza de date
   (`cont_baza-saga-mcp-AAAALLZZ-HHMMSS.fbk` sau în `SAGA_BACKUP_DIR`). Dacă backup-ul eșuează, nu se salvează
   nimic. Rezultatul indică fișierul de backup. Restaurați cu `gbak -c` (sau cu restaurarea din SAGA), dacă e
   nevoie.
5. **O singură tranzacție.** Documentul, liniile și validarea lui se salvează împreună sau deloc.
6. **Logica SAGA oriunde SAGA o are.** Partenerii, conturile analitice și validarea documentelor trec prin
   procedurile stocate ale SAGA. Articolele și gestiunile (pentru care SAGA nu are procedură) primesc un rând cu
   câmpurile completate de programul SAGA; restul rămâne la valorile implicite ale SAGA, așa că verificați-le și
   completați-le în SAGA.

Ce nu fac aceste instrumente:

- nu creează conturi sintetice (acestea vin din planul de conturi oficial livrat de SAGA);
- nu scriu direct rânduri în jurnal în afara rețetei de plată de mai sus (care reproduce exact rândurile pe care
  le creează SAGA la o plată prin casă sau bancă: o înregistrare, legăturile cu facturile, soldul neachitat
  micșorat și, la TVA la încasare, câte o înregistrare `4426 = 4428` pe factură);
- importuri în valută cu **taxe vamale, comision, accize sau transport** incluse în cost (introduceți-le în SAGA),
  reevaluarea soldurilor în valută la sfârșitul lunii (o face închiderea din SAGA) și TVA la încasare pe o factură
  în valută;
- **firme care aplică ele însele TVA la încasare** (refuzate) și facturi de ieșire cu TVA la încasare;
- serii de numerotare, transmitere e-Factura;
- costul mărfurilor vândute la facturile de ieșire: ca în SAGA, `607 = 371` se înregistrează la închiderea de
  lună în SAGA.

Efect secundar cunoscut: SAGA folosește un singur generator de identificatori (`GEN_DB`). O simulare îl
avansează, așa că pot apărea goluri în identificatori. Este inofensiv (și SAGA lasă goluri), dar se observă.

## Cum stochează SAGA datele (note)

Utile dacă scrieți propriile interogări `saga_query`. Observate în baze SAGA C. 3.0 (Firebird 3, `WIN1252`):

- **Jurnal:** tabela `REGISTRU` (`DATA`, `CONT_D`, `CONT_C`, `SUMA`, `EXPLICATIE`, `NDP`, `FEL_D` = tipul).
  **Notele contabile compuse** („% = 401” sau „401 = %”) sunt stocate ca un rând de antet al cărui cont
  corespondent este contul-substituent `%`, plus rânduri de detaliu cu o parte goală. Pentru rulajele debitoare
  sau creditoare, o parte se numără doar dacă nu este goală și nu este `%`; astfel fiecare notă și fiecare
  perioadă sunt echilibrate.
- **Planul de conturi:** `CONTURI`, cu soldurile inițiale (`DEB_INIT`/`CRED_INIT`) și soldurile preluate din anii
  anteriori (`DEB_PREC`/`CRED_PREC`). Conturile analitice se scriu cu punct: `401.00012`.
- **Parteneri:** `FURNIZORI` / `CLIENTI`; contul analitic al partenerului este în `ANALITIC`.
- **Documente:** `INTRARI`/`INTR_DET` (intrări), `IESIRI`/`IES_DET` (ieșiri); `NEACHITAT` este suma neachitată;
  `VALIDAT` = validat. Plățile se leagă de facturi prin `NOTE_FACTURI`. `NR_NIR` este un număr curent dat de
  `MAXCOD` din SAGA; `TIP_O` este `001` la facturile de intrare și `007` la cele de ieșire.
- **Valută:** `INTRD`/`INTRD_DET` (intrări; neachitatul în valută în `NEACHITAT_VAL`) și `EXPORT`/`EXPORT_DET`
  (ieșiri; `NEACHITAT` este în valută). Legăturile plăților sunt în `NOTE_FACTURI_VAL` (sume în valută); funcția
  SAGA `REACTNEACHITATVAL` recalculează neachitatul. Rândurile din jurnal au `COD_VALUTA`, `CURS` și `SUMA_VAL`.
  `CONTURI.COD_VALUTA` rămâne gol chiar și la 5124, așa că conturile de trezorerie în valută se recunosc după
  număr (5124, 5314). Plata se înregistrează la cursul facturii; diferența de curs este o notă separată de un rând
  (`Dif. curs …`, același `NDP`) între contul de trezorerie și `C_CONF.CHELTDC` / `VENDC`.
- **Stocuri:** `MISCARI` (+ intrări, − ieșiri). Ieșirile nu au preț (`PRET = 0`); costul se stabilește la
  sfârșitul lunii, de aceea serverul evaluează stocul la prețul mediu ponderat de intrare și îl marchează ca
  *estimare*.
- **Închidere:** `SOCIET.DATA_INCH` este ultima dată închisă.
- **Conturi implicite:** `C_CONF` (furnizori `FUR`, clienți `CLI`, conturi de TVA `TVADE` = 4426, `TVACO` = 4427,
  `TVANEP` = 4428 pentru intrările cu TVA la încasare, …).
- **TVA la încasare:** o factură cu `TVAI = 1` înregistrează TVA în 4428; fiecare plată adaugă o înregistrare
  `4426 = 4428` pentru cota de TVA plătită (`NOTE_FACTURI.TVAINC`).
- Coloanele text sunt completate cu spații la dreapta; `=` le ignoră, `LIKE` nu (folosiți `TRIM`).

## Dezvoltare și teste

```sh
npm install
npm run build        # TypeScript → dist/
npm run test:unit    # nu necesită bază de date
```

Testele de integrare rulează pe o bază de date **sintetică** cu structura SAGA (o firmă fictivă, parteneri
inventați, coduri personale false), pe care testele o creează de la zero din
[`fixtures/synthetic-schema.sql`](fixtures/synthetic-schema.sql). Schema este un subset scris de mână al
tabelelor și coloanelor folosite de server; procedurile ei (`INTRARI_VALID`, `IESIRI_VALID`, `INTRARI_V_VALID`,
`IESIRI_V_VALID`, `REACTNEACHITATVAL`, `INSERTFC`, `INSSIN`, `MAXCOD`) sunt înlocuitori simplificați scriși pentru teste, nu procedurile SAGA. Aveți nevoie de un
server Firebird 3 pe care să puteți crea baze de date:

```sh
export SAGA_TEST_FB_PASSWORD=...                 # parola SYSDBA a serverului de test
export SAGA_TEST_DB=/cale/pe/server/synthetic.fdb  # va fi ȘTEARSĂ și recreată
npm test                # unitare + integrare (integrarea se sare fără aceste variabile)
npm run fixture:create  # opțional: creează firma sintetică, pentru explorare cu --check sau un client MCP
```

Opțional: `SAGA_TEST_FB_HOST`, `SAGA_TEST_FB_PORT`, `SAGA_TEST_FB_USER`. Nu indicați niciodată în
`SAGA_TEST_DB` o bază reală de firmă.

Contribuții: problemele (issues) și pull request-urile sunt binevenite. Nu atașați niciodată la o problemă baze
de date SAGA reale, backup-uri sau capturi de ecran cu date reale; reproduceți problema pe baza sintetică.

## Licență și garanție

Licențiat sub [Apache License 2.0](LICENSE). Vezi [NOTICE](NOTICE).

Acest software este oferit **„CA ATARE” („AS IS”), fără garanții sau condiții de niciun fel**. Nu constituie
consultanță contabilă, fiscală sau juridică. Autorii nu răspund pentru nicio pierdere de date, înregistrări
greșite, penalități sau alte prejudicii rezultate din utilizarea lui, în special din instrumentele experimentale
de scriere. Verificați întotdeauna rezultatele în SAGA și păstrați backup-uri.
