"""Resolve model references against the passages used for an answer."""

from pathlib import Path
import re
from typing import Any, Iterator


# Match the list and range notation shown by the web client. Limit expansion
# even if a model gives a page range much longer than the passages it saw.
_INLINE = re.compile(
    r"\[([^\[\]\r\n]{1,512}?)(?:\s*,\s*|\s+)(?:pp?|pages?)\.?\s*"
    r"(\d{1,9}(?:\s*(?:[-–,＆&]|and)\s*(?:pp?\.?\s*)?\d{1,9}){0,48})\s*\]",
    re.IGNORECASE,
)


def citation_page(value: Any) -> int | None:
    """Accept page numbers and decimal strings, without rounding or boolean coercion."""
    text = str(value).strip()
    return (int(text) or None) if re.fullmatch(r"[0-9]{1,9}", text) else None


def inline_citations(answer: str) -> Iterator[dict[str, Any]]:
    for match in _INLINE.finditer(answer):
        pages: set[int] = set()
        numbers = re.sub(r"pp?\.?", "", match[2], flags=re.IGNORECASE)
        for part in re.split(r",|[＆&]|and", numbers, flags=re.IGNORECASE):
            ends = [int(n) for n in re.findall(r"\d+", part)]
            values = range(ends[0], ends[-1] + 1) if 0 <= ends[-1] - ends[0] < 24 else ends
            for page in values:
                if page > 0 and page not in pages:
                    yield {"file": match[1].strip(), "page": page}
                    pages.add(page)
                    if len(pages) == 24:
                        break
            if len(pages) == 24:
                break


def match_passage(
    retrieved: list[dict[str, Any]], label: str, page: int,
) -> dict[str, Any] | None:
    """Prefer an exact label across all sources. Never guess between equal matches."""
    target = label.strip().casefold()
    name = Path(target).name
    if not name or page < 1:
        return None

    candidates: list[tuple[int, str, dict[str, Any]]] = []
    for row in retrieved:
        source_id = str(row.get("source_id") or "").casefold()
        aliases = {str(row[key]).strip().casefold() for key in ("file", "title", "file_name") if row.get(key)}
        filenames = {Path(alias).name for alias in aliases}
        if source_id and target == source_id:
            rank = 0
        elif target in aliases:
            rank = 1
        elif name in filenames:
            rank = 2
        elif any(name == Path(filename).stem for filename in filenames):
            rank = 3
        else:
            continue
        identity = source_id or str(row.get("file_name") or row.get("file") or row.get("title"))
        candidates.append((rank, identity, row))

    if not candidates:
        return None
    best = min(rank for rank, _, _ in candidates)
    if len({sid for rank, sid, _ in candidates if rank == best}) != 1:
        return None
    return next((row for rank, _, row in candidates if rank == best
                 and str(row.get("page_number", row.get("page"))) == str(page)), None)
