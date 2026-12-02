# Ghid de utilizare: SAGA în Claude, pas cu pas

Pentru contabili și antreprenori care lucrează în SAGA C. și vor să întrebe un asistent AI despre firmele lor.
Nu e nevoie de cunoștințe tehnice. [English version](GUIDE.md) · [Video demo, 73 s](media/saga-mcp-demo.mp4)

## Ce face

După instalare, îl întrebați pe Claude în cuvinte simple, de exemplu *„Ce facturi de la furnizori sunt restante?”*,
iar el citește direct din baza SAGA de pe calculatorul dvs. și răspunde cu cifrele de acolo.

- **Implicit doar citește.** Nu modifică nimic în SAGA.
- Scrierea (parteneri, facturi, plăți) există, dar e **experimentală** și trebuie pornită de dvs. (vezi pasul 5).
- Nu este un produs SAGA Software și nu e oferit de aceasta.

## De ce aveți nevoie

- Calculatorul cu Windows pe care rulează SAGA C. 3.0 (sau un calculator din aceeași rețea cu serverul SAGA).
- [Claude Desktop](https://claude.ai/download), cu contul dvs. Claude.
- Parola Firebird a bazei SAGA (vezi pasul 2). Dacă nu o știți, o știe cine a instalat SAGA.

## 1. Instalați extensia

1. Descărcați fișierul **`saga-mcp-<versiune>.mcpb`** din [Releases](https://github.com/klove-app/saga-mcp/releases/latest).
2. Faceți dublu clic pe el; se deschide Claude Desktop cu fereastra de instalare.
   Dacă nu se deschide: Claude Desktop → **Settings → Extensions**, apoi trageți fișierul în fereastră.
3. Apăsați **Install**.

Nu trebuie instalat nimic altceva: Claude Desktop are deja tot ce îi trebuie extensiei.

## 2. Completați setările

Claude Desktop afișează un formular:

| Câmp | Ce scrieți |
|---|---|
| **Folderul SAGA** | Folderul în care e instalat SAGA, de obicei `C:\SAGA C.3.0`. În el e câte un subfolder pentru fiecare firmă (`0001`, `0002`, …). |
| **Parola Firebird** | Parola setată la instalarea SAGA. Dacă nu a fost schimbată niciodată, este `masterkey`. |
| Utilizator Firebird | Lăsați `SYSDBA`. |
| Calculatorul cu baza SAGA | Lăsați `127.0.0.1` dacă SAGA e pe acest calculator. Dacă SAGA lucrează în rețea, scrieți numele sau IP-ul serverului. |
| Port Firebird | Lăsați `3050`. |
| Permite scrierea | Lăsați **oprit** la început. |

Apăsați **Save**, apoi porniți extensia (comutatorul **Enabled**). Doar salvarea nu pornește nimic: până nu e
pornit **Enabled**, Claude nu vede SAGA.

## 3. Verificați

Într-o conversație nouă scrieți:

> Ce firme SAGA vezi?

Claude trebuie să enumere firmele (după numărul folderului) și să poată spune pentru fiecare, de exemplu, până
când e închisă luna. Dacă apare o eroare, vedeți [Probleme frecvente](#probleme-frecvente).

## 4. Ce puteți întreba

Spuneți și firma, dacă aveți mai multe (*„la firma 0002 …”*).

**Situații și solduri**
- *Fă-mi balanța de verificare pe martie.*
- *Cât e în casă și în bancă azi?*
- *Arată-mi fișa contului 401 pe trimestrul 1.*

**Parteneri și facturi**
- *Ce facturi de la furnizori sunt restante și de câte zile?*
- *Cât ne datorează Delta Retail SRL și se potrivește cu soldul din contabilitate?*
- *Arată-mi factura de vânzare 125 cu liniile și plățile ei.*

**TVA și declarații**
- *În ce stare e decontul de TVA pe noiembrie?*
- *Ce lipsește ca să pot genera D406 (SAF-T) pe octombrie?*

**Stocuri**
- *Ce stoc am în gestiunea principală și cât valorează aproximativ?*

**Valută**
- *Ce facturi în EUR sunt neachitate?*

Claude vă arată și ce instrumente a folosit. Cifrele vin direct din baza SAGA. Pentru declarații, verificați
totuși rezultatul în SAGA înainte de depunere.

## 5. Scrierea (opțional, experimental)

Dacă vreți ca Claude să și introducă documente: **Settings → Extensions → SAGA → Permite scrierea**.

Puteți cere, de exemplu:
- *Creează furnizorul Furnizor Test SRL, CUI RO12345678.*
- *Introdu factura de achiziție FT-101 de la Furnizor Test SRL: servicii 1.000 lei + TVA 21%, cu TVA la încasare.*
- *Am plătit azi din bancă factura FT-101.*
- *Facturează Nordic Parts AB 800 EUR, curs BNR 4,9871, taxare inversă.* / *Am încasat 800 EUR la cursul 5,0123.*

Cum lucrează, ca să nu greșească nimic:
1. **Întâi previzualizare.** Claude vă arată exact ce înregistrări ar face SAGA. Nu se salvează nimic.
2. **Salvează doar după ce confirmați** („Da, salvează”).
3. **Închideți SAGA pe toate calculatoarele înainte de salvare.** Dacă SAGA e deschis pe firmă, salvarea e refuzată.
4. **Backup automat.** Înainte de fiecare salvare se face un backup complet al bazei (`.fbk`), lângă baza firmei.
5. **Regulile SAGA rămân valabile.** Lunile închise, stocul negativ și celelalte verificări le face SAGA însuși,
   prin procedurile lui.

Ce **nu** face: nu închide luna, nu calculează diferențele de curs de la sfârșitul lunii, nu trimite e-Factura și
nu face salarii. Acestea rămân în SAGA.

## Siguranță și date

- **Datele firmei ajung la asistentul AI.** Ce citește Claude din SAGA (nume de parteneri, sume) este trimis
  serviciului Claude ca să vă poată răspunde. Folosiți-l pentru firmele pentru care aveți acest drept și citiți
  secțiunea GDPR din [README](../README.ro.md#protecția-datelor-gdpr).
- **Salariile sunt ascunse implicit**, iar CNP-urile sunt mascate.
- **Parola** se păstrează în setările extensiei, ca secret. Pentru și mai multă siguranță, cine administrează SAGA
  poate crea un utilizator Firebird doar pentru citire ([`scripts/readonly-user.sql`](../scripts/readonly-user.sql))
  și îl puteți trece în câmpul *Utilizator Firebird*.
- Oprirea extensiei (comutatorul Enabled) taie imediat accesul.

## Probleme frecvente

| Mesaj sau situație | Ce înseamnă și ce faceți |
|---|---|
| *connection refused* / *service not running* | Serviciul Firebird al SAGA nu pornește. Deschideți SAGA o dată sau porniți serviciul `Firebird…` din *Services*. |
| *user name and password are not defined* | Parola Firebird e greșită. Corectați-o în setările extensiei. |
| Claude nu vede nicio firmă | Folderul SAGA e greșit: trebuie folderul care conține subfolderele `0001`, `0002`… |
| SAGA e în rețea și nu merge | La *Calculatorul cu baza SAGA* trebuie serverul. Portul 3050 trebuie să fie deschis pe server. |
| La salvare: *Other programs are connected* | SAGA e deschis pe firmă. Închideți-l pe toate calculatoarele și cereți din nou. |
| SAGA refuză documentul (de ex. *luna e închisă*) | Este regula SAGA; nu s-a salvat nimic. |

## Alte asistente AI

- **Claude Desktop**: extensia de mai sus.
- **Alte aplicații care rulează servere MCP locale** (de ex. Codex de la OpenAI, Cursor, VS Code): se configurează
  manual, cu comanda `npx -y saga-c-mcp` (pachetul npm [`saga-c-mcp`](https://www.npmjs.com/package/saga-c-mcp)) și aceleași setări ca variabile de mediu. Vedeți
  [instalarea manuală din README](../README.ro.md#instalare-pe-windows-alături-de-saga).
- **ChatGPT pe web**: se conectează doar la servere MCP găzduite pe internet (HTTPS). saga-mcp rulează local, lângă
  baza SAGA, deci ChatGPT pe web nu îl poate folosi direct. Ar trebui un server public cu autentificare, adică baza
  contabilă expusă pe internet. Deocamdată nu oferim asta.
