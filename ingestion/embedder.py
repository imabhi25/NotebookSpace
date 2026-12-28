import os
from functools import lru_cache
from threading import Lock
from typing import Sequence
from fastembed import TextEmbedding
from dotenv import load_dotenv

load_dotenv()

DEFAULT_MODEL_NAME = "sentence-transformers/all-MiniLM-L6-v2"
_model_lock = Lock()


@lru_cache(maxsize=1)
def _load_embedding_model(name: str) -> TextEmbedding:
    return TextEmbedding(model_name=name)


def get_embedding_model(model_name: str | None = None) -> TextEmbedding:
    """Share one ONNX runtime between health warm-up, ingestion and search."""
    name = model_name or os.getenv("EMBEDDING_MODEL_NAME", DEFAULT_MODEL_NAME)
    if name == "all-MiniLM-L6-v2":
        name = DEFAULT_MODEL_NAME
    # lru_cache permits concurrent misses. Acquire the lock *before* checking
    # the cache so two first requests cannot each load a full model.
    with _model_lock:
        return _load_embedding_model(name)


# Health probes must remain nonblocking, and evals explicitly switch models.
get_embedding_model.cache_info = _load_embedding_model.cache_info
get_embedding_model.cache_clear = _load_embedding_model.cache_clear


def embed_text(text: str, model_name: str | None = None) -> list[float]:
    """Generate an embedding vector for a single string."""
    model = get_embedding_model(model_name)
    embedding = next(iter(model.embed([text])))
    return embedding.tolist()


def embed_batch(texts: Sequence[str], model_name: str | None = None, batch_size: int = 32) -> list[list[float]]:
    """Generate embedding vectors for a sequence of strings in batches."""
    if not texts:
        return []
    model = get_embedding_model(model_name)
    embeddings = list(model.embed(list(texts), batch_size=batch_size))
    return [e.tolist() for e in embeddings]
