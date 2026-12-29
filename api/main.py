import asyncio
from collections import defaultdict
from datetime import datetime
import hashlib
import io
import logging
import math
import os
import re
from pathlib import Path
import threading
import time
from typing import Annotated, Any, List, Optional
from uuid import UUID

from fastapi import Depends, FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
import psycopg
from fastapi.middleware.cors import CORSMiddleware
from starlette.concurrency import run_in_threadpool
from pydantic import AwareDatetime, BaseModel, Field, StringConstraints, field_validator

from answering.answer import answer_question
from answering.llm import LLMServiceError
from answering.notebook_answer import RetryUnavailable, answer_notebook_question
from answering.retrieval_map import build_retrieval_map_payload, invalidate_retrieval_map_cache
from api.auth import (
    DEMO_USER_EMAIL,
    create_guest_user_and_session,
    create_user_session,
    get_current_user,
    get_current_user_or_404,
    get_or_create_demo_user,
    hash_password,
    verify_password,
)
from db import demo_corpus
from db.demo_corpus import is_demo_mode
from db.notebook_store import (
    NoteConflictError,
    NoteRemovedError,
    SourceChangedError,
    TurnChangedError,
    change_requested_turn,
    clear_conversation_messages,
    check_duplicate_source,
    create_conversation,
    create_note,
    create_source,
    create_subject,
    create_user,
    delete_conversation,
    delete_message,
    delete_note,
    delete_session,
    delete_source,
    fail_stale_processing_sources,
    delete_subject,
    get_conversation_by_id,
    get_conversations_for_subject,
    get_messages_for_conversation,
    get_note_by_id,
    get_notes_for_subject,
    get_source_by_id,
    get_source_passages,
    get_sources_for_subject,
    get_subject_by_id,
    get_subjects_for_user,
    get_user_by_email,
    note_id_for_request,
    save_message,
    search_scoped,
    source_allocation,
    store_source_chunks,
    subject_creation,
    update_conversation_title,
    update_note,
    update_source_status,
    update_source_title,
    update_subject,
)
from db.retrieval import search
from db.store import get_all_documents, get_passages_for_page
from ingestion.chunker import Chunk, chunk_pages
from ingestion.embedder import embed_batch
from ingestion.parsers import (
    SourceInputError,
    fetch_and_parse_url,
    parse_pdf_source,
    parse_text_source,
)
from ingestion.pipeline import ingest_pdf

logger = logging.getLogger("course_assistant.api")

app = FastAPI(
    title="Course-Document Assistant & Study Notebook",
    description="Vector search retrieval, notebook management, and grounded conversational assistant.",
    version="2.0.0",
)

@app.exception_handler(RequestValidationError)
async def _validation_error_handler(request: Request, exc: RequestValidationError) -> JSONResponse:
    # Pydantic's input and context can contain an entire document, password
    # or note. Clients need only the field, error type and explanation.
    issues = [
        {key: error[key] for key in ("loc", "type", "msg") if key in error}
        for error in exc.errors()
    ]
    return JSONResponse(status_code=422, content={"detail": issues})


@app.exception_handler(RetryUnavailable)
async def _retry_unavailable_handler(request: Request, exc: RetryUnavailable) -> JSONResponse:
    return JSONResponse(status_code=409, content={"detail": str(exc)})


@app.exception_handler(TurnChangedError)
async def _turn_changed_handler(request: Request, exc: TurnChangedError) -> JSONResponse:
    return JSONResponse(status_code=409, content={"detail": "This conversation changed. Reload it and try again."})


@app.exception_handler(SourceChangedError)
async def _source_changed_handler(request: Request, exc: SourceChangedError) -> JSONResponse:
    return JSONResponse(status_code=409, content={"detail": "This source changed. Review the latest version before trying again."})


@app.exception_handler(NoteRemovedError)
async def _note_removed_handler(request: Request, exc: NoteRemovedError) -> JSONResponse:
    return JSONResponse(status_code=409, content={"detail": "This note was deleted while it was being saved."})


@app.exception_handler(NoteConflictError)
async def _note_conflict_handler(request: Request, exc: NoteConflictError) -> JSONResponse:
    return JSONResponse(status_code=409, content={
        "detail": "This note has changed since you opened it.",
        "current_note": exc.current_note,
    })


@app.exception_handler(psycopg.errors.InvalidTextRepresentation)
async def _malformed_id_handler(request: Request, exc: psycopg.errors.InvalidTextRepresentation) -> JSONResponse:
    """A malformed id in a path (for example not a UUID) names nothing that exists, so it
    answers the same 404 as an unknown or foreign resource instead of a 500."""
    return JSONResponse(status_code=404, content={"detail": "Not found."})


allowed_origins = ["http://localhost:5173", "http://127.0.0.1:5173"]
env_origins = os.getenv("ALLOWED_ORIGINS", "")
if env_origins:
    for orig in env_origins.split(","):
        cleaned = orig.strip()
        if cleaned and cleaned not in allowed_origins:
            allowed_origins.append(cleaned)

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins if allowed_origins else ["*"],
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allow_headers=["*"],
    expose_headers=["Retry-After"],
)

_API_SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
}
# The API only returns JSON/files, so nothing it serves may load or run anything. The interactive docs pages
# load their UI from a CDN and are left without a CSP.
_API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"


@app.middleware("http")
async def _security_headers(request: Request, call_next):
    response = await call_next(request)
    for name, value in _API_SECURITY_HEADERS.items():
        response.headers.setdefault(name, value)
    if not request.url.path.startswith(("/docs", "/redoc")):
        response.headers.setdefault("Content-Security-Policy", _API_CSP)
    return response


MAX_UPLOAD_SIZE_BYTES = int(os.getenv("MAX_UPLOAD_SIZE_BYTES", str(50 * 1024 * 1024)))  # 50 MB for PDF
MAX_TEXT_SIZE_BYTES = int(os.getenv("MAX_TEXT_SIZE_BYTES", str(10 * 1024 * 1024)))      # 10 MB for TXT/MD
_UPLOAD_READ_CHUNK = 1024 * 1024


async def _read_upload_capped(file: UploadFile, max_bytes: int) -> bytes | None:
    """Read an upload a piece at a time. Returns None as soon as it passes max_bytes, so an
    oversized file is never held in memory whole."""
    content = bytearray()
    while True:
        piece = await file.read(_UPLOAD_READ_CHUNK)
        if not piece:
            return bytes(content)
        content.extend(piece)
        if len(content) > max_bytes:
            return None

# Demo mode in-memory rate limiter tracking timestamps per IP
ask_rate_limit_history: dict[str, list[float]] = defaultdict(list)


def is_demo_login_allowed() -> bool:
    """Shared writable demo login is strictly disabled in production.
    Anonymous visitors cannot obtain a writable demo session.
    Only enabled in local development if ALLOW_DEMO_LOGIN is explicitly 'true'."""
    env = os.getenv("ENVIRONMENT", os.getenv("ENV", "")).lower()
    if env in ("production", "prod"):
        return False
    return os.getenv("ALLOW_DEMO_LOGIN", "false").lower() in ("true", "1", "yes")


def get_demo_ask_limit() -> int:
    try:
        return int(os.getenv("DEMO_ASK_PER_MINUTE", "10"))
    except ValueError:
        return 10


RATE_LIMIT_WINDOW_SECONDS = 60.0


def get_client_ip(request: Request) -> str:
    """Client address used as the key for per-IP rate limiting.

    1. CF-Connecting-IP, when present. The Render deployment sits behind Cloudflare, which
       overwrites this header with the real client address, so it cannot be forged through
       the edge. Set TRUST_CF_CONNECTING_IP=false when the API is not behind Cloudflare.
    2. Otherwise the last X-Forwarded-For entry, which is the one appended by the nearest
       proxy. Earlier entries are client-supplied and must not be trusted.
    3. Otherwise the socket peer.

    Keying on the last X-Forwarded-For entry alone was not enough in production: behind two
    proxy layers that entry is the edge node, which changes between requests, so one client's
    requests were spread over several counters and the limit leaked.
    """
    if os.getenv("TRUST_CF_CONNECTING_IP", "true").lower() not in ("false", "0", "no"):
        edge_ip = request.headers.get("cf-connecting-ip", "").strip()
        if edge_ip:
            return edge_ip
    last_hop = request.headers.get("x-forwarded-for", "").split(",")[-1].strip()
    if last_hop:
        return last_hop
    return request.client.host if request.client else "127.0.0.1"


_rate_limit_lock = threading.Lock()


def _enforce_rate_limit(history: dict[str, list[float]], key: str, limit: int, detail: str) -> None:
    """Sliding 60-second window. Raises 429 with a Retry-After header once the limit is reached."""
    with _rate_limit_lock:
        _record_request(history, key, limit, detail)


def _record_request(history: dict[str, list[float]], key: str, limit: int, detail: str) -> None:
    now = time.time()
    timestamps = [ts for ts in history.get(key, []) if now - ts < RATE_LIMIT_WINDOW_SECONDS]
    if len(history) > 10_000:
        # Drop keys whose window has passed so one-off clients don't accumulate forever.
        for stale in [k for k, ts in history.items() if not ts or now - ts[-1] >= RATE_LIMIT_WINDOW_SECONDS]:
            del history[stale]
    if len(timestamps) >= limit:
        history[key] = timestamps
        oldest = timestamps[0] if timestamps else now
        retry_after = max(1, math.ceil(RATE_LIMIT_WINDOW_SECONDS - (now - oldest)))
        raise HTTPException(
            status_code=429,
            detail=detail,
            headers={"Retry-After": str(retry_after)},
        )
    timestamps.append(now)
    history[key] = timestamps


def check_ask_rate_limit(client_ip: str) -> None:
    if not is_demo_mode():
        return
    limit = get_demo_ask_limit()
    _enforce_rate_limit(
        ask_rate_limit_history,
        client_ip,
        limit,
        f"Rate limit exceeded. Demo allows up to {limit} questions per minute.",
    )


user_ask_history: dict[str, list[float]] = defaultdict(list)


def check_user_ask_rate_limit(user_id: str, limit: int = 15) -> None:
    """Enforce rate limits per guest session to prevent model quota abuse."""
    _enforce_rate_limit(
        user_ask_history,
        user_id,
        limit,
        f"Rate limit exceeded. Portfolio deployment allows up to {limit} questions per minute.",
    )


guest_session_history: dict[str, list[float]] = defaultdict(list)
retrieval_map_history: dict[str, list[float]] = defaultdict(list)
sample_history: dict[str, list[float]] = defaultdict(list)


def get_guest_sessions_limit() -> int:
    try:
        return int(os.getenv("GUEST_SESSIONS_PER_MINUTE", "10"))
    except ValueError:
        return 10


def check_guest_session_rate_limit(client_ip: str) -> None:
    """Each guest session has its own question limit, so in demo mode the number of new
    guests per address is limited too; otherwise a fresh guest per question gets around it."""
    if not is_demo_mode():
        return
    limit = get_guest_sessions_limit()
    _enforce_rate_limit(
        guest_session_history,
        client_ip,
        limit,
        f"Too many new workspaces. Demo allows up to {limit} per minute.",
    )


def reset_rate_limits() -> None:
    """Helper for testing to clear in-memory rate limit counts."""
    ask_rate_limit_history.clear()
    user_ask_history.clear()
    guest_session_history.clear()
    retrieval_map_history.clear()
    sample_history.clear()


# Response settings a notebook may store. Anything else is rejected.
ALLOWED_SUBJECT_SETTINGS: dict[str, tuple[str, ...]] = {
    "response_length": ("concise", "default", "detailed"),
    "response_style": ("general", "learning-guide"),
}


def validate_subject_settings(settings: Any) -> Optional[dict[str, str]]:
    """Check response settings against the known schema.

    Returns the settings unchanged when valid, None when none were sent, and raises a
    400 naming the offending key or value otherwise.
    """
    if settings is None:
        return None
    if not isinstance(settings, dict):
        raise HTTPException(status_code=400, detail="Invalid settings: expected an object.")
    allowed_keys = ", ".join(ALLOWED_SUBJECT_SETTINGS)
    unknown = sorted(str(key) for key in settings if key not in ALLOWED_SUBJECT_SETTINGS)
    if unknown:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid settings: unknown setting {', '.join(unknown)}. Allowed settings: {allowed_keys}.",
        )
    for key, value in settings.items():
        allowed_values = ALLOWED_SUBJECT_SETTINGS[key]
        if not isinstance(value, str) or value not in allowed_values:
            raise HTTPException(
                status_code=400,
                detail=f"Invalid settings: {key} must be one of {', '.join(allowed_values)}.",
            )
    return dict(settings)


def _is_uuid(value: Any) -> bool:
    try:
        UUID(str(value))
        return True
    except (ValueError, TypeError, AttributeError):
        return False


# ============================================================================
# SCHEMAS
# ============================================================================

class RegisterRequest(BaseModel):
    email: str = Field(..., max_length=320)
    password: str = Field(..., min_length=6, max_length=256)


class LoginRequest(BaseModel):
    email: str = Field(..., max_length=320)
    password: str = Field(..., max_length=256)


class AuthResponse(BaseModel):
    token: str
    user: dict[str, Any]


class SubjectCreateRequest(BaseModel):
    name: str = Field(..., max_length=200)
    course_code: Optional[str] = Field(default=None, max_length=50)
    description: Optional[str] = Field(default=None, max_length=2000)
    settings: Optional[Any] = None

    @field_validator("name")
    @classmethod
    def validate_name(cls, v: str) -> str:
        s = v.strip()
        if not s:
            raise ValueError("Subject name cannot be empty or whitespace.")
        return s

    @field_validator("course_code", "description")
    @classmethod
    def validate_optional_text(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        return v.strip() or None


class SubjectUpdateRequest(BaseModel):
    name: Optional[str] = Field(default=None, max_length=200)
    course_code: Optional[str] = Field(default=None, max_length=50)
    description: Optional[str] = Field(default=None, max_length=2000)
    is_archived: Optional[bool] = None
    settings: Optional[Any] = None

    @field_validator("name")
    @classmethod
    def validate_name(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        s = v.strip()
        if not s:
            raise ValueError("Subject name cannot be empty or whitespace.")
        return s


class SourcePasteRequest(BaseModel):
    title: str = Field(..., max_length=200)
    text: str = Field(..., max_length=500000)

    @field_validator("title", "text")
    @classmethod
    def validate_trimmed(cls, v: str) -> str:
        s = v.strip()
        if not s:
            raise ValueError("Field cannot be empty or whitespace.")
        return s


class SourceUrlRequest(BaseModel):
    url: str = Field(..., max_length=2048)
    title: Optional[str] = Field(default=None, max_length=200)

    @field_validator("url")
    @classmethod
    def validate_url(cls, v: str) -> str:
        s = v.strip()
        if len(s) < 5:
            raise ValueError("Invalid URL length.")
        return s


class SourceRenameRequest(BaseModel):
    title: str = Field(..., max_length=200)
    expected_updated_at: AwareDatetime | None = None

    @field_validator("title")
    @classmethod
    def validate_title(cls, v: str) -> str:
        s = v.strip()
        if not s:
            raise ValueError("Title cannot be empty or whitespace.")
        return s


class ConversationCreateRequest(BaseModel):
    title: Optional[str] = Field(default="New Conversation", max_length=200)

    @field_validator("title")
    @classmethod
    def validate_title(cls, v: Optional[str]) -> str:
        if not v or not v.strip():
            return "New Conversation"
        return v.strip()


class ConversationRenameRequest(BaseModel):
    title: str = Field(..., max_length=200)
    expected_updated_at: AwareDatetime | None = None

    @field_validator("title")
    @classmethod
    def validate_title(cls, v: str) -> str:
        s = v.strip()
        if not s:
            raise ValueError("Title cannot be empty or whitespace.")
        return s


QuestionText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]


class ClearHistoryRequest(BaseModel):
    expected_message_ids: list[UUID]


class MessageSendRequest(BaseModel):
    request_id: UUID | None = None
    question: QuestionText
    selected_source_ids: list[str] = Field(default_factory=list)
    is_retry: bool = False
    retry_message_id: Optional[str] = None

    @field_validator("selected_source_ids")
    @classmethod
    def keep_valid_source_ids(cls, v: list[str]) -> list[str]:
        # An id that is not a UUID can't name a source; dropping it keeps the database
        # cast from failing after the question has already been saved.
        return [sid for sid in v if _is_uuid(sid)]

    @field_validator("retry_message_id")
    @classmethod
    def keep_valid_retry_id(cls, v: Optional[str]) -> Optional[str]:
        return v if v and _is_uuid(v) else None


class NoteCreateRequest(BaseModel):
    request_id: UUID | None = None
    title: str = Field(..., max_length=200)
    content: str = Field(..., max_length=100000)
    is_saved_answer: bool = False
    citations: list[dict[str, Any]] = Field(default_factory=list, max_length=100)

    @field_validator("title")
    @classmethod
    def validate_text(cls, v: str) -> str:
        s = v.strip()
        if not s:
            raise ValueError("Title cannot be empty or whitespace.")
        return s


class NoteUpdateRequest(BaseModel):
    expected_updated_at: AwareDatetime | None = None
    title: Optional[str] = Field(default=None, max_length=200)
    content: Optional[str] = Field(default=None, max_length=100000)

    @field_validator("title")
    @classmethod
    def validate_optional_text(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        s = v.strip()
        if not s:
            raise ValueError("Title cannot be empty or whitespace.")
        return s


# Legacy Models
class SearchRequest(BaseModel):
    question: QuestionText = Field(description="Query string to search for")
    k: int = Field(default=5, ge=1, le=50, description="Number of results to retrieve")


class SearchResultItem(BaseModel):
    file_name: str
    page_number: int
    text: str
    score: float
    chunk_index: int | None = None
    upload_date: str | None = None


class SearchResponse(BaseModel):
    query: str
    k: int
    results: List[SearchResultItem]


class CitationItem(BaseModel):
    file: str
    page: int


class ConflictClaim(BaseModel):
    file: str
    page: int
    value: str
    upload_date: str | None = None


class ConflictItem(BaseModel):
    topic: str
    claims: List[ConflictClaim]


class TokenUsage(BaseModel):
    input: int
    output: int
    total: int


class AskRequest(BaseModel):
    question: QuestionText = Field(description="Question to answer")
    k: int = Field(default=5, ge=1, le=50, description="Number of passages to retrieve")


class AskResponse(BaseModel):
    answer: str
    citations: List[CitationItem]
    conflicts: List[ConflictItem] = Field(default_factory=list)
    conflict_detected: bool = False
    abstained: bool
    abstain_reason: str | None = None
    retrieved: List[dict[str, Any]]
    tokens: TokenUsage
    latency: float
    model: str | None = Field(
        default=None,
        description="Configured client model identifier used for generation, or null if abstained before model invocation.",
    )


class UploadResponse(BaseModel):
    file_name: str
    chunks_stored: int
    message: str


class DocumentItem(BaseModel):
    file_name: str
    upload_date: str | None = None
    chunk_count: int
    page_count: int | None = None


class PassageItem(BaseModel):
    file_name: str
    page_number: int
    chunk_index: int
    text: str
    chunk_text: str | None = None


# ============================================================================
# BASE HEALTH & LEGACY ENDPOINTS
# ============================================================================

# Readiness probes behind /health. Liveness ("status") never depends on them, so a slow database or a
# cold embedding model cannot make the host's health check fail; they only report what is ready.
_HEALTH_DB_TTL_SECONDS = 10.0
_HEALTH_DB_TIMEOUT_SECONDS = 2
_health_lock = threading.Lock()
_health_db: dict[str, Any] = {"checked_at": 0.0, "state": "unknown"}
_health_embedding_state = "cold"  # cold -> warming -> ready | error
_health_embedding_retry_at = 0.0
_HEALTH_RETRY_SECONDS = 30.0


def _embedding_model_loaded() -> bool:
    from ingestion.embedder import get_embedding_model

    return get_embedding_model.cache_info().currsize > 0


def _warm_embedding_model() -> None:
    global _health_embedding_state, _health_embedding_retry_at
    try:
        from ingestion.embedder import embed_text

        embed_text("warm up")
        state = "ready"
    except Exception:
        logging.getLogger(__name__).exception("Embedding warm-up failed")
        state = "error"
    with _health_lock:
        _health_embedding_state = state
        _health_embedding_retry_at = time.monotonic() + _HEALTH_RETRY_SECONDS if state == "error" else 0.0


def _embedding_readiness() -> str:
    """Warm the model in the background and retry transient failures after a cooldown."""
    global _health_embedding_state
    with _health_lock:
        state = _health_embedding_state
        if state == "warming" or (state == "error" and time.monotonic() < _health_embedding_retry_at):
            return state
        # A cached constructor does not prove that the first inference succeeded.
        if state != "error" and _embedding_model_loaded():
            _health_embedding_state = "ready"
        elif os.getenv("NOTEBOOKSPACE_HEALTH_WARMUP", "1") != "0":
            _health_embedding_state = "warming"
            threading.Thread(target=_warm_embedding_model, name="embedding-warmup", daemon=True).start()
        else:
            _health_embedding_state = "cold"
        return _health_embedding_state


def _database_readiness() -> str:
    """A cached `SELECT 1` with a short connect timeout: 'ready' or 'down'."""
    now = time.monotonic()
    with _health_lock:
        if now - _health_db["checked_at"] < _HEALTH_DB_TTL_SECONDS and _health_db["state"] != "unknown":
            return _health_db["state"]
    try:
        from db.connection import get_database_url

        with psycopg.connect(get_database_url(), connect_timeout=_HEALTH_DB_TIMEOUT_SECONDS) as conn:
            conn.execute("SELECT 1")
        state = "ready"
    except Exception:
        state = "down"
    with _health_lock:
        _health_db.update(checked_at=now, state=state)
    return state


@app.get("/health")
def health_check():
    """Liveness plus honest readiness. `status` is "ok" whenever the process answers; `database` and
    `embedding` say whether queries would work now ("ready"), are still starting ("warming"/"cold"),
    or failed ("down"/"error"). Cheap: the database probe is cached and the model loads in a thread."""
    database = _database_readiness()
    embedding = _embedding_readiness()
    return {
        "status": "ok",
        "database": database,
        "embedding": embedding,
        "ready": database == "ready" and embedding == "ready",
    }


@app.get("/documents", response_model=List[DocumentItem])
def get_documents_endpoint():
    """List stored documents, their upload dates, and chunk counts."""
    stored = get_all_documents()
    return demo_corpus.documents() if not stored and is_demo_mode() else stored


@app.get("/passages", response_model=List[PassageItem])
def get_passages_endpoint(
    file: str = Query(..., description="Document file name"),
    page: int = Query(..., ge=1, description="Page number"),
    subject_id: Optional[str] = Query(None, description="Optional subject ID to scope passages"),
    source_id: Optional[str] = Query(None, description="Optional source ID to scope passages"),
    demo: bool = Query(False, description="Read the public demo collection only"),
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    """Return chunks for a file and page that the caller is allowed to read.

    A signed-in caller sees their own sources (optionally scoped to subject_id or source_id),
    or the shared demo documents. No credentials, someone else's source and an unknown name all answer the same 404.
    """
    if demo and (subject_id is not None or source_id is not None):
        raise HTTPException(status_code=404, detail="Not found.")
    passages = get_passages_for_page(
        file_name=file,
        page_number=page,
        user_id=None if demo else current_user["id"],
        subject_id=subject_id,
        source_id=source_id,
    )
    if not passages and not subject_id and not source_id and is_demo_mode() and not get_all_documents():
        passages = demo_corpus.passages(file, page)
    if not passages:
        raise HTTPException(status_code=404, detail="Not found.")
    return passages


@app.post("/search", response_model=SearchResponse)
def search_endpoint(payload: SearchRequest):
    """Search stored course document chunks by vector similarity."""
    results = search(question=payload.question, k=payload.k)
    formatted = [
        SearchResultItem(
            file_name=r["file_name"],
            page_number=r["page_number"],
            text=r["text"],
            score=r["score"],
            chunk_index=r.get("chunk_index"),
            upload_date=r.get("upload_date"),
        )
        for r in results
    ]
    return SearchResponse(
        query=payload.question,
        k=payload.k,
        results=formatted,
    )


@app.post("/ask", response_model=AskResponse)
def ask_endpoint(payload: AskRequest, request: Request):
    """Answer a question using retrieved passages, citations, and support checks."""
    check_ask_rate_limit(get_client_ip(request))
    try:
        result = answer_question(question=payload.question, k=payload.k)
    except LLMServiceError as exc:
        detail = ("The AI service has reached its usage limit. Please try again later."
                  if exc.category == "quota" else "The AI service is temporarily unavailable. Please try again.")
        raise HTTPException(status_code=503, detail=detail) from exc
    return AskResponse(**result)


@app.post("/upload", response_model=UploadResponse)
async def upload_endpoint(
    file: UploadFile = File(...),
):
    """Upload and ingest a course PDF document (capped at configurable 50 MB; disabled in demo mode)."""
    if is_demo_mode():
        raise HTTPException(
            status_code=403,
            detail="Upload is disabled in demo mode.",
        )

    if not file.filename or not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Only PDF files are supported.")

    try:
        content = await _read_upload_capped(file, MAX_UPLOAD_SIZE_BYTES)
        if content is None:
            limit_mb = MAX_UPLOAD_SIZE_BYTES // (1024 * 1024)
            raise HTTPException(
                status_code=413,
                detail=f"File size exceeds the {limit_mb} MB limit.",
            )

        async with _INGEST_SLOT:
            chunk_count = await run_in_threadpool(_ingest_pdf_locked, content, file.filename)
        return UploadResponse(
            file_name=file.filename,
            chunks_stored=chunk_count,
            message=f"Successfully ingested {chunk_count} chunk(s).",
        )
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Failed to process uploaded PDF '{file.filename}': {e}", exc_info=True)
        raise HTTPException(
            status_code=500,
            detail="An error occurred while processing the uploaded file.",
        )


# ============================================================================
# AUTHENTICATION ENDPOINTS
# ============================================================================

@app.post("/auth/register", response_model=AuthResponse)
def register_endpoint(payload: RegisterRequest):
    email = payload.email.lower().strip()
    if not email or "@" not in email:
        raise HTTPException(status_code=400, detail="Valid email address is required.")
    if email.endswith("@notebookspace.local"):
        # Reserved for guest workspaces and the demo account, which the app recognises by address.
        raise HTTPException(status_code=400, detail="This email domain is reserved. Please use your own email address.")

    existing = get_user_by_email(email)
    if existing:
        raise HTTPException(status_code=409, detail="An account with this email already exists.")

    pw_hash = hash_password(payload.password)
    try:
        user = create_user(email=email, password_hash=pw_hash)
    except psycopg.errors.UniqueViolation:
        # Two sign-ups for one address at once: the second loses the insert race.
        raise HTTPException(status_code=409, detail="An account with this email already exists.")
    token = create_user_session(user["id"])
    return AuthResponse(token=token, user=user)


@app.post("/auth/login", response_model=AuthResponse)
def login_endpoint(payload: LoginRequest):
    email = payload.email.lower().strip()
    if email == DEMO_USER_EMAIL.lower() and not is_demo_login_allowed():
        raise HTTPException(
            status_code=403,
            detail="Shared demo account login is disabled in production. Please register or sign in with your personal account.",
        )
    user = get_user_by_email(email)
    if not user or not verify_password(payload.password, user["password_hash"]):
        raise HTTPException(status_code=401, detail="Invalid email or password.")

    token = create_user_session(user["id"])
    return AuthResponse(token=token, user={"id": user["id"], "email": user["email"]})


@app.post("/auth/demo-login", response_model=AuthResponse)
def demo_login_endpoint():
    """Convenient instant sign-in with the demo account (disabled by default in production)."""
    if not is_demo_login_allowed():
        raise HTTPException(
            status_code=403,
            detail="Shared writable demo login is disabled in production. Please register or sign in with your own account.",
        )
    user = get_or_create_demo_user()
    token = create_user_session(user["id"])
    return AuthResponse(token=token, user={"id": user["id"], "email": user["email"]})


@app.get("/auth/config")
def auth_config_endpoint():
    """Return public authentication capability flags."""
    return {
        "allow_demo_login": is_demo_login_allowed(),
        "demo_mode": is_demo_mode(),
    }


@app.post("/auth/guest-session", response_model=AuthResponse)
def guest_session_endpoint(request: Request):
    """Automatically creates an isolated private guest workspace session for this browser."""
    check_guest_session_rate_limit(get_client_ip(request))
    user, token = create_guest_user_and_session()
    return AuthResponse(token=token, user={"id": user["id"], "email": "Guest Workspace"})


@app.get("/auth/me")
def me_endpoint(current_user: dict[str, Any] = Depends(get_current_user)):
    return current_user


@app.post("/auth/logout")
def logout_endpoint(current_user: dict[str, Any] = Depends(get_current_user)):
    delete_session(current_user["token"])
    return {"message": "Successfully logged out."}


# ============================================================================
# SUBJECT MANAGEMENT ENDPOINTS
# ============================================================================

@app.get("/subjects")
def get_subjects_endpoint(
    include_archived: bool = Query(False),
    search: Optional[str] = Query(None),
    sort_by: str = Query("updated_at"),
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    return get_subjects_for_user(
        user_id=current_user["id"],
        include_archived=include_archived,
        search=search,
        sort_by=sort_by,
    )


@app.post("/subjects")
def create_subject_endpoint(
    payload: SubjectCreateRequest,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    settings = validate_subject_settings(payload.settings)
    with subject_creation(current_user["id"]) as count:
        _check_subject_limit(count)
        return create_subject(
            user_id=current_user["id"],
            name=payload.name,
            course_code=payload.course_code,
            description=payload.description,
            settings=settings,
        )


def _check_subject_limit(count: int) -> None:
    if count >= 10:
        raise HTTPException(
            status_code=400,
            detail="Portfolio deployment limit reached: maximum 10 subjects per guest workspace.",
        )


@app.get("/subjects/{subject_id}")
def get_subject_endpoint(
    subject_id: str,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    subj = get_subject_by_id(user_id=current_user["id"], subject_id=subject_id)
    if not subj:
        raise HTTPException(status_code=404, detail="Subject not found.")
    return subj


@app.put("/subjects/{subject_id}")
def update_subject_endpoint(
    subject_id: str,
    payload: SubjectUpdateRequest,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    settings = validate_subject_settings(payload.settings)
    updated = update_subject(
        user_id=current_user["id"],
        subject_id=subject_id,
        name=payload.name,
        course_code=payload.course_code,
        description=payload.description,
        is_archived=payload.is_archived,
        settings=settings,
    )
    if not updated:
        raise HTTPException(status_code=404, detail="Subject not found.")
    return updated


@app.delete("/subjects/{subject_id}")
def delete_subject_endpoint(
    subject_id: str,
    expected_updated_at: AwareDatetime | None = None,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    deleted = delete_subject(
        user_id=current_user["id"], subject_id=subject_id, expected_updated_at=expected_updated_at,
    )
    if not deleted:
        if expected_updated_at and get_subject_by_id(user_id=current_user["id"], subject_id=subject_id):
            raise HTTPException(status_code=409, detail="This notebook changed. Review it before deleting it.")
        raise HTTPException(status_code=404, detail="Subject not found.")
    invalidate_retrieval_map_cache(subject_id)
    return {"message": "Subject successfully deleted."}


@app.post("/subjects/{subject_id}/archive")
def archive_subject_endpoint(
    subject_id: str,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    updated = update_subject(
        user_id=current_user["id"],
        subject_id=subject_id,
        is_archived=True,
    )
    if not updated:
        raise HTTPException(status_code=404, detail="Subject not found.")
    return updated


@app.post("/subjects/{subject_id}/restore")
def restore_subject_endpoint(
    subject_id: str,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    updated = update_subject(
        user_id=current_user["id"],
        subject_id=subject_id,
        is_archived=False,
    )
    if not updated:
        raise HTTPException(status_code=404, detail="Subject not found.")
    return updated


@app.get("/subjects/{subject_id}/starter-questions")
def get_starter_questions_endpoint(
    subject_id: str,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    subj = get_subject_by_id(user_id=current_user["id"], subject_id=subject_id)
    if not subj:
        raise HTTPException(status_code=404, detail="Subject not found.")

    sources = get_sources_for_subject(user_id=current_user["id"], subject_id=subject_id)
    ready_sources = [s for s in sources if s["status"] == "ready"]

    # Never fabricate course details for an empty subject
    if not ready_sources:
        return []

    # Propose grounded starter questions tailored to the ready sources
    questions: list[str] = []
    titles = [s["title"] for s in ready_sources]

    has_syllabus = any("syllabus" in t.lower() for t in titles)
    has_exam = any("exam" in t.lower() or "guide" in t.lower() for t in titles)
    has_schedule = any("schedule" in t.lower() or "lecture" in t.lower() for t in titles)
    has_assignment = any("assignment" in t.lower() or "project" in t.lower() for t in titles)

    if has_syllabus:
        questions.append("What is the grading breakdown and policy outlined in the syllabus?")
    if has_exam:
        questions.append("What are the exam dates, rules, and allowed materials?")
    if has_schedule:
        questions.append("When and where does the class meet, and what is the weekly schedule?")
    if has_assignment:
        questions.append("What are the requirements and deadlines for the assignments?")

    # Fallback to general inquiries referencing the specific document titles
    if len(questions) < 3:
        for s in ready_sources:
            q = f"What are the main topics and concepts discussed in {s['title']}?"
            if q not in questions:
                questions.append(q)
            if len(questions) >= 3:
                break

    return questions[:4]


_SAMPLE_SYLLABUS_LATE_POLICY = (
    "Late Policy: Assignments submitted after the deadline will incur a penalty of 10 percent per day "
    "for up to 3 days. Submissions more than 3 days late will receive zero credit."
)
_SAMPLE_ANNOUNCEMENT_FILE = "announcement_week4.md"
_SAMPLE_ANNOUNCEMENT_EXCERPT = (
    "Update to the late policy: effective this week, assignments submitted after the deadline "
    "incur a penalty of 5 percent per day for up to 3 days, replacing the 10 percent per day in the syllabus."
)
_SAMPLE_ANNOUNCEMENT = (
    "--- Page 1 ---\n"
    "Week 4 Announcement - CS 401\n"
    + _SAMPLE_ANNOUNCEMENT_EXCERPT
    + " Submissions more than 3 days late still receive zero credit.\n"
)


@app.post("/subjects/sample")
def create_sample_subject_endpoint(
    replace_subject_id: UUID | None = None,
    expected_updated_at: AwareDatetime | None = None,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    """Create both sample sources and the cited conversation in one transaction."""
    user_id = current_user["id"]
    _enforce_rate_limit(sample_history, user_id, 10, "Too many sample requests. Try again in a minute.")
    try:
        with _INGEST_LOCK, subject_creation(user_id) as count:
            if replace_subject_id:
                previous = get_subject_by_id(user_id=user_id, subject_id=replace_subject_id)
                if not previous or previous["name"] != _SAMPLE_NAME or previous["course_code"] != "CS 401":
                    raise HTTPException(status_code=404, detail="Sample notebook not found.")
                revision = datetime.fromisoformat(previous["updated_at"])
                if expected_updated_at and expected_updated_at != revision:
                    raise HTTPException(status_code=409, detail="This sample changed. Review it before resetting it.")
            _check_subject_limit(count - int(replace_subject_id is not None))
            result = _build_sample(current_user)
            if not result or result["source_count"] != 2:
                raise RuntimeError("Sample sources incomplete")
            # Building the replacement can take seconds. Roll back the entire
            # replacement if the original changed while we prepared it.
            if replace_subject_id and not delete_subject(
                user_id=user_id, subject_id=replace_subject_id, expected_updated_at=revision,
            ):
                raise HTTPException(status_code=409, detail="This sample changed. Review it before resetting it.")
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception("Failed to prepare sample notebook")
        raise HTTPException(status_code=503, detail="Could not prepare the sample notebook. Please try again.") from exc
    if replace_subject_id:
        invalidate_retrieval_map_cache(str(replace_subject_id))
    return result


_SAMPLE_NAME = "CS 401: Systems Programming (Sample)"


def _build_sample(current_user: dict[str, Any]) -> dict[str, Any]:

    subj = create_subject(
        user_id=current_user["id"],
        name=_SAMPLE_NAME,
        course_code="CS 401",
        description="Sample course materials with interactive citations and 2D retrieval projection.",
    )
    subject_id = subj["id"]

    # 1. Ingest the syllabus from the embedded text below. It is deliberately not read from
    # docs/sample_docs/syllabus.pdf: *.pdf is gitignored (so deploys never have that file) and
    # its wording differs from the cited excerpt, so file vs. fallback would disagree.
    synthetic_text = (
        "--- Page 1 ---\n"
        "CS 401: Advanced Systems Programming - Course Syllabus\n"
        "Instructor: Dr. Alex Mercer. Office hours: Tuesdays and Thursdays 2-4 PM.\n\n"
        "--- Page 2 ---\n"
        "Grading Breakdown and Course Policies\n"
        f"{_SAMPLE_SYLLABUS_LATE_POLICY}\n"
        "Midterm Examination: 25 percent of total grade.\n"
    )
    content = synthetic_text.encode("utf-8")
    file_hash = hashlib.sha256(content).hexdigest()
    pages = _pages_from_saved_content(synthetic_text, "syllabus.pdf")

    src = create_source(
        user_id=current_user["id"],
        subject_id=subject_id,
        title="syllabus.pdf",
        file_name="syllabus.pdf",
        source_type="pdf",
        file_hash=file_hash,
        status="processing",
    )

    _process_and_store_source(
        user_id=current_user["id"],
        subject_id=subject_id,
        source_id=src["id"],
        version=1,
        pages=pages,
    )

    # 1b. A second, newer source that changes the late penalty, so the sample shows a real
    # cross-document conflict (the "Cross-Source Evidence Check") instead of a single citation.
    announcement_bytes = _SAMPLE_ANNOUNCEMENT.encode("utf-8")
    announcement = create_source(
        user_id=current_user["id"],
        subject_id=subject_id,
        title=_SAMPLE_ANNOUNCEMENT_FILE,
        file_name=_SAMPLE_ANNOUNCEMENT_FILE,
        source_type="markdown",
        file_hash=hashlib.sha256(announcement_bytes).hexdigest(),
        status="processing",
    )
    _process_and_store_source(
        user_id=current_user["id"],
        subject_id=subject_id,
        source_id=announcement["id"],
        version=1,
        pages=_pages_from_saved_content(_SAMPLE_ANNOUNCEMENT, _SAMPLE_ANNOUNCEMENT_FILE),
    )
    sample_source_ids = [src["id"], announcement["id"]]

    # 2. Suggested question & conversation with clickable citations
    conv = create_conversation(
        user_id=current_user["id"],
        subject_id=subject_id,
        title="Late submission policy",
    )
    question = "What is the late submission policy?"
    save_message(
        user_id=current_user["id"],
        conversation_id=conv["id"],
        role="user",
        content=question,
    )

    # Compute real retrieved chunks with real scores, IDs, and positions
    real_retrieved = search_scoped(
        question=question,
        user_id=current_user["id"],
        subject_id=subject_id,
        selected_source_ids=sample_source_ids,
        k=3,
    )

    syllabus_claim = "10 percent per day"
    announcement_claim = "5 percent per day"
    save_message(
        user_id=current_user["id"],
        conversation_id=conv["id"],
        role="assistant",
        content=(
            "**[Sample Answer]** The syllabus sets the late penalty at "
            f"{syllabus_claim} for up to 3 days [syllabus.pdf p.2], but the week 4 announcement "
            f"updates it to {announcement_claim} [{_SAMPLE_ANNOUNCEMENT_FILE} p.1]. "
            "The two sources disagree; the announcement is the newer one."
        ),
        model="Sample",
        citations=[
            {
                "file": "syllabus.pdf",
                "page": 2,
                "source_id": src["id"],
                "source_version": 1,
                "excerpt": _SAMPLE_SYLLABUS_LATE_POLICY,
            },
            {
                "file": _SAMPLE_ANNOUNCEMENT_FILE,
                "page": 1,
                "source_id": announcement["id"],
                "source_version": 1,
                "excerpt": _SAMPLE_ANNOUNCEMENT_EXCERPT,
            },
        ],
        conflicts=[
            {
                "topic": "Late penalty",
                "claims": [
                    {"file": "syllabus.pdf", "page": 2, "value": syllabus_claim, "source_id": src["id"], "source_version": 1},
                    {"file": _SAMPLE_ANNOUNCEMENT_FILE, "page": 1, "value": announcement_claim, "source_id": announcement["id"], "source_version": 1},
                ],
            }
        ],
        conflict_detected=True,
        retrieved=real_retrieved,
        selected_source_ids=sample_source_ids,
        source_versions={src["id"]: 1, announcement["id"]: 1},
    )

    return get_subject_by_id(user_id=current_user["id"], subject_id=subject_id)


# ============================================================================
# SOURCE MANAGEMENT ENDPOINTS
# ============================================================================

# Parsing and embedding are CPU-heavy. On a small instance, running them on the event
# loop starves the health check and the host restarts the server mid-upload, so the
# async upload routes hand this work to a worker thread, and one file is ingested at a
# time. Re-entrant because the parse helpers below call _process_and_store_source.
# Async routes also wait for _INGEST_SLOT on the event loop before taking a worker
# thread, so queued uploads don't tie up the threadpool that sync routes share.
_INGEST_LOCK = threading.RLock()
_INGEST_SLOT = asyncio.Semaphore(1)


def _upload_source_type(ext: str) -> str:
    return "pdf" if ext == ".pdf" else "markdown" if ext in (".md", ".markdown") else "txt"


def _ingest_pdf_locked(content: bytes, file_name: str) -> int:
    with _INGEST_LOCK:
        return ingest_pdf(source=io.BytesIO(content), file_name=file_name)


def _parse_uploaded_pages(content: bytes, ext: str, file_name: str) -> list[tuple[str, int, str]]:
    if ext == ".pdf":
        return parse_pdf_source(source=io.BytesIO(content), file_name=file_name)
    return parse_text_source(content=content.decode("utf-8", errors="replace"), file_name=file_name)


def _parse_and_store_upload(
    user_id: str,
    subject_id: str,
    source_id: str,
    version: int,
    content: bytes,
    ext: str,
    file_name: str,
    processing_revision: str,
) -> None:
    with _INGEST_LOCK:
        pages = _parse_uploaded_pages(content, ext, file_name)
        _process_and_store_source(
            user_id=user_id,
            subject_id=subject_id,
            source_id=source_id,
            version=version,
            pages=pages,
            processing_revision=processing_revision,
        )


def _process_and_store_source(
    user_id: str,
    subject_id: str,
    source_id: str,
    version: int,
    pages: list[tuple[str, int, str]],
    *,
    processing_revision: str | None = None,
    title: str | None = None,
) -> None:
    with _INGEST_LOCK:
        chunks, embeddings = _prepare_index(pages)
        # Match the lock order of a removal or replacement. Do not hold this
        # lock while reading a file, downloading a link or running the model.
        with source_allocation(user_id, subject_id) as count:
            if count is None:
                raise SourceChangedError
            _publish_source(
                user_id, subject_id, source_id, version, pages, chunks, embeddings,
                processing_revision=processing_revision, title=title,
            )
        invalidate_retrieval_map_cache(subject_id)


def _prepare_index(pages: list[tuple[str, int, str]]) -> tuple[list[Chunk], list[list[float]]]:
    chunks = chunk_pages(pages)
    if not chunks:
        raise SourceInputError("This source has no readable text.")
    return chunks, embed_batch([c.text for c in chunks])


def _publish_source(
    user_id: str, subject_id: str, source_id: str, version: int,
    pages: list[tuple[str, int, str]], chunks: list[Chunk], embeddings: list[list[float]],
    *, file_name: str | None = None, file_hash: str | None = None,
    source_type: str | None = None, title: str | None = None,
    processing_revision: str | None = None,
) -> None:
    """Store the complete index and its matching source in the caller's transaction."""
    store_source_chunks(
        user_id=user_id, subject_id=subject_id, source_id=source_id, source_version=version,
        chunks=chunks, embeddings=embeddings,
    )
    update_source_status(
        source_id=source_id, status="ready", page_count=len(pages),
        word_count=sum(c.word_count for c in chunks),
        raw_content="\n\n".join(f"--- Page {p[1]} ---\n{p[2]}" for p in pages),
        version=version, file_name=file_name, file_hash=file_hash, source_type=source_type, title=title,
        processing_revision=processing_revision,
    )


def _stale_processing_minutes() -> int:
    try:
        return max(1, int(os.getenv("STALE_PROCESSING_MINUTES", "10")))
    except ValueError:
        return 10


_PAGE_MARKER = re.compile(r"^--- Page (\d+) ---\n", re.MULTILINE)


def _pages_from_saved_content(raw: str, file_name: str) -> list[tuple[str, int, str]]:
    """Rebuild pages from a source's saved text: either stored page blocks or the original pasted text."""
    parts = _PAGE_MARKER.split(raw)
    if len(parts) >= 3 and not parts[0].strip():
        pages = [
            (file_name, int(parts[i]), parts[i + 1].strip())
            for i in range(1, len(parts) - 1, 2)
            if parts[i + 1].strip()
        ]
        if pages:
            return pages
    return parse_text_source(content=raw, file_name=file_name)


@app.get("/subjects/{subject_id}/sources")
def get_sources_endpoint(
    subject_id: str,
    search: Optional[str] = Query(None),
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    subj = get_subject_by_id(user_id=current_user["id"], subject_id=subject_id)
    if not subj:
        raise HTTPException(status_code=404, detail="Subject not found.")
    fail_stale_processing_sources(
        user_id=current_user["id"], subject_id=subject_id, max_age_minutes=_stale_processing_minutes()
    )
    return get_sources_for_subject(user_id=current_user["id"], subject_id=subject_id, search=search)


_FILE_EXTENSIONS = {".pdf", ".txt", ".md", ".markdown"}
_UNSUPPORTED_FILE = "Unsupported format. Only PDF, TXT, and Markdown (.md) files are supported."


def _check_source_limit(count: int | None) -> None:
    if count is None:
        raise HTTPException(status_code=404, detail="Subject not found.")
    if count >= 15:
        raise HTTPException(status_code=400, detail="Portfolio deployment limit reached: maximum 15 materials per subject.")


def _check_unique_source(
    user_id: str, subject_id: str, file_name: str, file_hash: str | None,
    *, source_url: str | None = None, exclude_source_id: str | None = None,
) -> None:
    # Called inside source_allocation so a conflicting writer cannot claim
    # the same file between this check and the new processing status.
    duplicate = check_duplicate_source(
        user_id, subject_id, file_name, file_hash, exclude_source_id=exclude_source_id, source_url=source_url,
    )
    if duplicate:
        kind = "link" if source_url else "name or content"
        raise HTTPException(
            status_code=409,
            detail=f"A source with this {kind} ('{duplicate['title']}') already exists in this subject.",
        )


def _reserve_source(
    user_id: str, subject_id: str, title: str, file_name: str, source_type: str,
    *, file_hash: str | None = None, raw_content: str | None = None, source_url: str | None = None,
    error_message: str | None = None,
) -> dict[str, Any]:
    with source_allocation(user_id, subject_id) as count:
        _check_source_limit(count)
        if not error_message:
            _check_unique_source(user_id, subject_id, file_name, file_hash, source_url=source_url)
        return create_source(
            user_id=user_id, subject_id=subject_id, title=title, file_name=file_name,
            source_type=source_type, source_url=source_url, file_hash=file_hash, raw_content=raw_content,
            status="failed" if error_message else "processing", error_message=error_message,
        )


def _source_failure(exc: Exception) -> str:
    # Database and model exceptions can include internal paths or the submitted text.
    if isinstance(exc, SourceInputError):
        return str(exc)
    logger.error("Source processing failed (%s)", type(exc).__name__)
    return "Could not process this source. Please try again or replace the file."


def _finish_source(
    user_id: str, source_id: str, failure: Exception | None = None, *, processing_revision: str | None = None,
) -> dict[str, Any]:
    if isinstance(failure, SourceChangedError):
        raise failure
    if failure:
        update_source_status(
            source_id=source_id, status="failed", error_message=_source_failure(failure),
            processing_revision=processing_revision,
        )
    result = get_source_by_id(user_id=user_id, source_id=source_id)
    if not result:
        raise HTTPException(status_code=404, detail="Source not found.")
    return result


async def _read_source_upload(file: UploadFile, ext: str) -> bytes:
    max_size = MAX_UPLOAD_SIZE_BYTES if ext == ".pdf" else MAX_TEXT_SIZE_BYTES
    content = await _read_upload_capped(file, max_size)
    if content is None:
        limit_mb = max_size // (1024 * 1024)
        raise HTTPException(status_code=413, detail=f"File exceeds maximum allowed size ({limit_mb} MB).")
    return content


@app.post("/subjects/{subject_id}/sources/upload")
async def upload_source_endpoint(
    subject_id: str,
    file: UploadFile = File(...),
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    user_id = current_user["id"]
    filename = file.filename or "uploaded_file"
    ext = Path(filename).suffix.lower()
    if ext not in _FILE_EXTENSIONS:
        return await run_in_threadpool(
            _reserve_source, user_id, subject_id, filename, filename, "doc", error_message=_UNSUPPORTED_FILE,
        )
    content = await _read_source_upload(file, ext)

    def ingest() -> dict[str, Any]:
        src = _reserve_source(
            user_id, subject_id, filename, filename, _upload_source_type(ext),
            file_hash=hashlib.sha256(content).hexdigest(),
        )
        try:
            _parse_and_store_upload(user_id, subject_id, src["id"], 1, content, ext, filename, src["updated_at"])
        except Exception as exc:
            return _finish_source(user_id, src["id"], exc, processing_revision=src["updated_at"])
        return _finish_source(user_id, src["id"])

    async with _INGEST_SLOT:
        return await run_in_threadpool(ingest)


@app.post("/subjects/{subject_id}/sources/paste")
def paste_source_endpoint(
    subject_id: str,
    payload: SourcePasteRequest,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    user_id = current_user["id"]
    title = payload.title.strip()
    text = payload.text.strip()
    src = _reserve_source(
        user_id, subject_id, title, f"{title}.txt", "pasted",
        file_hash=hashlib.sha256(text.encode("utf-8")).hexdigest(), raw_content=text,
    )
    try:
        pages = parse_text_source(content=text, file_name=title)
        _process_and_store_source(
            user_id=user_id, subject_id=subject_id, source_id=src["id"], version=1, pages=pages,
            processing_revision=src["updated_at"],
        )
    except Exception as exc:
        return _finish_source(user_id, src["id"], exc, processing_revision=src["updated_at"])
    return _finish_source(user_id, src["id"])


@app.post("/subjects/{subject_id}/sources/url")
def url_source_endpoint(
    subject_id: str,
    payload: SourceUrlRequest,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    user_id = current_user["id"]
    raw_url = payload.url.strip()
    placeholder = (payload.title or "").strip() or raw_url
    src = _reserve_source(user_id, subject_id, placeholder, placeholder, "url", source_url=raw_url)
    try:
        resolved_title, pages = fetch_and_parse_url(url=raw_url, title=(payload.title or "").strip() or None)
        _process_and_store_source(
            user_id=user_id, subject_id=subject_id, source_id=src["id"], version=1, pages=pages,
            processing_revision=src["updated_at"], title=resolved_title,
        )
    except SourceChangedError:
        raise
    except Exception as exc:
        # A refused link must not leave a dead row or consume a source slot.
        if not delete_source(user_id=user_id, source_id=src["id"], processing_revision=src["updated_at"]):
            raise SourceChangedError from exc
        raise HTTPException(status_code=400 if isinstance(exc, SourceInputError) else 503, detail=_source_failure(exc)) from exc
    return _finish_source(user_id, src["id"])


@app.get("/subjects/{subject_id}/sources/{source_id}")
def get_source_detail_endpoint(
    subject_id: str,
    source_id: str,
    include_passages: bool = Query(True),
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    src = get_source_by_id(user_id=current_user["id"], source_id=source_id, include_raw_content=True)
    if not src or src["subject_id"] != subject_id:
        raise HTTPException(status_code=404, detail="Source not found.")

    # The source reader only needs raw_content. Chunks are sent twice (text and
    # chunk_text) and overlap, so leaving them out cuts the response about 3.4x.
    src["passages"] = (
        get_source_passages(user_id=current_user["id"], source_id=source_id)
        if include_passages
        else []
    )
    return src


def _reviewed_source(
    user_id: str, subject_id: str, source_id: str, expected_updated_at: datetime | None,
    *, include_text: bool = False,
) -> dict[str, Any]:
    src = get_source_by_id(user_id=user_id, source_id=source_id, include_raw_content=include_text)
    if not src or src["subject_id"] != subject_id:
        raise HTTPException(status_code=404, detail="Source not found.")
    if expected_updated_at is not None and datetime.fromisoformat(src["updated_at"]) != expected_updated_at:
        raise SourceChangedError
    return src


@app.put("/subjects/{subject_id}/sources/{source_id}")
def rename_source_endpoint(
    subject_id: str,
    source_id: str,
    payload: SourceRenameRequest,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    user_id = current_user["id"]
    with source_allocation(user_id, subject_id):
        current = _reviewed_source(user_id, subject_id, source_id, payload.expected_updated_at)
        if current["status"] in {"processing", "uploading"}:
            raise HTTPException(status_code=409, detail="This source is still processing. Please try again shortly.")
        updated = update_source_title(user_id=user_id, source_id=source_id, title=payload.title)
    if not updated or updated["subject_id"] != subject_id:
        raise HTTPException(status_code=404, detail="Source not found.")
    invalidate_retrieval_map_cache(subject_id)
    return updated


@app.delete("/subjects/{subject_id}/sources/{source_id}")
def delete_source_endpoint(
    subject_id: str,
    source_id: str,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
    expected_updated_at: AwareDatetime | None = None,
):
    user_id = current_user["id"]
    with source_allocation(user_id, subject_id):
        _reviewed_source(user_id, subject_id, source_id, expected_updated_at)
        deleted = delete_source(user_id=user_id, source_id=source_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Source not found.")
    invalidate_retrieval_map_cache(subject_id)
    return {"message": "Source successfully deleted."}


def _source_for_change(
    user_id: str, subject_id: str, source_id: str, count: int | None, *, include_text: bool = False,
    expected_updated_at: datetime | None = None,
) -> dict[str, Any]:
    if count is None:
        raise HTTPException(status_code=404, detail="Source not found.")
    src = _reviewed_source(user_id, subject_id, source_id, expected_updated_at, include_text=include_text)
    if src["status"] in {"processing", "uploading"}:
        raise HTTPException(status_code=409, detail="This source is still processing. Please try again shortly.")
    if src["status"] == "failed":
        _check_source_limit(count)
    return src


@app.post("/subjects/{subject_id}/sources/{source_id}/retry")
def retry_source_endpoint(
    subject_id: str,
    source_id: str,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
    expected_updated_at: AwareDatetime | None = None,
):
    user_id = current_user["id"]
    fail_stale_processing_sources(user_id=user_id, subject_id=subject_id, max_age_minutes=_stale_processing_minutes())
    with source_allocation(user_id, subject_id) as count:
        src = _source_for_change(
            user_id, subject_id, source_id, count, include_text=True, expected_updated_at=expected_updated_at,
        )
        is_url = src["source_type"] == "url" and bool(src.get("source_url"))
        if not is_url and (src["status"] != "failed" or not (src.get("raw_content") or "").strip()):
            raise HTTPException(
                status_code=400,
                detail="This source has no saved text to retry from. For uploaded files, use Replace.",
            )
        _check_unique_source(
            user_id, subject_id, src["file_name"], src["file_hash"],
            source_url=src["source_url"], exclude_source_id=source_id,
        )
        revision = update_source_status(source_id=source_id, status="processing")

    try:
        if is_url:
            _, pages = fetch_and_parse_url(url=src["source_url"], title=src["title"])
        else:
            name = src["title"] if src["source_type"] == "pasted" else src["file_name"]
            pages = _pages_from_saved_content(src["raw_content"], name)
        _process_and_store_source(
            user_id=user_id, subject_id=subject_id, source_id=source_id,
            version=src["version"] + int(is_url), pages=pages, processing_revision=revision,
        )
    except Exception as exc:
        return _finish_source(user_id, source_id, exc, processing_revision=revision)
    return _finish_source(user_id, source_id)


@app.put("/subjects/{subject_id}/sources/{source_id}/replace")
async def replace_reviewed_source(
    subject_id: str,
    source_id: str,
    expected_updated_at: AwareDatetime = Form(...),
    file: UploadFile = File(...),
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    """Leave the original usable until a complete replacement can be committed."""
    user_id = current_user["id"]
    original = await run_in_threadpool(_reviewed_source, user_id, subject_id, source_id, expected_updated_at)
    if original["status"] in {"processing", "uploading"}:
        raise HTTPException(status_code=409, detail="This source is still processing. Please try again shortly.")
    filename = file.filename or original["file_name"]
    ext = Path(filename).suffix.lower()
    if ext not in _FILE_EXTENSIONS:
        raise HTTPException(status_code=400, detail=_UNSUPPORTED_FILE)
    content = await _read_source_upload(file, ext)

    def replace() -> dict[str, Any]:
        file_hash = hashlib.sha256(content).hexdigest()
        with _INGEST_LOCK:
            try:
                # Parsing and embedding can be slow. The notebook stays writable.
                pages = _parse_uploaded_pages(content, ext, filename)
                chunks, embeddings = _prepare_index(pages)
                # Check the revision again after this work. All user changes to
                # sources take the same notebook lock before publishing.
                with source_allocation(user_id, subject_id) as count:
                    src = _source_for_change(
                        user_id, subject_id, source_id, count, expected_updated_at=expected_updated_at,
                    )
                    _check_unique_source(user_id, subject_id, filename, file_hash, exclude_source_id=source_id)
                    _publish_source(
                        user_id, subject_id, source_id, src["version"] + 1, pages, chunks, embeddings,
                        file_name=filename, file_hash=file_hash, source_type=_upload_source_type(ext),
                        title=filename if src["title"] == src["file_name"] else None,
                    )
                    result = _finish_source(user_id, source_id)
            except (HTTPException, SourceChangedError):
                raise
            except SourceInputError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            except Exception as exc:
                logger.error("Source replacement failed (%s)", type(exc).__name__)
                raise HTTPException(status_code=503, detail="Could not replace this source. Please try again.") from exc
        invalidate_retrieval_map_cache(subject_id)
        return result

    async with _INGEST_SLOT:
        return await run_in_threadpool(replace)


# The earlier import API creates a failed file row on an unreadable upload.
# Use a distinct method above so older servers cannot silently ignore the guard.
@app.post("/subjects/{subject_id}/sources/{source_id}/replace", deprecated=True)
async def replace_source_endpoint(
    subject_id: str,
    source_id: str,
    file: UploadFile = File(...),
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    user_id = current_user["id"]
    original = await run_in_threadpool(get_source_by_id, user_id=user_id, source_id=source_id)
    if not original or original["subject_id"] != subject_id:
        raise HTTPException(status_code=404, detail="Source not found.")
    filename = file.filename or original["file_name"]
    ext = Path(filename).suffix.lower()
    supported = ext in _FILE_EXTENSIONS
    content = await _read_source_upload(file, ext) if supported else b""

    def replace() -> dict[str, Any]:
        file_hash = hashlib.sha256(content).hexdigest()
        with source_allocation(user_id, subject_id) as count:
            src = _source_for_change(user_id, subject_id, source_id, count)
            if supported:
                _check_unique_source(user_id, subject_id, filename, file_hash, exclude_source_id=source_id)
            # A replacement, even an unreadable one, must never retry a previous
            # URL or expose text and passages belonging to the old file.
            revision = update_source_status(
                source_id=source_id, status="processing" if supported else "failed",
                error_message=None if supported else _UNSUPPORTED_FILE,
                source_type=_upload_source_type(ext) if supported else "doc",
                raw_content="", file_name=filename, file_hash=file_hash, word_count=0, page_count=0,
                title=filename if src["title"] == src["file_name"] else None,
            )
        invalidate_retrieval_map_cache(subject_id)
        if supported:
            try:
                _parse_and_store_upload(
                    user_id, subject_id, source_id, src["version"] + 1, content, ext, filename, revision,
                )
            except Exception as exc:
                return _finish_source(user_id, source_id, exc, processing_revision=revision)
        return _finish_source(user_id, source_id)

    async with _INGEST_SLOT:
        return await run_in_threadpool(replace)


# ============================================================================
# CONVERSATION & MESSAGE ENDPOINTS
# ============================================================================

@app.get("/subjects/{subject_id}/conversations")
def get_conversations_endpoint(
    subject_id: str,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    subj = get_subject_by_id(user_id=current_user["id"], subject_id=subject_id)
    if not subj:
        raise HTTPException(status_code=404, detail="Subject not found.")
    return get_conversations_for_subject(user_id=current_user["id"], subject_id=subject_id)


@app.post("/subjects/{subject_id}/conversations")
def create_conversation_endpoint(
    subject_id: str,
    payload: ConversationCreateRequest,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    subj = get_subject_by_id(user_id=current_user["id"], subject_id=subject_id)
    if not subj:
        raise HTTPException(status_code=404, detail="Subject not found.")
    title = payload.title.strip() if payload.title else "New Conversation"
    return create_conversation(user_id=current_user["id"], subject_id=subject_id, title=title)


@app.get("/subjects/{subject_id}/conversations/{conversation_id}")
def get_conversation_endpoint(
    subject_id: str,
    conversation_id: str,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    conv = get_conversation_by_id(user_id=current_user["id"], conversation_id=conversation_id)
    if not conv or conv["subject_id"] != subject_id:
        raise HTTPException(status_code=404, detail="Conversation not found.")
    return conv


@app.put("/subjects/{subject_id}/conversations/{conversation_id}")
def rename_conversation_endpoint(
    subject_id: str,
    conversation_id: str,
    payload: ConversationRenameRequest,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    existing = get_conversation_by_id(user_id=current_user["id"], conversation_id=conversation_id)
    if not existing or existing["subject_id"] != subject_id:
        raise HTTPException(status_code=404, detail="Conversation not found.")
    updated = update_conversation_title(
        user_id=current_user["id"],
        conversation_id=conversation_id,
        title=payload.title,
        expected_updated_at=payload.expected_updated_at,
    )
    if not updated or updated["subject_id"] != subject_id:
        raise HTTPException(status_code=404, detail="Conversation not found.")
    return updated


@app.delete("/subjects/{subject_id}/conversations/{conversation_id}")
def delete_conversation_endpoint(
    subject_id: str,
    conversation_id: str,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
    expected_updated_at: AwareDatetime | None = None,
):
    existing = get_conversation_by_id(user_id=current_user["id"], conversation_id=conversation_id)
    if not existing or existing["subject_id"] != subject_id:
        raise HTTPException(status_code=404, detail="Conversation not found.")
    deleted = delete_conversation(
        user_id=current_user["id"], conversation_id=conversation_id, expected_updated_at=expected_updated_at,
    )
    if not deleted:
        raise HTTPException(status_code=404, detail="Conversation not found.")
    return {"message": "Conversation successfully deleted."}


@app.get("/subjects/{subject_id}/conversations/{conversation_id}/messages")
def get_messages_endpoint(
    subject_id: str,
    conversation_id: str,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    conv = get_conversation_by_id(user_id=current_user["id"], conversation_id=conversation_id)
    if not conv or conv["subject_id"] != subject_id:
        raise HTTPException(status_code=404, detail="Conversation not found.")
    return get_messages_for_conversation(user_id=current_user["id"], conversation_id=conversation_id)


@app.post("/subjects/{subject_id}/conversations/{conversation_id}/messages")
def send_message_endpoint(
    subject_id: str,
    conversation_id: str,
    payload: MessageSendRequest,
    request: Request,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    subj = get_subject_by_id(user_id=current_user["id"], subject_id=subject_id)
    if not subj:
        raise HTTPException(status_code=404, detail="Subject not found.")

    conv = get_conversation_by_id(user_id=current_user["id"], conversation_id=conversation_id)
    if not conv or conv["subject_id"] != subject_id:
        raise HTTPException(status_code=404, detail="Conversation not found.")

    check_user_ask_rate_limit(current_user["id"])
    # The per-user limit alone resets with every new guest session; the per-address demo
    # limit that /ask uses covers notebook questions too.
    check_ask_rate_limit(get_client_ip(request))

    settings = subj.get("settings", {})

    asst_msg = answer_notebook_question(
        question=payload.question,
        conversation_id=conversation_id,
        user_id=current_user["id"],
        subject_id=subject_id,
        selected_source_ids=payload.selected_source_ids,
        settings=settings,
        is_retry=payload.is_retry,
        retry_message_id=payload.retry_message_id,
        request_id=payload.request_id,
    )
    return asst_msg


@app.post("/subjects/{subject_id}/conversations/{conversation_id}/turns/{request_id}/stop")
def stop_chat_turn(
    subject_id: str, conversation_id: str, request_id: UUID,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    if not _is_uuid(conversation_id):
        raise HTTPException(status_code=404, detail="Conversation not found.")
    result = change_requested_turn(current_user["id"], subject_id, conversation_id, request_id, remove=False)
    if result is None:
        raise HTTPException(status_code=404, detail="Question not found.")
    return result


@app.delete("/subjects/{subject_id}/conversations/{conversation_id}/turns/{request_id}")
def delete_requested_turn(
    subject_id: str, conversation_id: str, request_id: UUID,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    # Keep this separate from the bulk /messages DELETE. An older API must
    # never mistake a new client's single-turn request for clearing history.
    conv = get_conversation_by_id(user_id=current_user["id"], conversation_id=conversation_id)
    if not conv or conv["subject_id"] != subject_id:
        raise HTTPException(status_code=404, detail="Conversation not found.")
    return change_requested_turn(current_user["id"], subject_id, conversation_id, request_id, remove=True)


@app.post("/subjects/{subject_id}/conversations/{conversation_id}/messages/clear")
def clear_reviewed_history(
    subject_id: str,
    conversation_id: str,
    payload: ClearHistoryRequest,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    # A separate route keeps an older server from silently ignoring the
    # precondition and clearing messages the visitor has never seen.
    conv = get_conversation_by_id(user_id=current_user["id"], conversation_id=conversation_id)
    if not conv or conv["subject_id"] != subject_id:
        raise HTTPException(status_code=404, detail="Conversation not found.")
    count = clear_conversation_messages(
        user_id=current_user["id"], subject_id=subject_id, conversation_id=conversation_id,
        expected_message_ids=payload.expected_message_ids,
    )
    return {"deleted": count}


@app.delete("/subjects/{subject_id}/conversations/{conversation_id}/messages")
def clear_messages_endpoint(
    subject_id: str,
    conversation_id: str,
    message_ids: Optional[list[UUID]] = Query(None, max_length=2),
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    conv = get_conversation_by_id(user_id=current_user["id"], conversation_id=conversation_id)
    if not conv or conv["subject_id"] != subject_id:
        raise HTTPException(status_code=404, detail="Conversation not found.")
    count = clear_conversation_messages(
        user_id=current_user["id"], subject_id=subject_id, conversation_id=conversation_id,
        message_ids=[str(mid) for mid in message_ids] if message_ids is not None else None,
    )
    return {"deleted": count}


@app.delete("/subjects/{subject_id}/conversations/{conversation_id}/messages/{message_id}")
def delete_message_endpoint(
    subject_id: str,
    conversation_id: str,
    message_id: str,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    conv = get_conversation_by_id(user_id=current_user["id"], conversation_id=conversation_id)
    if not conv or str(conv.get("subject_id")) != str(subject_id):
        raise HTTPException(status_code=404, detail="Conversation not found.")
    ok = delete_message(
        user_id=current_user["id"],
        message_id=message_id,
        conversation_id=conversation_id,
    )
    if not ok:
        raise HTTPException(status_code=404, detail="Message not found.")
    return {"status": "success", "deleted": True}


@app.get("/subjects/{subject_id}/retrieval-map")
def get_retrieval_map_endpoint(
    subject_id: str,
    conversation_id: Optional[str] = Query(None),
    message_id: Optional[str] = Query(None),
    question: Optional[str] = Query(None),
    selected_source_ids: Optional[list[str]] = Query(None),
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    """
    Project chunks from selected sources into a 3D coordinate space via PCA.
    Optionally projects a question and computes raw cosine similarity, keyword-boosted score,
    matched terms, and whether the answer abstained.
    """
    user_id = current_user["id"]
    _enforce_rate_limit(retrieval_map_history, user_id, 30, "Too many retrieval views. Try again in a minute.")
    if not get_subject_by_id(user_id=user_id, subject_id=subject_id):
        raise HTTPException(status_code=404, detail="Subject not found.")

    all_msgs = []
    if conversation_id:
        conv = get_conversation_by_id(user_id=user_id, conversation_id=conversation_id)
        if not conv or conv["subject_id"] != subject_id:
            raise HTTPException(status_code=404, detail="Conversation not found.")
        all_msgs = get_messages_for_conversation(user_id=user_id, conversation_id=conversation_id)

    target_msg = next((
        m for m in reversed(all_msgs)
        if m["role"] == "assistant" and (not message_id or m["id"] == message_id)
    ), None)
    if message_id and not target_msg:
        raise HTTPException(status_code=404, detail="Message not found.")

    sources = get_sources_for_subject(user_id=user_id, subject_id=subject_id)
    ready = {s["id"]: s["version"] for s in sources if s["status"] == "ready"}
    q_text = question
    msg_retrieved = None
    abstained = False
    abstain_reason = None
    # Omitting the selection requests the saved scope. An explicitly empty
    # selection is intentional and must never expand to the whole notebook.
    saved_ids = set(target_msg.get("selected_source_ids") or []) if target_msg else set()
    versions = (target_msg.get("source_versions") or {}) if target_msg else {}
    saved_scope = {sid for sid in saved_ids if sid in ready and versions.get(sid, ready[sid]) == ready[sid]}
    chosen = set(selected_source_ids) if selected_source_ids is not None else set(ready)
    inspect_saved = bool(message_id) or (question is None and selected_source_ids is None)
    if target_msg and inspect_saved:
        chosen &= saved_scope
    if target_msg and (inspect_saved or (question is None and chosen == saved_scope == saved_ids)):
        msg_retrieved = target_msg.get("retrieved") or []
        abstained = bool(target_msg.get("abstained", False))
        abstain_reason = target_msg.get("abstain_reason")
        if not q_text:
            index = all_msgs.index(target_msg)
            q_text = next((m["content"] for m in reversed(all_msgs[:index]) if m["role"] == "user"), None)
    selected_source_ids = [sid for sid in ready if sid in chosen]
    if msg_retrieved is not None:
        msg_retrieved = [r for r in msg_retrieved if r.get("source_id") in selected_source_ids]

    support_min_score = float(os.getenv("SUPPORT_MIN_SCORE", "0.20"))

    return build_retrieval_map_payload(
        user_id=current_user["id"],
        subject_id=subject_id,
        selected_source_ids=selected_source_ids,
        sources=sources,
        question=q_text,
        message_retrieved=msg_retrieved,
        message_abstained=abstained,
        message_abstain_reason=abstain_reason,
        support_min_score=support_min_score,
    )


# ============================================================================
# NOTE ENDPOINTS
# ============================================================================

@app.get("/subjects/{subject_id}/notes")
def get_notes_endpoint(
    subject_id: str,
    search: Optional[str] = Query(None),
    pending_request_id: UUID | None = None,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    subj = get_subject_by_id(user_id=current_user["id"], subject_id=subject_id)
    if not subj:
        raise HTTPException(status_code=404, detail="Subject not found.")
    notes = get_notes_for_subject(user_id=current_user["id"], subject_id=subject_id, search=search)
    if pending_request_id:
        # A page-hide create may have committed without its response reaching
        # the browser. Only acknowledge a match already visible to this user.
        expected_id = str(note_id_for_request(subject_id, pending_request_id))
        for note in notes:
            if note["id"] == expected_id:
                note["request_id"] = str(pending_request_id)
                break
    return notes


@app.post("/subjects/{subject_id}/notes")
def create_note_endpoint(
    subject_id: str,
    payload: NoteCreateRequest,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    subj = get_subject_by_id(user_id=current_user["id"], subject_id=subject_id)
    if not subj:
        raise HTTPException(status_code=404, detail="Subject not found.")

    return create_note(
        user_id=current_user["id"],
        subject_id=subject_id,
        title=payload.title,
        content=payload.content,
        is_saved_answer=payload.is_saved_answer,
        citations=payload.citations,
        request_id=payload.request_id,
    )


@app.get("/subjects/{subject_id}/notes/{note_id}")
def get_note_endpoint(
    subject_id: str,
    note_id: str,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    note = get_note_by_id(user_id=current_user["id"], note_id=note_id)
    if not note or note["subject_id"] != subject_id:
        raise HTTPException(status_code=404, detail="Note not found.")
    return note


@app.put("/subjects/{subject_id}/notes/{note_id}")
def update_note_endpoint(
    subject_id: str,
    note_id: str,
    payload: NoteUpdateRequest,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    updated = update_note(
        user_id=current_user["id"],
        subject_id=subject_id,
        note_id=note_id,
        title=payload.title,
        content=payload.content,
        expected_updated_at=payload.expected_updated_at,
    )
    if not updated:
        raise HTTPException(status_code=404, detail="Note not found.")
    return updated


@app.delete("/subjects/{subject_id}/notes/{note_id}")
def delete_note_endpoint(
    subject_id: str,
    note_id: str,
    expected_updated_at: AwareDatetime | None = None,
    current_user: dict[str, Any] = Depends(get_current_user_or_404),
):
    deleted = delete_note(
        user_id=current_user["id"],
        subject_id=subject_id,
        note_id=note_id,
        expected_updated_at=expected_updated_at,
    )
    if not deleted:
        raise HTTPException(status_code=404, detail="Note not found.")
    return {"message": "Note successfully deleted."}
