import argparse
import json
import math
import os
import tempfile
import zipfile
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

RECORD_TYPES = {
    "action",
    "after",
    "before",
    "console",
    "context-options",
    "event",
    "frame-snapshot",
    "log",
    "page-error",
    "resource-content",
    "resource-snapshot",
    "screencast-frame",
}
CONTAINER_FIELDS = {"request", "response", "result", "snapshot"}
LOOPBACK_HOSTS = {"127.0.0.1", "::1", "localhost"}
TIMING_FIELDS = {"duration", "endTime", "startTime", "wallTime"}
HTTP_METHODS = {"DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"}
URL_FIELDS = {"redirectedUrl", "requestUrl", "responseUrl", "url"}


def safe_url(value: str) -> str:
    try:
        parts = urlsplit(value)
        if parts.scheme.lower() not in {"http", "https"} or not parts.hostname:
            return "[redacted-url]"
        host = parts.hostname.lower()
        if host not in LOOPBACK_HOSTS:
            return "[redacted-url]"
        if ":" in host:
            host = f"[{host}]"
        if parts.port:
            host = f"{host}:{parts.port}"
        return urlunsplit((parts.scheme.lower(), host, "", "", ""))
    except ValueError:
        return "[redacted-url]"


def sanitize_record(value: object) -> dict[str, object]:
    if not isinstance(value, dict):
        raise TypeError("Trace record must be an object")

    raw_type = value.get("type")
    record: dict[str, object] = {
        "type": (
            raw_type
            if isinstance(raw_type, str) and raw_type in RECORD_TYPES
            else "other"
        )
    }

    for key, child in value.items():
        if key == "type":
            continue
        if key in URL_FIELDS and isinstance(child, str):
            record[key] = safe_url(child)
        elif key == "method" and isinstance(child, str):
            method = child.upper()
            if method in HTTP_METHODS:
                record[key] = method
        elif key == "status" and isinstance(child, int) and not isinstance(child, bool):
            if 100 <= child <= 599:
                record[key] = child
        elif key in TIMING_FIELDS and isinstance(child, (int, float)):
            if not isinstance(child, bool) and math.isfinite(child) and child >= 0:
                record[key] = child
        elif key in CONTAINER_FIELDS and isinstance(child, dict):
            record[key] = sanitize_record(child)
        elif key in CONTAINER_FIELDS and isinstance(child, list):
            record[key] = [
                sanitize_record(item) for item in child if isinstance(item, dict)
            ]

    return record


def sanitize_json_lines(data: bytes) -> bytes:
    try:
        lines = data.decode("utf-8").splitlines()
    except UnicodeDecodeError as error:
        raise ValueError("Trace records must be UTF-8") from error

    rows = []
    for line_number, line in enumerate(lines, start=1):
        if not line.strip():
            continue
        try:
            record = sanitize_record(json.loads(line))
        except (json.JSONDecodeError, TypeError, ValueError) as error:
            raise ValueError(f"Malformed trace record on line {line_number}") from error
        rows.append(json.dumps(record, separators=(",", ":"), ensure_ascii=True))
    return ("\n".join(rows) + ("\n" if rows else "")).encode("utf-8")


def sanitize_trace_archive(source: Path, destination: Path | None = None) -> Path:
    if destination is None:
        destination = source.with_name("trace-sanitized.zip")
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.unlink(missing_ok=True)

    try:
        with tempfile.TemporaryDirectory(
            prefix=".trace-sanitize-", dir=source.parent
        ) as temporary_directory:
            temporary_archive = Path(temporary_directory) / destination.name
            with (
                zipfile.ZipFile(source) as incoming,
                zipfile.ZipFile(
                    temporary_archive, "w", compression=zipfile.ZIP_DEFLATED
                ) as outgoing,
            ):
                supported_members = 0
                member_counts = {".network": 0, ".trace": 0}
                for info in incoming.infolist():
                    name = info.filename
                    if (
                        info.is_dir()
                        or "/" in name
                        or "\\" in name
                        or not name.endswith((".trace", ".network"))
                    ):
                        continue
                    suffix = Path(name).suffix
                    member_counts[suffix] += 1
                    safe_name = f"trace-{member_counts[suffix]:03d}{suffix}"
                    outgoing.writestr(
                        safe_name, sanitize_json_lines(incoming.read(info))
                    )
                    supported_members += 1
                if supported_members == 0:
                    raise ValueError("Trace archive contains no supported records")

            with zipfile.ZipFile(temporary_archive) as sanitized:
                if sanitized.testzip() is not None:
                    raise ValueError("Sanitized trace archive is invalid")
            os.replace(temporary_archive, destination)
    except Exception:
        destination.unlink(missing_ok=True)
        raise

    return destination


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Create upload-safe Playwright traces."
    )
    parser.add_argument("directory", nargs="?", type=Path, default=Path("test-results"))
    root = parser.parse_args().directory
    sources = sorted(root.rglob("trace.zip")) if root.exists() else []
    for index, source in enumerate(sources, start=1):
        destination = root / "sanitized-traces" / f"trace-{index:03d}.zip"
        sanitize_trace_archive(source, destination)
        print(f"Sanitized Playwright trace: {destination.as_posix()}")


if __name__ == "__main__":
    main()
