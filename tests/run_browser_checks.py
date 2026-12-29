"""Run the built frontend and the guest walkthroughs on a disposable, migrated database."""
from contextlib import contextmanager
import os
from pathlib import Path
import socket
import subprocess
import sys
import time
from urllib.parse import urlsplit

import httpx

ROOT = Path(__file__).resolve().parents[1]
API = "http://127.0.0.1:8000"
WEB = "http://127.0.0.1:4173"


def check_local_setup() -> None:
    """Avoid attaching the walkthroughs to an existing server or a hosted API."""
    index = ROOT / "frontend/dist/index.html"
    if not index.is_file():
        raise RuntimeError("Run npm run build in frontend first.")
    if urlsplit(os.getenv("DATABASE_URL", "")).hostname not in {"127.0.0.1", "localhost", "::1"}:
        raise RuntimeError("Set DATABASE_URL to a disposable, migrated local test database.")
    for address in (API, WEB):
        url = urlsplit(address)
        with socket.socket() as probe:
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                probe.bind((url.hostname, url.port))
            except OSError as exc:
                raise RuntimeError(f"Cannot start the test server on {address}. Is it in use?") from exc


@contextmanager
def server(command: list[str], cwd: Path, health_url: str, env: dict[str, str]):
    """Own the server for this run and clean it up even if a check fails."""
    with subprocess.Popen(command, cwd=cwd, env=env) as process:
        try:
            with httpx.Client(timeout=3, trust_env=False) as client:
                deadline = time.monotonic() + 120
                while time.monotonic() < deadline:
                    if process.poll() is not None:
                        raise RuntimeError(f"Server exited before {health_url} was ready.")
                    try:
                        response = client.get(health_url)
                        if response.is_success and response.json().get("ready") is True:
                            break
                    except (httpx.HTTPError, ValueError):
                        pass  # The server is starting or the model is warming.
                    time.sleep(0.5)
                else:
                    raise RuntimeError(f"Timed out waiting for {health_url}.")
            yield
        finally:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()


def main() -> None:
    check_local_setup()
    env = {
        **os.environ,
        "DEMO_MODE": "true",
        "LLM_PROVIDER": "fake",
        "FRONTEND_URL": WEB,
        "NOTEBOOKSPACE_HEALTH_WARMUP": "1",
        "NOTEBOOKSPACE_BROWSER_CHECKS": "1",
    }
    api = [sys.executable, "-m", "uvicorn", "api.main:app", "--host", "127.0.0.1", "--port", "8000", "--no-access-log"]
    web = ["node", "node_modules/vite/bin/vite.js", "preview", "--host", "127.0.0.1", "--port", "4173", "--strictPort"]
    with server(api, ROOT, API + "/health", env), server(web, ROOT / "frontend", WEB + "/api/health", env):
        for script in ("verify_guest_journey.py", "verify_remaining_flows.py"):
            subprocess.run([sys.executable, "-u", "tests/" + script], cwd=ROOT, env=env, check=True)


if __name__ == "__main__":
    main()
