"""Read-only course material for demo deployments with no shared documents."""

from collections import Counter
from functools import cache, lru_cache
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock

from ingestion.chunker import Chunk, chunk_pages
from ingestion.embedder import DEFAULT_MODEL_NAME, embed_batch
from ingestion.parser import parse_pdf


def is_demo_mode() -> bool:
    if os.getenv("DEMO_MODE", "").lower() in ("true", "1", "yes"):
        return True
    return (os.getenv("ENVIRONMENT", "").lower() == "production"
            and os.getenv("ALLOW_DEMO_UPLOADS", "").lower() not in ("true", "1"))


@cache
def _chunks() -> tuple[Chunk, ...]:
    # Use exactly the same six course PDFs and parser as the benchmark. Never
    # scan a directory for user files or insert sample rows into the live DB.
    from tools.make_sample_docs import COURSE_DOCUMENTS

    chunks = []
    with TemporaryDirectory() as folder:
        for name, build in COURSE_DOCUMENTS.items():
            path = Path(folder) / name
            build(path)
            chunks.extend(chunk_pages(parse_pdf(path, file_name=name)))
    return tuple(chunks)


def documents() -> list[dict]:
    counts = Counter(c.file_name for c in _chunks())
    return [
        {"file_name": name, "chunk_count": count,
         "page_count": max(c.page_number for c in _chunks() if c.file_name == name)}
        for name, count in counts.items()
    ]


def passages(file: str, page: int) -> list[dict]:
    return [
        {"file_name": file, "page_number": page, "chunk_index": c.chunk_index, "text": c.text, "chunk_text": c.text}
        for c in _chunks() if c.file_name == file and c.page_number == page
    ]


_index_lock = Lock()


@lru_cache(maxsize=1)
def _index(model: str):
    import numpy as np

    vectors = embed_batch([c.text for c in _chunks()], model_name=model, batch_size=2)
    matrix = np.asarray(vectors, dtype=np.float32)
    return matrix / np.maximum(np.linalg.norm(matrix, axis=1, keepdims=True), 1e-12)


def search(query_vector: list[float], k: int) -> list[dict]:
    """Rank the 22 prepared pages by cosine similarity, as in pgvector."""
    import numpy as np

    # Concurrent visitors share a single small index. Listing the collection
    # never waits for embeddings, and user queries are never cached.
    with _index_lock:
        index = _index(os.getenv("EMBEDDING_MODEL_NAME") or DEFAULT_MODEL_NAME)
    query = np.asarray(query_vector, dtype=np.float32)
    scores = index @ (query / max(float(np.linalg.norm(query)), 1e-12))
    results = []
    for i in np.argsort(-scores, kind="stable")[:k]:
        c = _chunks()[i]
        results.append({
            "file_name": c.file_name, "file": c.file_name, "page_number": c.page_number, "page": c.page_number,
            "chunk_index": c.chunk_index, "text": c.text, "chunk_text": c.text,
            "score": float(scores[i]), "similarity_score": float(scores[i]), "upload_date": None,
        })
    return results
