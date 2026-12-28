from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Event
from unittest.mock import Mock

import api.main as main
from ingestion import embedder


def test_concurrent_requests_and_aliases_share_a_single_model(monkeypatch):
    monkeypatch.delenv("EMBEDDING_MODEL_NAME", raising=False)
    start = Barrier(4)
    constructing = Event()
    release = Event()

    def construct(**kwargs):
        constructing.set()
        assert release.wait(5)
        return object()

    factory = Mock(side_effect=construct)
    monkeypatch.setattr(embedder, "TextEmbedding", factory)
    load = embedder.get_embedding_model
    load.cache_clear()

    def request(args):
        start.wait(5)
        return load(*args)

    try:
        with ThreadPoolExecutor(max_workers=4) as workers:
            futures = [workers.submit(request, args) for args in [
                (), (None,), ("all-MiniLM-L6-v2",), (embedder.DEFAULT_MODEL_NAME,),
            ]]
            assert constructing.wait(5)
            assert not main._embedding_model_loaded()
            release.set()
            assert len({id(future.result()) for future in futures}) == 1
        factory.assert_called_once_with(model_name=embedder.DEFAULT_MODEL_NAME)
        assert main._embedding_model_loaded()
    finally:
        load.cache_clear()


def test_failed_inference_stays_unready_and_retries_once_after_cooldown(monkeypatch):
    monkeypatch.setenv("NOTEBOOKSPACE_HEALTH_WARMUP", "1")
    monkeypatch.setattr(main, "_health_embedding_state", "warming")
    monkeypatch.setattr(main, "_health_embedding_retry_at", 0.0)
    monkeypatch.setattr(main, "_embedding_model_loaded", lambda: True)
    monkeypatch.setattr(embedder, "embed_text", Mock(side_effect=RuntimeError("temporary failure")))
    assert main._embedding_readiness() == "warming"
    main._warm_embedding_model()
    thread = Mock()
    monkeypatch.setattr(main.threading, "Thread", thread)
    assert main._embedding_readiness() == "error"
    thread.assert_not_called()
    monkeypatch.setattr(main, "_health_embedding_retry_at", 0.0)
    assert main._embedding_readiness() == main._embedding_readiness() == "warming"
    thread.return_value.start.assert_called_once()
    monkeypatch.setattr(embedder, "embed_text", lambda _: [0.0])
    main._warm_embedding_model()
    assert main._embedding_readiness() == "ready"
