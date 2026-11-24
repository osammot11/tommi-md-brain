# API HTTP v1

Tutti i percorsi dei file sono relativi alla cartella dati e usano `/` come separatore. I percorsi nascosti, `..` e i link simbolici vengono rifiutati. Le risposte JSON di errore hanno forma `{ "error": "..." }`.

Autenticazione browser: `POST /api/login` con `{ "password": "..." }` crea un cookie HttpOnly. `POST /api/logout` lo cancella. `GET /api/session` restituisce `{ "authenticated": true|false }`.

Autenticazione per client API esterni: imposta `BRAIN_API_TOKEN` (almeno 32 caratteri) e invia `Authorization: Bearer <token>`. Usa HTTPS. Non inserire il token nel codice del frontend o negli URL. Se non è configurato, il processo genera un token interno temporaneo utilizzato solo dal server MCP integrato. ChatGPT si autentica tramite OAuth, non con questo token API.

| Metodo | Endpoint | Scopo |
| --- | --- | --- |
| GET | `/api/tree` | Albero delle cartelle |
| GET | `/api/tree?files=1` | Albero delle cartelle e lista dei file per navigazione e apertura rapida |
| GET | `/api/trash` | Elementi nel cestino |
| POST | `/api/trash/restore` | Ripristina: `{ "id": "..." }` |
| GET | `/api/versions?path=Nota.md` | Versioni precedenti |
| GET | `/api/version?id=...` | Contenuto di una versione |
| POST | `/api/versions/restore` | Ripristina una versione: `{ "id": "..." }` |
| GET/POST | `/api/backups` | Elenca o crea un backup completo |
| GET/POST/DELETE | `/api/templates` | Elenca, crea o elimina modelli personali |
| GET | `/api/resolve?from=Nota.md&target=Altra` | Risolvi un collegamento interno |
| GET | `/api/links?path=Nota.md` | Collegamenti in uscita e note che citano la nota |
| GET | `/api/items?path=Cartella` | Contenuto di una cartella |
| GET | `/api/search?q=testo` | Ricerca per nome e contenuto |
| GET | `/api/file?path=Nota.md` | Contenuto e metadati di un file di testo |
| GET | `/api/file?path=Nota.md&download=1` | Download di qualsiasi file |
| GET | `/api/raw?path=Immagine.png` | Anteprima inline per immagini e PDF |
| POST | `/api/folders` | Crea cartella: `{ "path": "Cartella" }` |
| POST | `/api/files` | Crea file di testo: `{ "path": "Nota.md", "content": "..." }` |
| PUT | `/api/file` | Salva: `{ "path": "Nota.md", "content": "...", "modifiedAt": "..." }` |
| POST | `/api/upload?path=File.pdf` | Carica file binario nel corpo della richiesta |
| POST | `/api/move` | Sposta o rinomina: `{ "from": "...", "to": "..." }` |
| DELETE | `/api/items` | Sposta nel cestino file/cartella: `{ "path": "..." }` |

`PUT /api/file` restituisce HTTP 409 se `modifiedAt` non corrisponde alla versione sul disco. Creazione, caricamento e spostamento restituiscono 409 se la destinazione esiste già. L’upload è limitato a 25 MB, l’editor a 2 MB per file.

## Sincronizzazione desktop

Gli endpoint usano la stessa autenticazione API descritta sopra. L’app Mac usa il token Bearer.

| Metodo | Endpoint | Scopo |
| --- | --- | --- |
| GET | `/api/sync` | Indice con versione del protocollo, ID persistente dell’archivio e voci con tipo, percorso e SHA-256 per i file trasferibili |
| GET | `/api/sync/item?path=Nota.md` | Scarica i byte del file con `If-Match: "<sha256>"` |
| PUT | `/api/sync/item?path=Nota.md&type=file` | Scrive il corpo binario con `If-None-Match: *` per una creazione o `If-Match: "<sha256>"` per una sostituzione |
| PUT | `/api/sync/item?path=Cartella&type=folder` | Crea una cartella con `If-None-Match: *` e corpo vuoto |
| DELETE | `/api/sync/item?path=...` | Sposta un file nel cestino con `If-Match: "<sha256>"` o rimuove una cartella vuota con `If-Match: "folder"` |

Il server restituisce 409 se la revisione attesa è cambiata e 428 se manca la precondizione. Una cartella con altri elementi sul disco, inclusi eventuali file nascosti, rimane al suo posto e restituisce 409.

Il server MCP è documentato in [`mcp-chatgpt.md`](mcp-chatgpt.md). Le operazioni distruttive espongono annotazioni MCP affinché il client possa richiedere conferma; il server verifica sempre credenziali e permessi.
