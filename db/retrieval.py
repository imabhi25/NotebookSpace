from typing import Any
from db import demo_corpus, store
from db.connection import get_connection
from ingestion.embedder import embed_text


def search(
    question: str,
    k: int = 5,
    db_url: str | None = None,
) -> list[dict[str, Any]]:
    """
    Perform plain top-k vector similarity search for a question against the shared demo corpus.

    Only chunks with no owner and no notebook source are searched, so this public search can
    never return text from a user's private notebook sources.

    Args:
        question: The user query string.
        k: Number of top results to return (default: 5).
        db_url: Optional database connection URL.

    Returns:
        List of dicts containing file, page, chunk_text, and similarity_score.
    """
    if not question.strip() or k <= 0:
        return []

    # 1. Embed query
    query_vector = embed_text(question)

    # Order the eligible documents by their computed score. A direct ORDER BY
    # embedding <=> query can choose the global HNSW index, which filters out
    # private rows only after it has already spent its candidate budget.
    with get_connection(db_url) as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT 
                    c.file_name,
                    c.page_number,
                    c.chunk_text,
                    c.chunk_index,
                    1 - (c.embedding <=> %s::vector) AS similarity_score,
                    d.upload_date
                FROM chunks c
                JOIN documents d ON c.document_id = d.id
                WHERE c.user_id IS NULL
                  AND c.source_id IS NULL
                  AND c.embedding IS NOT NULL
                ORDER BY similarity_score DESC, c.id
                LIMIT %s;
                """,
                (query_vector, k),
            )
            rows = cur.fetchall()

    if not rows and demo_corpus.is_demo_mode() and not store.get_all_documents(db_url):
        return demo_corpus.search(query_vector, k)

    results: list[dict[str, Any]] = []
    for row in rows:
        file_name, page_num, text, chunk_idx, score, upload_dt = row
        upload_date_str = (
            upload_dt.isoformat()
            if hasattr(upload_dt, "isoformat")
            else str(upload_dt) if upload_dt is not None else None
        )
        results.append(
            {
                "file": file_name,
                "file_name": file_name,
                "page": page_num,
                "page_number": page_num,
                "text": text,
                "chunk_text": text,
                "chunk_index": chunk_idx,
                "score": float(score),
                "similarity_score": float(score),
                "upload_date": upload_date_str,
            }
        )

    return results
