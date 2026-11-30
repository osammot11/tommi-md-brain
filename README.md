# Tommi Brain

Un archivio personale self-hosted per cartelle, note Markdown e allegati. I dati sono file reali sul disco: nessun database e nessun formato proprietario.

## Funzioni già disponibili

- Navigazione tra cartelle e sottocartelle, con creazione, rinomina, spostamento ed eliminazione.
- Creazione, lettura, modifica e anteprima di note Markdown, con tabelle, checklist, immagini, link interni e barra di formattazione; modifica anche di altri file di testo comuni.
- Ricerca nei nomi e nel contenuto dei file di testo. Nella nota aperta, `⌘F` (o `Ctrl+F`) trova ed evidenzia il testo, con navigazione tra i risultati e sostituzione.
- Caricamento di allegati fino a 25 MB, download e anteprima di immagini/PDF; inserimento degli allegati direttamente nelle note.
- Cestino con ripristino, cronologia delle ultime 50 versioni per file di testo e backup giornalieri automatici con conservazione configurabile.
- Collegamenti `[[tra note]]`, collegamenti in uscita e note che citano quella aperta.
- **Grafo** mostra i collegamenti fra tutte le note. Dal menu di una nota, **Grafo della nota** mostra solo i collegamenti diretti in entrata e in uscita.
- Le note si aprono in **Modifica**, con il Markdown formattato. **Codice** apre il sorgente e **Leggi** l’anteprima. L’indice apre e riordina le sezioni. Dal menu della nota puoi estrarre una selezione o unire due note.
- Le proprietà del frontmatter YAML sono leggibili in **Leggi** e modificabili riga per riga in **Modifica**. Sono disponibili modelli predefiniti e modelli creati dalle proprie note.
- Accesso con password, cookie di sessione e token opzionale per client server-to-server.
- API HTTP separata dall’interfaccia e server MCP remoto integrato con OAuth per ChatGPT e Claude.
- Ricerca semantica e ibrida opzionale (BM25 + embedding, Reciprocal Rank Fusion) sulle cartelle abilitate, con lo strumento MCP `semantic_search` per un flusso Hybrid Agentic RAG. L’indice è un file SQLite derivato e ricostruibile; i Markdown restano la fonte di verità. Vedi la [guida alla ricerca semantica](docs/rag.md).

Per creare una sottocartella, apri la cartella padre e premi **Sottocartella**. Puoi ripetere l’operazione a qualsiasi livello; le sottocartelle appaiono anche nell’albero laterale. Il click destro su un file o una cartella apre le azioni contestuali; il pulsante accanto a **CARTELLE** chiude tutti i rami dell’albero e i triangoli aprono o chiudono i singoli rami. Su dispositivi touch puoi usare il pulsante `···` nell’elenco dei file.

Usa **Carica cartella** per importare una cartella con i suoi file e sottocartelle nella posizione corrente. Le cartelle esistenti vengono unite e i file già presenti non vengono sovrascritti. Il limite resta 25 MB per file. Il selettore del browser non include le cartelle vuote; i file e le cartelle nascosti vengono ignorati.

## Avvio locale

Richiede Node.js 22 o superiore. Installa le dipendenze con `npm ci`.

```bash
cp .env.example .env
```

Apri `.env`, imposta una password lunga e una chiave casuale di almeno 32 caratteri. Per generarne una:

```bash
openssl rand -hex 32
```

Poi avvia:

```bash
npm start
```

Apri `http://127.0.0.1:3000`. La cartella predefinita dei dati è `./data` ed è esclusa da Git.

## Installazione su VPS IONOS

Per Ubuntu 24.04, l’utente sudo `deploy`, Nginx già presente e `brain.produceavalue.com`, segui la [guida passo passo](docs/deploy-ionos.md). I file [`deploy/tommi-brain.service`](deploy/tommi-brain.service) e [`deploy/brain.nginx.conf`](deploy/brain.nginx.conf) sono predisposti per questa VPS.

Per ripristinare un backup completo, ferma il servizio, conserva una copia della cartella dati corrente, copia il contenuto della cartella di backup scelta in `BRAIN_DATA_DIR`, controlla proprietà e permessi dei file, poi riavvia il servizio. Il pannello **Backup** mostra le copie disponibili e permette di crearne una subito.

L’app web è in esecuzione sulla VPS; dopo ogni aggiornamento esegui `git pull --ff-only`, installa le dipendenze con `npm ci --omit=dev` e riavvia il servizio.

## API e integrazione MCP

L’interfaccia usa gli endpoint descritti in [`docs/api.md`](docs/api.md). Il server MCP integrato espone strumenti di lettura e modifica su `/mcp`; usa l’API HTTP locale con un token interno temporaneo. Per l’autenticazione di ChatGPT e Claude pubblica un flusso OAuth 2.1 con PKCE, che richiede la password personale di Brain. La [guida MCP per ChatGPT e Claude](docs/mcp-chatgpt.md) descrive deploy, strumenti, collegamento diretto e compatibilità del pacchetto privato. La configurazione di quest’ultimo è in [`plugin/tommi-brain`](plugin/tommi-brain).

## App desktop per macOS

Tommi Brain apre una cartella di Markdown direttamente dal disco. Puoi scegliere il vault di Obsidian e continuare a usare gli stessi file. L’editor salva automaticamente sul Mac anche senza rete. Funzionano in locale anche ricerca, anteprima, collegamenti, allegati, cestino e versioni. Il pannello **Backup** permette di creare una copia locale su richiesta.

Apri i file dall’albero o con **⌘K**, poi passa da una nota all’altra nella barra delle schede. Il pulsante in alto a sinistra richiude l’albero per lasciare più spazio alla nota.

Per compilare l’app servono Node.js 22 o superiore (il binario ufficiale per macOS), Rust stabile e gli strumenti da riga di comando di Xcode.

```bash
npm run desktop:build
```

Apri `src-tauri/target/release/bundle/macos/Tommi Brain.app` e seleziona la cartella delle note. L’app include il runtime necessario. Per lo sviluppo usa `npm run desktop:dev`.

### Collegare il cloud

1. Aggiorna il server Brain sulla VPS a una versione che contiene gli endpoint di sincronizzazione. Configura `BRAIN_API_TOKEN` in `.env` con un token di almeno 32 caratteri e riavvia il servizio.
2. Nell’app Mac apri **Sincronizzazione**, inserisci l’URL HTTPS del server (per esempio `https://brain.produceavalue.com`) e il token, quindi premi **Salva connessione**. Il token viene salvato nel Portachiavi di macOS.
3. Brain unisce i file locali e quelli del server al primo collegamento. In seguito sincronizza a ogni salvataggio e periodicamente finché l’app è in esecuzione. Quando la connessione torna disponibile, l’app riprende automaticamente.

Se lo stesso file è cambiato da entrambe le parti, il percorso originale riceve la versione cloud e la versione Mac viene salvata accanto come `(conflitto Mac …)` su entrambe le copie. Se una parte elimina un file che l’altra ha modificato, Brain conserva la versione modificata. Le cancellazioni sincronizzate mettono i file nel cestino. I nomi che differiscono solo per maiuscole o normalizzazione Unicode, oppure che identificano sia un file sia una cartella, vengono segnalati nel pannello per la risoluzione manuale.

La sincronizzazione include file e cartelle visibili fino a 25 MB per file. La cartella `.obsidian`, i metadati locali di Brain (incluse cronologia, modelli e cestino) e i link simbolici restano locali.

## Limiti attuali

- L’anteprima Markdown copre le funzioni più comuni, incluse tabelle e checklist. Diagrammi e plugin Obsidian non sono ancora supportati.
- I link a immagini incorporate funzionano per gli allegati locali; le immagini remote non vengono caricate.
- Il cestino non viene svuotato automaticamente. Le versioni sono limitate alle ultime 50 per percorso. I backup locali non sostituiscono una copia fuori dalla VPS.
- Un solo utente, una sola password. Non ci sono permessi o condivisione tra utenti.
- La ricerca `search_files` legge i file di testo sul disco; per le cartelle abilitate è disponibile l’indice semantico e full-text descritto in [docs/rag.md](docs/rag.md).

## Verifica

```bash
npm test
```
