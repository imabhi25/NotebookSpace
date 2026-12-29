# NotebookSpace — Subject-Based Study Notebook

A study notebook in the style of NotebookLM. Create a notebook per course, add syllabi, slides and web pages, then ask questions and get answers grounded in your selected sources, with page-level citations. Save answers as notes in a built-in editor, and inspect exactly how retrieval ranked each passage.

**Live app:** [notebookspace.vercel.app](https://notebookspace.vercel.app) (frontend on Vercel · backend API on Render free tier, so the first request after idle can take up to a minute)

[![Watch the desktop demo](docs/media/01-desktop-qa-citation-highlight.png)](docs/media/demo-desktop.mp4)
*Click to watch the 35-second demo: open the sample notebook, check a citation, ask a new question, save the answer as a note, and inspect retrieval.*

On two 30-question sets from an OpenStax textbook, the hybrid retriever found the target page in its first five results for **17/30 (56.7%)** and **22/30 (73.3%)** questions. See the [evaluation](#evaluation) for a failure example and what I'd test next.

![NotebookSpace dashboard with the CS 401 sample notebook](docs/screenshots/dashboard.png)
*Dashboard: the one-click CS 401 sample notebook.*

![CS 401 workspace: sources, grounded answer with a policy-conflict card, and saved notes](docs/screenshots/workspace.png)
*Workspace: sources on the left, a grounded answer that flags the syllabus vs. week-4 announcement conflict with page-level citations, and a saved note on the right.*

## What it does

- **Notebooks per subject.** Each subject keeps its own sources, conversations, source selection and notes. Guests can open a pre-seeded sample notebook in one click.
- **Multi-format ingestion.** PDF upload (with scanned-page detection), `.txt`, `.md`, pasted text, and public web pages fetched server-side with SSRF protection.
- **Source replacement.** The current file stays readable and searchable while the replacement is prepared. If the new file cannot be read or saved, the current version stays intact. Changes in another tab require a fresh review before replacing, renaming or removing a source.
- **Source-scoped retrieval.** Only checked sources are searched; questions outside them get an honest "not in your sources" answer instead of a guess.
- **Grounded answers with citations.** Inline citation chips like `[syllabus.pdf p.2]` open the source with the passage highlighted. When two sources disagree (e.g. a syllabus vs. a later announcement), both are cited and the conflict is flagged.
- **Retrieval inspector.** A 2D PCA plot of the query against chunk embeddings, ranked passages with raw vs. boosted scores, and a slider to tune the hybrid (semantic + keyword) weighting.
- **Note studio.** Write rich-text notes or save an answer with its citations. If another tab changes a note, choose **Save as copy** to keep both versions or **Use saved version** to review the newer one. A stale tab cannot delete that newer version. Markdown export includes both versions during a conflict.
- **Draft recovery.** When browser storage is available, the tab keeps an unsaved note in session storage for that guest and notebook. Reload the same tab to recover it. Saving or discarding the draft clears the local copy. If storage is blocked, keep the tab open and use **Export notes** to download a Markdown backup.
- **Notebook deletion and sample reset.** If another tab saves changes after you open the notebook list, review the notebook and confirm the action again. Reset also preserves changes made while the new sample is being prepared.
- **Workspace recovery.** If chat history fails to load, retry that conversation while keeping the editor open. If another tab resets the guest workspace, download the open unsaved note and question as Markdown before continuing. This download stays local.
- **Chat history.** Open the clock icon and choose the menu beside a session to rename or delete it. Deleting a session removes its messages and unsent question from this tab. Notes, sources and other sessions stay intact. Deleting the last session opens a fresh one.
- **Automatic titles.** Removing the first question moves the automatic title to the next question. Clearing history resets that title to “New Conversation”. NotebookSpace identifies automatic titles by matching the first 40 characters of the question and any trailing ellipsis.

![Retrieval inspector with 2D PCA projection](docs/media/02-desktop-retrieval.png)
*Retrieval details: hybrid boost slider, 2D PCA projection of the query and chunks, and passages ranked by raw cosine and final score.*

## Architecture and stack

| Layer | Technologies |
| --- | --- |
| Frontend | React 18, TypeScript, Vite, KaTeX |
| Backend | FastAPI (Python 3.12), session-token auth with PBKDF2 password hashing |
| Retrieval | `all-MiniLM-L6-v2` embeddings (384-d) via FastEmbed ONNX, PostgreSQL + `pgvector`, hybrid cosine + keyword reranking |
| LLM | Google Gemini (`gemini-3.5-flash-lite` / `gemini-3.5-flash`); the API key stays on the server |
| Hosting | Vercel (frontend), Render (API), Neon (Postgres) |
| Security | Strict Content Security Policy, SSRF checks on URL ingestion (blocks private, loopback, link-local and metadata addresses), allow-list HTML sanitization for notes |

## Evaluation

The [retrieval benchmark](evals/README.md) documents the methodology. The [answer audit](evaluation/RESULTS.md) includes per-question results.

**Real-corpus retrieval.** 4 chapters (108 pages) of OpenStax *Introduction to Python Programming* (CC BY 4.0), two independently generated sets of 30 answerable questions. Hit@5 requires the expected file and page among the first five retrieved chunks.

| Metric | Set A (hybrid) | Set B (hybrid) |
| --- | :---: | :---: |
| Hit@1 | 36.7% | 46.7% |
| Hit@3 | 53.3% | 63.3% |
| Hit@5 | 56.7% | 73.3% |
| MRR | 0.442 | 0.561 |
| Abstention on absent facts | 6 / 6 | 6 / 6 |

**Synthetic course corpus (60-question benchmark).** Retrieval was evaluated on all 45 answerable questions: top-5 any-source recall 93.3% (42 / 45), and 90% of questions with conflicting sources retrieved every required source. Generation was spot-checked on 14 single-page questions: 13 / 14 factually correct, and every citation (16 / 16) supported its claim. Median generation latency 3.6 s (p95 18.3 s).

One documented miss in the synthetic course benchmark was a question about the data structure required for Assignment 1. The top five passages missed the assignment page that specified a concurrent hash map, so the answer cited the project title and left out the data structure. I'd test retrieving a larger candidate pool and reranking it before passing five passages to the model, measuring target-page recall, latency, and memory. [Case study](evaluation/RESULTS.md#4-partial-generation-results-questions-s1-to-s14) · [Reranking benchmarks](evals/README.md#3-comprehensive-experimental-matrix-set--configuration)

A smaller 35-question synthetic suite (Hit@5 100%, MRR 0.751, 8 / 8 abstentions) is documented in [evals/README.md](evals/README.md).

## Run locally

Use Python 3.12, Node.js 24 and a local PostgreSQL database with the `pgvector` extension. Set `DATABASE_URL` in `.env`. For generated answers, set `LLM_API_KEY` on the server. To try the app without a key, set `LLM_PROVIDER=fake` to return a fixed test answer. The first run downloads the embedding model.

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env          # edit the database and model settings before continuing
python db/migrate.py
python tools/seed_demo.py     # optional, stores sample PDFs in the shared collection
uvicorn api.main:app --reload --port 8000
```

In a second terminal:

```bash
cd frontend
npm ci
npm run dev
```

To preview the production build locally, run `npm run build` and `npm run preview` in `frontend`. The default build sends `/api` requests to the preview server, which forwards them to the local API on port 8000.

To run the backend in Docker instead:

```bash
docker build -t notebookspace .
docker run -p 8000:8000 -e DATABASE_URL="postgresql://..." -e LLM_API_KEY="..." -e LLM_MODEL="gemini-3.5-flash-lite" notebookspace
```

## Tests

```bash
CI=true pytest -q -rs          # use a migrated test database and fail on skipped tests
(cd frontend && npm test)
(cd frontend && npm run build) # type check and production build
node scripts/check-visual-tokens.cjs
```

GitHub Actions runs both Chromium walkthroughs against the built app. To run the same checks from the repository root, export `DATABASE_URL` for a disposable, migrated local database. The runner starts the API with a fake answer provider and real embeddings, serves the preview and stops both servers when finished. Leave ports 8000 and 4173 free. If Chromium is already installed, set `CHROMIUM_EXECUTABLE_PATH` to its executable and skip the browser download.

```bash
python -m pip install playwright==1.66.1
python -m playwright install chromium
(cd frontend && npm ci && VITE_API_BASE_URL=/api npm run build)
python tests/run_browser_checks.py
```

The first walkthrough covers sample creation, citations, dropped note and chat responses, offline Markdown export, recovery after reload, two-tab note and chat conflicts, browser Back, mobile controls, source selection, failed chat switches, cross-tab reset and workspace isolation. To debug one walkthrough at a time, use the same test database and start these servers in separate terminals.

```bash
LLM_PROVIDER=fake uvicorn api.main:app --host 127.0.0.1 --port 8000
(cd frontend && VITE_API_BASE_URL=http://127.0.0.1:8000 npm run dev -- --host 127.0.0.1 --port 5173 --strictPort)

python tests/verify_guest_journey.py
python tests/verify_remaining_flows.py
```

The second walkthrough checks the read-only public demo, mobile session management, Stop after a reply has already been saved, recovery after an unreadable replacement file, a successful source replacement, browser navigation and recovery after a lost session creation response.

Use `FRONTEND_URL` to target another local build, `CHROMIUM_EXECUTABLE_PATH` to use an existing browser, or `NOTEBOOKSPACE_SCREENSHOTS_DIR` to save screenshots. The separate API journey checks generated answers and requires a live key. Run it with `LLM_PROVIDER=gemini PYTHONPATH=. python tests/verify_e2e_journey.py`.

### Verified quality

| Check | Result |
| --- | --- |
| Frontend tests (Vitest) | 417 passing |
| Backend tests (Pytest, PostgreSQL 16 with pgvector) | 377 passing |
| Lighthouse (Performance / Accessibility / Best Practices / SEO) | 100 / 100 / 100 / 100 |
| PageSpeed Insights (Mobile) | 99 / 100 / 100 / 100 |
| MDN HTTP Observatory | A+ |
| WAVE Accessibility | 10/10 |


## Deployment

- **Database:** Neon PostgreSQL with `pgvector`; apply migrations with `python db/migrate.py`.
- **Backend:** Render web service from `render.yaml` or the Dockerfile. Set `DATABASE_URL`, `LLM_API_KEY`, `LLM_MODEL` and `ALLOWED_ORIGINS`.
- **Frontend** — Deploy `frontend/` on Vercel or use the root Netlify configuration. Leave `VITE_API_BASE_URL` unset for the same-origin `/api` proxy. Set a different proxy destination in `frontend/vercel.json` or `frontend/public/_redirects` if you host your own API.

When demo mode is enabled and the shared collection is empty, `/demo` uses the six synthetic course documents from the benchmark. The server builds a read-only index in memory on the first search. This leaves private notebooks and the shared database unchanged. Stored shared documents take precedence.

Notebook chat, `/ask` and `/search` accept 1 to 4,000 Unicode characters after trimming surrounding whitespace. Invalid requests return HTTP 422 with the field location, error type and message. In the public demo, Stop restores the pending question for editing and keeps prior answers. A request already sent to the provider may still finish.

Note clients should send the full `updated_at` string as `expected_updated_at` in the PUT body or DELETE query. Keep the time zone and microseconds. A stale write returns HTTP 409 with the owner's `current_note`. A retry of an already applied edit returns that note without changing the timestamp. Older clients can omit the check. To reconcile an interrupted create, pass its `request_id` as `pending_request_id` when listing notes. Only a matching note in that notebook returns the ID.

Use the same full revision for session and source renames (PUT body), deletion (DELETE query), and source retries (POST query). To clear a chat, POST the reviewed message IDs as `expected_message_ids` to the conversation's `/messages/clear` route. A conflict leaves the entire chat intact.

To replace a source, PUT the multipart fields `file` and `expected_updated_at` to the source's `/replace` route. The original stays available until the complete file and search index can be saved together. The older POST method keeps its legacy failure behavior. Never retry a rejected PUT as a POST.

Roll out the API before the frontend so the server understands guarded writes and replacements. Reload open tabs after deployment.
