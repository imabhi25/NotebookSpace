import os
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Generator
import psycopg
from dotenv import load_dotenv
from pgvector.psycopg import register_vector

load_dotenv()

# Only synchronous groups of store calls opt in. Each ordinary request or
# worker continues to own its connection. Nested transactions use savepoints.
_active: ContextVar[psycopg.Connection | None] = ContextVar("notebook_transaction", default=None)


def get_database_url() -> str:
    """Return the database connection URL from environment variables."""
    url = os.getenv("DATABASE_URL")
    if url:
        return url

    user = os.getenv("DB_USER", "postgres")
    password = os.getenv("DB_PASSWORD", "postgres")
    host = os.getenv("DB_HOST", "localhost")
    port = os.getenv("DB_PORT", "5432")
    dbname = os.getenv("DB_NAME", "course_assistant")

    if password:
        return f"postgresql://{user}:{password}@{host}:{port}/{dbname}"
    return f"postgresql://{user}@{host}:{port}/{dbname}"


@contextmanager
def get_connection(db_url: str | None = None) -> Generator[psycopg.Connection, None, None]:
    """Context manager for obtaining a database connection with pgvector registered."""
    current = _active.get()
    if db_url is None and current is not None:
        yield current
        return
    url = db_url or get_database_url()
    conn = psycopg.connect(url)
    try:
        # Register pgvector type handlers for this connection
        register_vector(conn)
        yield conn
    finally:
        conn.close()


@contextmanager
def transaction() -> Generator[psycopg.Connection, None, None]:
    """Commit all default-database store calls in this scope together, or none."""
    with get_connection() as conn, conn.transaction():
        token = _active.set(conn)
        try:
            yield conn
        finally:
            _active.reset(token)
