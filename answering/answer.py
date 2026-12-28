import json
import logging
import os
from pathlib import Path
import time
from typing import Any
from dotenv import load_dotenv
from answering.citations import citation_page

from answering.llm import LLMClient, get_llm_client, with_question_budget
from answering.logger import log_answer
from db.retrieval import search

load_dotenv()
logger = logging.getLogger("course_assistant.answering")


def format_passages_for_prompt(retrieved: list[dict[str, Any]]) -> str:
    """Format retrieved passages with [1]..[k], file name, and page number."""
    formatted = []
    for idx, passage in enumerate(retrieved, start=1):
        file_name = passage.get("file_name", passage.get("file", "document.pdf"))
        page_num = passage.get("page_number", passage.get("page", 1))
        text = passage.get("text", passage.get("chunk_text", "")).strip()
        formatted.append(f"[{idx}] (File: {file_name}, Page: {page_num})\n{text}")
    return "\n\n".join(formatted)


def get_system_prompt() -> str:
    return (
        "You are a course-document assistant. Answer the user's question using ONLY the provided course document passages.\n"
        "Cite each claim in your answer as [file p.N] (for example: [document.pdf p.1]).\n"
        "If the passages do not contain the answer, reply exactly with NOT_FOUND.\n\n"
        "Conflict detection rules:\n"
        "- Report a conflict ONLY when two or more DIFFERENT files give different values for the same fact (for example, different due dates or grading percentages).\n"
        "- NEVER report a conflict for mere wording differences, and NEVER report a conflict within a single file.\n"
        "- When conflicts exist between different files, your answer text MUST present both values and MUST NOT pick one.\n"
        "- If there is a conflict, report it under 'conflicts' with the topic and the contrasting claims.\n"
        "- If there is no conflict, 'conflicts' must be an empty list [].\n\n"
        "You must respond ONLY with a JSON object in this exact format:\n"
        "{\n"
        '  "supported": true,\n'
        '  "answer": "<your answer containing [file p.N] citations>",\n'
        '  "citations": [{"file": "<file_name>", "page": <page_number>}],\n'
        '  "conflicts": [\n'
        '    {\n'
        '      "topic": "<topic of conflict>",\n'
        '      "claims": [\n'
        '        {"file": "<file_name>", "page": <page_number>, "value": "<stated value>"}\n'
        '      ]\n'
        '    }\n'
        '  ]\n'
        "}\n"
        "If the answer cannot be found in the passages, output:\n"
        "{\n"
        '  "supported": false,\n'
        '  "answer": "NOT_FOUND",\n'
        '  "citations": [],\n'
        '  "conflicts": []\n'
        "}\n"
        "Do not include any text, markdown backticks, or explanation outside the JSON object."
    )


def _make_result(
    question: str,
    answer: str,
    citations: list[dict[str, Any]],
    abstained: bool,
    abstain_reason: str | None,
    retrieved: list[dict[str, Any]],
    tokens: dict[str, int],
    latency: float,
    conflicts: list[dict[str, Any]] | None = None,
    conflict_detected: bool = False,
    model: str | None = None,
    log_file: Path | str | None = None,
) -> dict[str, Any]:
    top_scores = [float(r.get("score", r.get("similarity_score", 0.0))) for r in retrieved]
    log_answer(
        question=question,
        answer=answer,
        citations=citations,
        abstained=abstained,
        reason=abstain_reason,
        top_scores=top_scores,
        tokens=tokens,
        latency=latency,
        conflicts=conflicts,
        conflict_detected=conflict_detected,
        log_file=log_file,
    )
    return {
        "answer": answer,
        "citations": citations,
        "conflicts": conflicts or [],
        "conflict_detected": conflict_detected,
        "abstained": abstained,
        "abstain_reason": abstain_reason,
        "retrieved": retrieved,
        "tokens": tokens,
        "latency": latency,
        "model": model,
    }


def answer_question(
    question: str,
    k: int = 5,
    llm_client: LLMClient | None = None,
    db_url: str | None = None,
    log_file: Path | str | None = None,
) -> dict[str, Any]:
    """
    Answer a question using retrieved course document passages and an LLM.

    Args:
        question: User query string.
        k: Number of passages to retrieve (default: 5).
        llm_client: Optional LLMClient instance (defaults to configured provider).
        db_url: Optional database connection URL.
        log_file: Optional path to append log JSON line (default: logs/answers.jsonl).

    Returns:
        dict with: answer, citations, abstained, abstain_reason, retrieved, tokens, latency, model.
    """
    start_time = time.perf_counter()
    support_min_score = float(os.getenv("SUPPORT_MIN_SCORE", "0.25"))

    # 1. Retrieve passages with existing search()
    retrieved = search(question, k=k, db_url=db_url)

    # Cheap pre-check: empty results or top score below threshold
    top_score = (
        max((r.get("similarity_score", r.get("score", 0.0)) for r in retrieved), default=0.0)
        if retrieved
        else 0.0
    )

    if not retrieved or top_score < support_min_score:
        latency = time.perf_counter() - start_time
        return _make_result(
            question=question,
            answer="NOT_FOUND",
            citations=[],
            abstained=True,
            abstain_reason="low_retrieval_score",
            retrieved=retrieved,
            tokens={"input": 0, "output": 0, "total": 0},
            latency=latency,
            log_file=log_file,
        )

    pre_llm_seconds = time.perf_counter() - start_time

    # 2. Build prompt
    passages_text = format_passages_for_prompt(retrieved)
    system_prompt = get_system_prompt()
    user_prompt = f"Passages:\n{passages_text}\n\nQuestion: {question}"

    # 3. Call model with single retry on JSON parse failure
    client = with_question_budget(llm_client or get_llm_client())
    model_name = getattr(client, "model", None)
    resp = client.generate(system=system_prompt, user=user_prompt)

    llm_latency = resp.latency_seconds
    total_in_tok = resp.input_tokens
    total_out_tok = resp.output_tokens

    def try_parse_json(text: str) -> dict[str, Any] | None:
        content = text.strip()
        if content.startswith("```"):
            lines = content.splitlines()
            if lines[0].startswith("```"):
                lines = lines[1:]
            if lines and lines[-1].startswith("```"):
                lines = lines[:-1]
            content = "\n".join(lines).strip()
        try:
            val = json.loads(content)
            if not isinstance(val, dict) or not isinstance(val.get("answer"), str) or not val["answer"].strip():
                return None
            return val
        except Exception:
            return None

    parsed = try_parse_json(resp.text)

    # If first attempt failed to parse, retry once
    if parsed is None:
        retry_user_prompt = (
            f"{user_prompt}\n\n"
            "Error: Your previous response was not valid JSON. "
            "Please respond ONLY with the valid JSON object matching the requested schema."
        )
        retry_resp = client.generate(system=system_prompt, user=retry_user_prompt)
        llm_latency += retry_resp.latency_seconds
        total_in_tok += retry_resp.input_tokens
        total_out_tok += retry_resp.output_tokens
        parsed = try_parse_json(retry_resp.text)

    # Use recorded model latency so cached replays do not understate it.
    latency = pre_llm_seconds + llm_latency
    token_stats = {
        "input": total_in_tok,
        "output": total_out_tok,
        "total": total_in_tok + total_out_tok,
    }

    def abstain(reason: str) -> dict[str, Any]:
        return _make_result(
            question=question,
            answer="NOT_FOUND",
            citations=[],
            abstained=True,
            abstain_reason=reason,
            retrieved=retrieved,
            tokens=token_stats,
            latency=latency,
            model=model_name,
            log_file=log_file,
        )

    if parsed is None:
        return abstain("bad_output")
    raw_answer = parsed["answer"].strip()
    if parsed.get("supported") is not True or raw_answer == "NOT_FOUND":
        return abstain("not_found")

    raw_citations = parsed.get("citations")
    if not isinstance(raw_citations, list) or not raw_citations:
        return abstain("invalid_citation")

    # A model may change capitalization. Resolve the saved spelling once for
    # both citations and conflict links so the page lookup can open the file.
    files: dict[str, set[str]] = {}
    pages = {}
    upload_dates = {}
    for row in retrieved:
        name = row.get("file_name") or row.get("file") or ""
        page = row.get("page_number", row.get("page"))
        files.setdefault(Path(name).name.casefold(), set()).add(name)
        pages[name, page] = row.get("upload_date")
        if row.get("upload_date"):
            upload_dates[name] = row["upload_date"]

    def reference(item: Any) -> tuple[str, int] | None:
        if not isinstance(item, dict) or not isinstance(item.get("file"), str):
            return None
        page = citation_page(item.get("page"))
        name = item["file"].strip()
        if not page or not name:
            return None
        matches = files.get(Path(name).name.casefold(), set())
        if name not in matches:
            if len(matches) != 1:
                return None
            name = next(iter(matches))
        return (name, page) if (name, page) in pages else None

    validated_citations: list[dict[str, Any]] = []
    seen: set[tuple[str, int]] = set()
    for item in raw_citations:
        ref = reference(item)
        if ref is None:
            return abstain("invalid_citation")
        if ref not in seen:
            validated_citations.append({"file": ref[0], "page": ref[1]})
            seen.add(ref)

    # Each conflict needs at least 2 claims from at least 2 distinct files,
    # and every (file, page) must be among the retrieved passages.
    # Drop invalid conflicts (do not fail the whole answer) and log the drop.
    raw_conflicts = parsed.get("conflicts", [])
    validated_conflicts: list[dict[str, Any]] = []

    if isinstance(raw_conflicts, list):
        for conflict in raw_conflicts:
            if not isinstance(conflict, dict):
                logger.warning("Dropping conflict: item is not a dict: %s", conflict)
                continue

            topic = conflict["topic"].strip() if isinstance(conflict.get("topic"), str) else ""
            claims = conflict.get("claims", [])
            if not topic:
                logger.warning("Dropping conflict: missing or empty topic in %s", conflict)
                continue

            if not isinstance(claims, list) or len(claims) < 2:
                logger.warning(
                    "Dropping conflict '%s': requires at least 2 claims, got %s",
                    topic,
                    len(claims) if isinstance(claims, list) else type(claims),
                )
                continue

            valid_claims = []
            distinct_files = set()
            distinct_values: set[str] = set()
            conflict_invalid = False

            for claim in claims:
                ref = reference(claim)
                if ref is None or not isinstance(claim.get("value"), str) or not claim["value"].strip():
                    logger.warning("Dropping conflict '%s': invalid claim or missing passage", topic)
                    conflict_invalid = True
                    break

                name, page = ref
                value = claim["value"].strip()
                distinct_files.add(name.casefold())
                distinct_values.add(" ".join(value.casefold().split()))
                valid_claims.append({
                    "file": name,
                    "page": page,
                    "value": value,
                    "upload_date": pages[ref] or upload_dates.get(name),
                })

            if conflict_invalid:
                continue

            if len(distinct_values) < 2:
                logger.warning("Dropping conflict '%s': claim values do not differ", topic)
                continue

            if len(distinct_files) < 2:
                logger.warning(
                    "Dropping conflict '%s': claims must come from at least 2 distinct files, got %s",
                    topic,
                    distinct_files,
                )
                continue

            validated_conflicts.append({
                "topic": topic,
                "claims": valid_claims,
            })

    conflict_detected = len(validated_conflicts) > 0

    return _make_result(
        question=question,
        answer=raw_answer,
        citations=validated_citations,
        abstained=False,
        abstain_reason=None,
        retrieved=retrieved,
        tokens=token_stats,
        latency=latency,
        conflicts=validated_conflicts,
        conflict_detected=conflict_detected,
        model=model_name,
        log_file=log_file,
    )
