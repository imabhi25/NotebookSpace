# Release Readiness Checklist

## 1. Deployment Configuration Review

- **Target Architecture**:
  - Database: Neon Serverless PostgreSQL (with `pgvector` extension)
  - Backend: Render Web Service (FastAPI running on Python 3.12)
  - React 18, TypeScript and Vite on Vercel or Netlify

- **Render Backend Configuration (`render.yaml`)**:
  - Build command installs dependencies and pre-caches the FastEmbed ONNX embedding model:
    `pip install -r requirements.txt && FASTEMBED_CACHE_PATH=.cache/fastembed python -c "from ingestion.embedder import get_embedding_model; get_embedding_model()"`
  - Start command runs Uvicorn on dynamic port:
    `uvicorn api.main:app --host 0.0.0.0 --port $PORT`
  - Declared environment variables: `FASTEMBED_CACHE_PATH`, `DATABASE_URL`, `LLM_API_KEY`, `LLM_MODEL`, `ALLOWED_ORIGINS`, `DEMO_MODE`, `DEMO_ASK_PER_MINUTE`.

- **Frontend build and routing**
  - Build from `frontend/` with Node.js 24, `npm ci` and `npm run build`. Publish `dist/`.
  - On Vercel, `frontend/vercel.json` sets security headers and routes `/api/*` to Render before the single-page app fallback.
  - Netlify uses `netlify.toml` for the build. Vite copies `frontend/public/_redirects` to `dist/_redirects` with the API rule first.
  - Deploy the API first so the new client can retry note and chat requests, stop or remove one turn, replace the sample and read public passages separately.

---

## 2. Public-Demo Guardrails Verification

The shared demo uses `/ask` and `/upload`. A guest notebook has its own materials and subject-scoped endpoints. Check the two flows separately.

- **Backend Enforcement (`DEMO_MODE=true`)**:
  - `POST /upload`: Returns HTTP 403 Forbidden with message "Upload is disabled in demo mode."
  - `POST /ask`: Enforces per-IP rate limiting (default 10 requests per 60-second window, configured by `DEMO_ASK_PER_MINUTE`).
  - IP extraction reads the last comma-separated value of `X-Forwarded-For` (the trusted hop added by the reverse proxy) or `request.client.host`, preventing forged header spoofing.
- **Frontend Presentation (`VITE_DEMO_MODE=true`)**:
  - Upload PDF controls in the sidebar are disabled and labelled "Upload disabled in the public demo".
  - Informational note displayed: "Public demo: sample documents, questions are rate-limited".
  - Header displays a "Public demo" indicator badge.
- **Origins**
  - Leave `VITE_API_BASE_URL` unset in production to use the same-origin `/api` proxy. If you run your own API, change the proxy destination before deploying.
  - For direct browser requests to a different origin, add the frontend origin to `ALLOWED_ORIGINS` on the API and allow the API in the frontend's `connect-src` policy.
- **Secret Isolation**:
  - `LLM_API_KEY` is loaded and accessed exclusively on the backend in `answering/llm.py`. Zero API keys or sensitive variables are referenced in frontend source code or prefixed with `VITE_`.

---

## 3. Reproducibility and Corpus Distinction

- **Corpus Separation**:
  - **Synthetic Benchmark Corpus (`docs/sample_docs/`)**: 6 generated PDFs (22 pages total: `syllabus.pdf`, `assignment_1.pdf`, `announcement_update.pdf`, `assignment_2.pdf`, `exam_guide.pdf`, `lecture_schedule.pdf`). All pages include the prominent visual header: `"SYNTHETIC SAMPLE DOCUMENT - not a real course"`. All 60 frozen benchmark questions in `evaluation/questions.json` target strictly these 6 files.
  - **Private Course Materials (`data/`, `unused_docs/`)**: 16 local files from historical courses. Kept strictly local, ignored via `.gitignore` (`data/`, `*.pdf`), and not referenced by the evaluation dataset.
- **Generator Verification**:
  - Script: `tools/make_sample_docs.py`
  - Re-generation verification in an isolated temporary directory confirmed:
    - All 6 filenames match the benchmark corpus.
    - All 22 pages match extracted text 100% byte-for-byte.
    - Note on binary hashes: ReportLab inserts dynamic `/CreationDate` timestamps and random trailer `/ID` hashes on every compilation, causing raw file hashes to differ across builds despite identical text and page structures.
- **Core Pipeline Commands**:
  - Database migration: `python db/migrate.py`
  - Corpus ingestion: `python tools/seed_demo.py`
  - Backend execution: `uvicorn api.main:app --host 0.0.0.0 --port 8000`
  - Frontend execution: `npm --prefix frontend run dev`
  - Evaluation run: `.venv/bin/python evaluation/run_answer_eval.py --questions evaluation/questions.json --label baseline --markdown`

---

## 4. Public-Release Privacy and Secrets Audit

- **Check Results**: No findings from the checks performed.
- **Scope of Checks**:
  - Tracked file inspection: Verified zero PDF files and zero `data/` files are tracked in Git.
  - Pattern search in commit history: Grep search across all Git commits (`git rev-list --all`) for specific private course codes and instructor/author names.
  - Credential pattern scan: Regex search across commit history for API key patterns (`AIzaSy...`, `Bearer ...`) and non-local PostgreSQL connection strings.
  - University email metadata inspection: Git log author and committer analysis for institutional email domains.
- **Limitations of Checks**:
  - The checks performed are pattern-based and heuristic; they do not constitute mathematical proof of complete privacy or absence of all possible sensitive strings.
  - Obfuscated, encrypted, or non-indexed binary data were not scanned.
  - Local untracked files outside Git tracking were not evaluated beyond filename matching.
- **University Email Metadata Identified**:
  - Git commit author/committer history contains 17 early commits referencing `<OLD_UNIVERSITY_EMAIL>`.
  - Zero instances of `<OLD_UNIVERSITY_EMAIL>` were found inside committed source file content.
- **History Cleanup Plan (To be executed prior to public release)**:
  1. Use `git-filter-repo` to rewrite commit author and committer metadata across every branch and tag intended for publication:
     `git-filter-repo --mailmap <mailmap-file>`
     Mapping `<OLD_UNIVERSITY_EMAIL>` to the public GitHub identity (`imabhi25 <imabhi25@users.noreply.github.com>`).
  2. Keep any eventual mailmap file containing the real address strictly outside tracked files (e.g. in `.git/` or a temporary uncommitted path).
  3. Verify clean history across all branches and tags intended for publication using:
     `git log --branches --tags --format="%an <%ae> | %cn <%ce>" | sort -u`
  4. Run an automated secret scan (`gitleaks detect` or `trufflehog`) across all refs prior to publication.
  5. Perform this rewrite only after baseline evaluation completes, preserving active branch hashes during evaluation.

---

## 5. Historical Release Notes

These findings describe the original release review. Recheck the evaluation report and repository history before acting on them.

1. **Baseline Evaluation Incomplete**: 14 of 60 questions evaluated. The run is paused awaiting the upstream Gemini free-tier quota reset at `2026-10-11T00:00:00Z`. The final evaluation report cannot be completed until all 60 questions have final recorded outcomes.
2. **University Email Metadata in Git History**: 17 commits contain `<OLD_UNIVERSITY_EMAIL>` in author/committer metadata and require rewrite across all public branches/tags via `git-filter-repo`.

---

## 6. Environment Variables

### Backend (Render Web Service)
- `DATABASE_URL`
- `LLM_API_KEY`
- `LLM_MODEL`
- `ALLOWED_ORIGINS`
- `DEMO_MODE`
- `DEMO_ASK_PER_MINUTE`
- `FASTEMBED_CACHE_PATH`

### Frontend (Vercel or Netlify)
- `VITE_API_BASE_URL` is an optional override for direct API access.
- `VITE_DEMO_MODE` enables demo presentation.

---

## 7. Dashboard Settings and Deployment Steps

### 1. Database (Neon)
- **Dashboard Action**: Create a free PostgreSQL 15+ database project on Neon.
- **Extensions**: Enable `vector` extension:
  `CREATE EXTENSION IF NOT EXISTS vector;`
- **Migrations & Seeding**: From local shell:
  ```bash
  DATABASE_URL=<neon-url> python db/migrate.py
  DATABASE_URL=<neon-url> python tools/seed_demo.py
  ```

### 2. Backend (Render)
- **Service Type**: Web Service
- **Runtime**: Python 3
- **Build Command**:
  `pip install -r requirements.txt && FASTEMBED_CACHE_PATH=.cache/fastembed python -c "from ingestion.embedder import get_embedding_model; get_embedding_model()"`
- **Start Command**:
  `uvicorn api.main:app --host 0.0.0.0 --port $PORT`
- **Environment Variables**:
  - `DATABASE_URL`: Connection string from Neon.
  - `LLM_API_KEY`: Google Gemini API key.
  - `LLM_MODEL`: `gemini-3.5-flash` (or configured client model).
  - Set `ALLOWED_ORIGINS` to the frontend origins that need direct cross-origin access.
  - `DEMO_MODE`: `true`
  - `DEMO_ASK_PER_MINUTE`: `10`
  - `FASTEMBED_CACHE_PATH`: `.cache/fastembed`

### 3. Frontend (Vercel or Netlify)
- Select Node.js 24 and the build settings in section 1. Keep API keys and database credentials on the server.
- For the public demo, set `VITE_DEMO_MODE=true`. Keep the default `/api` routing unless you have configured direct browser access.

### 4. End-to-End Verification
- Check `GET /api/health` from the frontend origin. Expect JSON with `status` equal to `ok`. Check that `database` and `embedding` reach `ready` after startup.
- On an isolated test database, run the [Chromium guest journey](README.md#tests) with the test provider and verify the sample, source selection, note recovery, citations and guest isolation.

### 5. Shared Demo Verification
- **Demo Upload Guardrail**: `POST https://<service-name>.onrender.com/upload` returns HTTP 403 Forbidden.
- **Demo Rate Limiting**: Exceeding 10 questions/minute from an IP returns HTTP 429 Too Many Requests.
- **Frontend Verification**:
  - With demo mode enabled and an empty shared collection, the sidebar lists six synthetic course documents with 22 pages in total. If shared documents are already stored, only that collection appears.
  - Demo citation requests specify `demo=true`. A same-named private notebook source must stay separate.
  - Upload PDF button is disabled with "Upload disabled in the public demo".
  - Asking questions queries the backend and displays interactive citations.
  - Conflict questions trigger conflict banner and claims comparison.
