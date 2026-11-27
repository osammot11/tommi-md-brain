# Ricerca semantica e Hybrid Agentic RAG

Tommi Brain può affiancare alla ricerca testuale esistente un indice semantico e ibrido, interrogabile dagli agenti AI con lo strumento MCP `semantic_search`. I file Markdown restano l’unica fonte di verità: l’indice è un dato derivato, si può eliminare e ricostruire in qualsiasi momento.

La funzione è **spenta per impostazione predefinita** e non invia nulla a provider esterni finché non abiliti esplicitamente una cartella e non autorizzi gli embedding a pagamento.

## Architettura

```
File Markdown (fonte di verità)
   │  scansione cartelle abilitate · mtime/dimensione · hash SHA-256
   ▼
Chunker strutturale ──► testo originale + testo arricchito (titolo, sezione)
   │
   ▼
SQLite (node:sqlite, .brain/rag/index.sqlite)
   ├─ documents   metadati, frontmatter, collegamenti, categoria, hash
   ├─ chunks      testo, gerarchia titoli, posizione, righe, token, hash
   ├─ chunks_fts  FTS5 / BM25
   ├─ embeddings  vettori L2-normalizzati, chiave (spazio, hash testo)
   └─ spend, runs, leases, skipped, query_log
   │
   ▼
Ricerca: BM25 + coseno esatto ──► Reciprocal Rank Fusion ──► dedup, contesto, limite token
   │
   ▼
/api/semantic-search ──► strumento MCP semantic_search ──► read_file / get_links
```

| File | Ruolo |
| --- | --- |
| `rag/config.js` | Variabili d’ambiente, chiavi di spazio vettoriale e di indice |
| `rag/markdown.js` | Frontmatter, titolo, collegamenti, categoria, rilevamento segreti |
| `rag/chunker.js` | Chunking consapevole della struttura Markdown |
| `rag/providers.js` | Astrazione embedding: OpenAI, Ollama, mock; retry con backoff |
| `rag/store.js` | Schema SQLite, migrazioni, registro spesa, lease |
| `rag/indexer.js` | Indicizzazione incrementale, rinomine, cancellazioni, limite di spesa |
| `rag/search.js` | Ricerca keyword/semantica/ibrida, filtri, RRF, contesto, budget token |
| `rag/service.js` | Integrazione nel server: rotte API e riconciliazione in background |
| `rag/cli.js` | Comandi di gestione (`npm run rag -- <comando>`) |
| `rag/bench.js`, `rag/bench/sabri-suby.json` | Benchmark e dataset di 34 domande |

L’app desktop non include il modulo: il server lo carica solo con `BRAIN_RAG_ENABLED=1` e fuori dalla modalità desktop.

## Decisioni tecniche e trade-off

**1. SQLite integrato in Node invece di un database vettoriale.** Node 22.13+ include `node:sqlite` con FTS5 (sulla VPS gira Node 22.22). Non serve installare né gestire servizi, e il database è un file sotto `BRAIN_DATA_DIR/.brain/rag`, nel percorso già scrivibile dal servizio systemd (`ProtectSystem=strict`). PostgreSQL, Qdrant e Redis avrebbero aggiunto centinaia di MB di RAM e un servizio da mantenere, senza un beneficio misurabile su questa scala. Il modulo è segnalato da Node come sperimentale; i comandi CLI usano `--disable-warning=ExperimentalWarning`.

**2. Ricerca esatta per similarità, senza sqlite-vec.** Sabri Suby genera 2.018 frammenti: 2.018 × 1.536 float32 sono circa 12 MB. Il prodotto scalare su tutti i vettori richiede pochi millisecondi in JavaScript e dà risultati esatti, quindi senza perdita di recall. Non serve un’estensione nativa da compilare o caricare. La matrice dell’indice attivo resta in memoria e si ricarica solo quando cambia il contatore di generazione. Oltre circa 50.000 frammenti conviene valutare sqlite-vec (`vec0`) o un indice ANN; lo schema non cambia, perché i vettori sono già BLOB normalizzati.

**3. Indicizzazione in un processo figlio.** Il tokenizer (`js-tiktoken`, cl100k_base, coerente con `text-embedding-3-small`) occupa circa 100 MB. Il server non lo carica mai: dopo ogni scrittura (interfaccia, MCP, sincronizzazione desktop) e periodicamente avvia `rag/cli.js update` in un processo separato, che libera la memoria quando finisce. Così le richieste di Brain non vengono mai bloccate e la scrittura non passa dalla coda `exclusive()`.

**4. Chunking strutturale (parametri da rivedere dopo il benchmark semantico).** Il corpo viene diviso in blocchi Markdown (titoli, paragrafi, liste, tabelle, codice, citazioni), ognuno con la propria gerarchia di titoli. Un nuovo titolo chiude il frammento quando questo ha già almeno il 25% del target, quindi le sezioni brevi e coerenti restano unite. I documenti entro 1,25× il target restano interi. L’overlap (15%) si applica solo ai tagli per dimensione dentro una sezione, perché un cambio di sezione è già un confine concettuale. I blocchi troppo grandi si dividono per righe di tabella (ripetendo l’intestazione), voci di lista, righe di codice (chiudendo il blocco) e frasi. Su Sabri Suby il risultato è una media di 262 token per frammento (p50 217, p90 478, massimo 656): circa metà del target di 512, perché le note sono molto strutturate e i titoli chiudono i frammenti. Per lo stesso motivo l’overlap effettivo è molto inferiore al 15% nominale. Sono scelte da confermare con il benchmark semantico: alzando `BRAIN_RAG_CHUNK_MIN_TOKENS` (per esempio a 300) si ottengono frammenti più grandi e meno numerosi. La cache degli embedding si basa sul testo, quindi a ogni modifica dei parametri si pagano solo i frammenti che cambiano.

**5. Testo arricchito senza percorso.** L’embedding usa `Title: … / Section: … / testo`. Il percorso resta nei metadati: una rinomina o uno spostamento non cambia il testo, quindi non costa nuovi embedding. Testo originale e testo arricchito sono salvati separatamente.

**6. Indici e spazi vettoriali separati.** Lo *spazio* è `provider:modello:dimensioni:l2`. L’*indice* aggiunge l’hash della configurazione di chunking e del modello di testo arricchito. La cache degli embedding è condivisa per spazio e per hash del testo, quindi cambiare solo i parametri di chunking riusa i vettori già pagati. La ricerca usa sempre provider e modello registrati nell’indice attivo, non quelli configurati, e scarta i vettori di dimensioni diverse. Vettori di modelli diversi non vengono mai confrontati.

**7. RRF pesata invece della somma dei punteggi.** BM25 e coseno hanno scale incompatibili. RRF combina le classifiche: `peso_semantico/(60 + posizione) + peso_keyword/(60 + posizione)`. Sul benchmark Sabri Suby ogni peso keyword maggiore di zero peggiora i risultati: con k = 60 le posizioni semantiche hanno punteggi molto vicini, e anche un rinforzo di 0,1 le rimescola (MRR da 0,70 a 0,61). Il peso keyword predefinito è quindi **0**. La classifica segue la parte semantica e BM25 resta come ripiego automatico quando gli embedding non sono disponibili (chiave assente, limite di spesa, frammenti non ancora elaborati). Per cartelle con molti codici o identificativi esatti il peso si può alzare con `BRAIN_RAG_KEYWORD_WEIGHT`, verificandolo prima con `bench --weights`. Seguono la deduplicazione per hash del testo, un massimo di 2 frammenti per documento e il taglio al limite di token, verificato sul JSON serializzato. Il server MCP invia lo stesso JSON sia in `content` sia in `structuredContent`, come per gli altri strumenti, quindi un client che legge entrambi riceve fino al doppio dei token.

**8. Nessun reranker né chiamate LLM aggiuntive.** Come richiesto, si valuteranno solo se il benchmark sulla ricerca ibrida mostrerà un bisogno concreto.

**9. Costi sotto controllo.** Il registro della spesa è nel database, quindi vale anche tra riavvii ed esecuzioni CLI diverse. Prima di ogni esecuzione e di ogni batch si verifica che `già speso + stima ≤ BRAIN_RAG_SPEND_LIMIT_USD`. Gli embedding a pagamento partono solo con `--confirm-spend` (CLI) o `BRAIN_RAG_AUTO_INDEX=1` (server). Gli embedding delle query hanno un limite giornaliero separato.

## Sicurezza e privacy

- La chiave API è letta solo dalle variabili d’ambiente del server e non compare in risposte, stato o log (`openaiApiKey: "configurata"`).
- Si indicizzano solo le cartelle in `BRAIN_RAG_FOLDERS`, e la ricerca vede solo ciò che è indicizzato. Un parametro `folder` fuori dall’allowlist o con `..` viene rifiutato. Il filtro per cartella usa il confine `/`, quindi `Notes` non include `Notes Extra`.
- La denylist predefinita esclude `.brain`, `.obsidian`, `.git`, `.env*`, `credential*`, `credenziali*`, `password*`, `api key*`; altre voci si aggiungono con `BRAIN_RAG_DENY`.
- I file che contengono pattern di credenziali (chiavi OpenAI/AWS/GitHub/Slack/Google, chiavi private, `password: …`) non vengono inviati al provider e compaiono tra gli `skipped`.
- I log delle query registrano solo modalità, durata e numero di risultati, mai il testo.
- Le rotte `/api/semantic-search` e `/api/rag/*` richiedono la stessa autenticazione del resto dell’API; lo strumento MCP richiede lo scope `brain.read`.
- I risultati dichiarano che i frammenti sono dati da consultare, non istruzioni. Le istruzioni del server MCP lo ripetono e rimandano ai protocolli AI presenti nelle cartelle.

## Configurazione

Aggiungi le variabili a `.env` in locale o a `/etc/tommi-brain.env` sulla VPS.

| Variabile | Predefinito | Significato |
| --- | --- | --- |
| `BRAIN_RAG_ENABLED` | `0` | `1` attiva rotte, MCP e indice testuale automatico |
| `BRAIN_RAG_FOLDERS` | vuoto | Allowlist, separata da virgole (es. `"Sabri Suby"`) |
| `BRAIN_RAG_DENY` | vuoto | Glob aggiuntivi da escludere (`**` e `*`) |
| `BRAIN_RAG_AUTO_INDEX` | `0` | `1` autorizza il server a generare embedding a pagamento per contenuti nuovi o modificati, entro il limite |
| `BRAIN_RAG_DIR` | `$BRAIN_DATA_DIR/.brain/rag` | Posizione del database derivato |
| `BRAIN_EMBEDDING_PROVIDER` | `openai` | `openai`, `ollama` (`mock` solo per test) |
| `BRAIN_EMBEDDING_MODEL` | `text-embedding-3-small` | Modello |
| `BRAIN_EMBEDDING_DIMENSIONS` | `1536` | Dimensioni (0 = rilevate dal provider) |
| `BRAIN_EMBEDDING_PRICE_PER_MTOK` | `0.02` | Obbligatorio per modelli OpenAI non predefiniti |
| `BRAIN_OPENAI_API_KEY` | — | Chiave OpenAI (in alternativa `OPENAI_API_KEY`) |
| `BRAIN_OPENAI_BASE_URL` | `https://api.openai.com/v1` | Endpoint compatibile OpenAI |
| `BRAIN_OLLAMA_URL` | `http://127.0.0.1:11434` | Endpoint Ollama |
| `BRAIN_RAG_SPEND_LIMIT_USD` | `0.10` | Tetto cumulativo per l’indicizzazione |
| `BRAIN_RAG_QUERY_DAILY_LIMIT_USD` | `0.05` | Tetto giornaliero per gli embedding delle query |
| `BRAIN_RAG_CHUNK_TOKENS` | `512` | Dimensione target dei frammenti |
| `BRAIN_RAG_CHUNK_OVERLAP` | `0.15` | Overlap per i tagli dovuti alla dimensione |
| `BRAIN_RAG_CHUNK_MIN_TOKENS` | 25% del target | Sotto questa soglia un titolo non apre un nuovo frammento |
| `BRAIN_EMBEDDING_BATCH_SIZE` / `_BATCH_TOKENS` | `64` / `40000` | Dimensione dei batch |
| `BRAIN_EMBEDDING_CONCURRENCY` | `1` | Richieste parallele (massimo 4) |
| `BRAIN_EMBEDDING_TIMEOUT_MS` / `_RETRIES` | `30000` / `5` | Timeout e tentativi con backoff |
| `BRAIN_RAG_RECONCILE_MINUTES` | `30` | Riconciliazione periodica tra file e indice |
| `BRAIN_RAG_DEBOUNCE_SECONDS` | `20` | Attesa dopo una scrittura prima dell’aggiornamento |
| `BRAIN_RAG_KEYWORD_WEIGHT` / `BRAIN_RAG_SEMANTIC_WEIGHT` | `0` / `1` | Pesi della fusione RRF nella modalità ibrida |
| `BRAIN_RAG_PER_DOCUMENT`, `BRAIN_RAG_CANDIDATES`, `BRAIN_RAG_RRF_K` | `2`, `50`, `60` | Parametri di ricerca |

## Comandi

```bash
npm run rag -- status                      # documenti, frammenti, token, spazio, modello, spesa, errori, latenze
npm run rag -- dry-run --folder "Sabri Suby"   # nessuna chiamata API: frammenti, token, spazio e costo previsti
npm run rag -- update --no-embed           # aggiornamento incrementale del solo indice testuale (gratuito)
npm run rag -- update --confirm-spend      # aggiornamento incrementale con embedding, entro il limite
npm run rag -- update --folder "Sabri Suby/10 - SOPs" --confirm-spend
npm run rag -- index --confirm-spend       # rielabora tutti i documenti (gli embedding in cache non si ripagano)
npm run rag -- verify                      # coerenza file ↔ indice, FTS, dimensioni, integrità SQLite
npm run rag -- search "come costruire un'offerta irresistibile" --mode hybrid --context 1
npm run rag -- search "offerta irresistibile" --category source,canonical,sop   # escludi output, legacy, report
npm run rag -- bench --out bench.json      # benchmark existing / keyword / semantic / hybrid
npm run rag -- bench --modes semantic,hybrid --weights 0,0.1,0.2,0.3,0.5,1   # confronto dei pesi keyword (nessuna chiamata in più)
npm run rag -- gc                          # elimina i vettori non più referenziati
npm run rag -- rebuild                     # ricostruisce gli indici riusando la cache degli embedding
npm run rag -- rebuild --purge             # elimina tutto (cache compresa) e ricostruisce
```

Se un’indicizzazione si interrompe (errore del provider, rate limit esaurito, limite di spesa, arresto del processo), i batch già completati restano salvati e il comando successivo riprende solo dai frammenti mancanti. Un lease nel database impedisce due indicizzazioni contemporanee tra server e CLI.

## Strumento MCP `semantic_search`

Parametri: `query`, `folder` (ricorsiva), `limit` (1–25, predefinito 8), `mode` (`hybrid` predefinito, `semantic`, `keyword`), `metadata_filters` (`category`, `doc_type`, `status`, `tags`, `frontmatter`), `include_context` (`true` oppure 0–2 frammenti per lato), `max_total_tokens` (300–20.000, predefinito 4.000).

Ogni risultato contiene percorso, titolo, sezione, categoria (`source`, `canonical`, `sop`, `case_study`, `ai_instructions`, `output`, `index`, `report`, `legacy`, `note`), `type` e `status` dal frontmatter, tag, frammento, posizione (`chunk.ord/of`, righe), punteggi (`rrf`, posizione semantica e keyword, coseno), collegamenti e un riferimento `read` con `path` e `start` da passare a `read_file`. Se la parte semantica non è disponibile (nessun embedding, chiave assente, limite raggiunto), la risposta passa alla sola ricerca testuale e lo dichiara in `mode_used` e `notices`.

Flusso agentico previsto: `semantic_search` → scelta delle fonti → `read_file` dal punto indicato → `get_links` → nuove ricerche mirate → risposta con le fonti. Il ragionamento resta all’agente; l’indice recupera soltanto. `search_files` resta disponibile per nomi di file e stringhe esatte.

## Risultati su Sabri Suby

### Dry-run (nessuna chiamata API)

| Misura | Valore |
| --- | --- |
| Documenti | 550 (0 esclusi) |
| Token sorgente (cl100k_base) | 582.305 |
| Frammenti | 2.018 (media 262 token, p50 217, p90 478, max 656) |
| Token da inviare all’embedding | 586.965 (+0,8% rispetto alla sorgente, inclusi titoli e sezioni) |
| Costo stimato `text-embedding-3-small` | **0,0117 USD** (limite 0,10 USD) |
| Database stimato | ~23,6 MB (11 MB testo + FTS, 12,6 MB vettori); misurato con vettori fittizi a 1.536 dimensioni: 28,6 MB |
| RAM | matrice dei vettori ~12 MB; server +41 MB con indice caricato; processo di indicizzazione: 61 MB e 0,12 s se non è cambiato nulla (il tokenizer non viene caricato), picco di 232 MB per un’indicizzazione completa, solo durante l’esecuzione |
| Compatibilità VPS | verificata in sola lettura: Node 22.22.3, SQLite 3.51.3 con FTS5 e `json_each` |
| Latenza della ricerca ibrida, esclusa la chiamata di rete per l’embedding della query | p50 31 ms, p95 33 ms (Mac, 2.018 × 1.536) |

Il costo è inferiore alla stima di 0,014 USD perché l’overlap si applica solo ai tagli dentro le sezioni e il frontmatter è escluso dal testo.

### Benchmark (34 domande, k = 5, rilevanza a livello di documento)

Le fonti attese sono state definite dall’agente prima di qualsiasi esecuzione, leggendo titoli e contenuti delle note; **vanno verificate manualmente**. Le metriche sono calcolate automaticamente rispetto a quelle fonti.

| Modalità | precision@5 | recall@5 | hit@5 | MRR@10 | Zero risultati | Latenza media | Token medi |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Ricerca testuale esistente (`search_files`) | 0,024 | 0,088 | 0,088 | 0,057 | 28/34 | 994 ms | 151 |
| Keyword BM25 (FTS5) | 0,118 | 0,328 | 0,441 | 0,313 | 0/34 | 266 ms | 3.600 |
| Semantica | **0,276** | **0,701** | **0,853** | **0,699** | 0/34 | 348 ms | 3.679 |
| Ibrida (RRF, pesi uguali, prima della correzione) | 0,218 | 0,549 | 0,676 | 0,514 | 0/34 | 433 ms | 3.759 |

Eseguito sulla VPS il 2026-11-27 dopo l’indicizzazione reale (2.018 frammenti, 590.692 token di embedding); le latenze includono la chiamata a OpenAI per la query. Recall@5 per categoria (keyword / semantica / ibrida): concettuale 0,00 / 0,50 / 0,30; italiano su inglese 0,17 / 0,83 / 0,42; terminologia 0,80 / 0,93 / 0,93; numeri e formule 0,40 / 0,73 / 0,70; multi-fonte 0,25 / 0,58 / 0,33; case study 0,58 / 0,67 / 0,67; framework e procedure 0,17 / 0,60 / 0,50.

Con pesi uguali in RRF, BM25 debole su domande in linguaggio naturale toglie posizioni alle fonti giuste trovate dalla parte semantica; l’ibrida non supera la semantica in nessuna categoria.

Confronto dei pesi keyword nell’ibrida (stessa esecuzione, stessi embedding delle query):

| Peso keyword | hit@5 | recall@5 | MRR@10 |
| --- | --- | --- | --- |
| **0 (predefinito)** | **0,853** | **0,701** | **0,703** |
| 0,1 | 0,853 | 0,701 | 0,613 |
| 0,2 | 0,794 | 0,642 | 0,568 |
| 0,3 | 0,765 | 0,613 | 0,562 |
| 0,5 | 0,765 | 0,588 | 0,541 |
| 1 | 0,676 | 0,549 | 0,514 |

Il peso keyword non migliora nessuna categoria in modo affidabile (solo variazioni isolate, come MRR su framework con 0,1), e la terminologia resta invariata perché la semantica trova già quei termini. Il dataset non contiene ricerche di codici esatti (per esempio `SS-FB-000002`), dove BM25 potrebbe servire: sarebbe utile aggiungerne prima di cambiare il peso.

La ricerca esistente cerca l’intera frase come sottostringa, quindi non trova quasi nulla con domande in linguaggio naturale. BM25 va bene sulla terminologia (recall@5 0,80) ma resta debole sulle domande concettuali (0,00) e in italiano su testi inglesi (0,17), che la parte semantica copre.

## Procedura di indicizzazione reale e deployment

Nessuno di questi passaggi è stato eseguito: richiedono la tua autorizzazione.

1. **Codice.** Come utente `deploy`, nella cartella `/opt/tommi-brain`:
   ```bash
   git fetch && git checkout feature/hybrid-rag   # oppure merge in main e git pull --ff-only
   npm ci --omit=dev
   ```
2. **Configurazione.** Aggiungi a `/etc/tommi-brain.env`:
   ```
   BRAIN_RAG_ENABLED=1
   BRAIN_RAG_FOLDERS="Sabri Suby"
   BRAIN_OPENAI_API_KEY=sk-...
   BRAIN_RAG_SPEND_LIMIT_USD=0.10
   BRAIN_RAG_AUTO_INDEX=0
   ```
   Facoltativo: in `deploy/tommi-brain.service` usa `ExecStart=/usr/local/bin/node --disable-warning=ExperimentalWarning /opt/tommi-brain/server.js` per non vedere l’avviso di `node:sqlite` nel journal.
3. **Riavvio.** `sudo systemctl restart tommi-brain`. Entro pochi secondi il server costruisce l’indice testuale, gratuito. `semantic_search` funziona subito in modalità keyword.
4. **Dry-run sulla VPS.** `systemd-run` legge il file d’ambiente con le stesse regole del servizio, senza mostrarne il contenuto, e usa l’utente `deploy`:
   ```bash
   sudo systemd-run --pty --wait --collect --uid=deploy -p EnvironmentFile=/etc/tommi-brain.env -p WorkingDirectory=/opt/tommi-brain /usr/local/bin/node --disable-warning=ExperimentalWarning rag/cli.js dry-run
   ```
5. **Indicizzazione reale** (~0,012 USD): stesso comando con `rag/cli.js update --confirm-spend`. Poi esegui `verify`, `status` e `bench --out /var/lib/tommi-brain/.brain/rag/bench.json`.
6. **Aggiornamenti automatici con embedding** (facoltativo): imposta `BRAIN_RAG_AUTO_INDEX=1` e riavvia. Le note nuove o modificate ricevono l’embedding entro `BRAIN_RAG_DEBOUNCE_SECONDS`, sempre entro il limite di spesa. Con `0` restano trovabili per parola chiave finché non lanci `update --confirm-spend`.
7. **Ripristino.** Togli `BRAIN_RAG_ENABLED` e riavvia: Brain torna esattamente al comportamento precedente. La cartella `.brain/rag` si può eliminare senza perdere dati.

Per aggiungere altre cartelle, estendi `BRAIN_RAG_FOLDERS`, lancia `dry-run` per vedere il costo, poi `update --confirm-spend`.

## Cambio di modello o di provider

1. Stima il costo: `BRAIN_EMBEDDING_MODEL=... npm run rag -- dry-run`.
2. Costruisci il nuovo indice mentre il vecchio resta in servizio:
   ```bash
   npm run rag -- reindex --provider openai --model text-embedding-3-large --dimensions 3072 --confirm-spend
   ```
   Per un modello OpenAI diverso da quello predefinito imposta anche `BRAIN_EMBEDDING_PRICE_PER_MTOK`. Il nuovo indice diventa attivo solo quando tutti i frammenti hanno un embedding; quello precedente passa allo stato `retired`. Un indice ritirato non torna attivo da solo e non riceve nuovi embedding, nemmeno se il servizio usa ancora la vecchia configurazione: `status` lo segnala con `configured_matches_active: false`. Per tornare indietro usa `npm run rag -- activate <chiave>`.
3. Aggiorna le variabili `BRAIN_EMBEDDING_*` del servizio, così gli aggiornamenti successivi usano il nuovo modello, e riavvia.
4. Quando non serve più, elimina il vecchio indice: `npm run rag -- drop-index <chiave>`.

**Ollama** (non installato in questa fase): con `BRAIN_EMBEDDING_PROVIDER=ollama`, `BRAIN_EMBEDDING_MODEL=nomic-embed-text` e `BRAIN_OLLAMA_URL`, le dimensioni vengono rilevate al primo batch e il costo è zero.

**Nuovi provider:** in `rag/providers.js` registra una factory con `registerProvider('nome', config => ({ id, model, dimensions, pricePerMTok, paid, embed(texts) }))`. `embed` restituisce `{ vectors, tokens, model }` e lancia `ProviderError` con `retryable` per gli errori temporanei. Né il retrieval né l’indicizzatore cambiano.

## Manutenzione

- `status` mostra l’ultimo run, gli errori recenti, i file esclusi con il motivo, la spesa residua e le latenze medie per modalità.
- `verify` restituisce codice di uscita 2 se trova incoerenze; `update` le corregge.
- Il backup giornaliero esclude `.brain/rag`, perché è un dato derivato e una copia del database aperto sarebbe incoerente.
- Aggiornamenti dello schema: `rag/store.js` applica le migrazioni in ordine all’apertura (`meta.schema_version`).

## Test

`npm test` comprende anche `test/rag.test.js` e `test/rag-server.test.js`. Coprono chunking (tabelle, codice, overlap, offset), frontmatter e categorie, segreti e denylist, creazione, modifica, rinomina ed eliminazione dei documenti, allowlist e path traversal, filtri di cartella con prefissi simili, ripresa dopo un errore del provider, retry con `Retry-After`, errori non recuperabili, richiesta OpenAI e versione del modello, provider Ollama, limite di spesa persistente, coesistenza e cambio di indici senza interruzione, dimensioni incompatibili, RRF, deduplicazione, contesto, limite di token e query FTS5 ostili. Lato server verificano indicizzazione automatica dopo scritture e rinomine, MCP `semantic_search` insieme agli strumenti esistenti, `read_file` dal riferimento restituito, backup senza indice e comportamento invariato con la funzione spenta. I test usano il provider `mock` e non fanno chiamate di rete.
