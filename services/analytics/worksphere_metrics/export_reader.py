"""Incremental, strict reader for version-one task/activity JSONL exports."""

from __future__ import annotations

import json
import math
import re
import sqlite3
import uuid
from collections.abc import Callable, Generator, Iterator
from contextlib import contextmanager
from datetime import UTC, date, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import BinaryIO, TypeVar

from worksphere_metrics.export_contract import (
    ACTIVITY_KINDS,
    ACTOR_KINDS,
    DEFAULT_READER_LIMITS,
    EXPORT_FORMAT,
    EXPORT_VERSION,
    TASK_STATUSES,
    ActivityDelta,
    ActivityRecord,
    ExportHeader,
    ExportRecord,
    FieldChange,
    InputReadError,
    InvalidExportError,
    ReaderLimits,
    ResourceLimitError,
    TaskCreatedDelta,
    TaskSnapshot,
    TaskUpdatedDelta,
    TemporaryStorageError,
    UnsupportedContractError,
)

_READ_CHUNK_BYTES = 8192
_SQLITE_CACHE_KIB = 2048
_SQLITE_BATCH_RECORDS = 1000
_UUID_PATTERN = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-"
    r"[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)
_TIMESTAMP_PATTERN = re.compile(
    r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}"
    r"(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$"
)
_DATE_PATTERN = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_HEADER_FIELDS = {
    "recordType",
    "format",
    "version",
    "organizationId",
    "projectId",
    "periodStart",
    "periodEnd",
    "asOf",
    "exportedAt",
}
_TASK_FIELDS = {
    "recordType",
    "organizationId",
    "projectId",
    "taskId",
    "version",
    "status",
    "dueOn",
    "assigneeId",
    "createdAt",
    "updatedAt",
    "completedAt",
    "archivedAt",
}
_ACTIVITY_FIELDS = {
    "recordType",
    "organizationId",
    "projectId",
    "activityId",
    "taskId",
    "occurredAt",
    "acceptedVersion",
    "actorKind",
    "actorMemberId",
    "kind",
    "delta",
}
_TASK_CREATED_DELTA_FIELDS = {"taskId", "status", "assigneeId"}
_TASK_UPDATED_DELTA_FIELDS = {
    "status",
    "dueOn",
    "assigneeId",
    "completedAt",
}

ValueT = TypeVar("ValueT")


class _DuplicateObjectKey(ValueError):
    pass


class _NonStandardNumber(ValueError):
    pass


def _invalid(line_number: int, message: str) -> InvalidExportError:
    return InvalidExportError(message, line_number=line_number)


class _BoundedLines:
    def __init__(self, stream: BinaryIO, limits: ReaderLimits) -> None:
        self._stream = stream
        self._limits = limits
        self._buffer = bytearray()
        self._total_bytes = 0
        self._line_number = 0
        self._eof = False

    def _fill(self) -> None:
        remaining = self._limits.max_input_bytes - self._total_bytes
        if remaining <= 0:
            request_size = 1
        else:
            request_size = min(
                _READ_CHUNK_BYTES,
                self._limits.max_record_bytes + 1,
                remaining,
            )
        try:
            chunk = self._stream.read(request_size)
        except (OSError, ValueError):
            raise InputReadError("input stream could not be read") from None
        if not isinstance(chunk, bytes):
            raise InputReadError("input stream must provide bytes")
        if len(chunk) > request_size:
            raise InputReadError("input stream exceeded the requested read size")
        if not chunk:
            self._eof = True
            return
        if remaining <= 0:
            raise ResourceLimitError(
                "maximum input size exceeded",
                line_number=self._line_number + 1,
            )
        self._total_bytes += len(chunk)
        self._buffer.extend(chunk)

    def read_line(self) -> tuple[int, bytes] | None:
        line = bytearray()
        while True:
            newline = self._buffer.find(b"\n")
            if newline >= 0:
                segment_length = newline + 1
                if len(line) + segment_length > self._limits.max_record_bytes:
                    raise ResourceLimitError(
                        "maximum record size exceeded",
                        line_number=self._line_number + 1,
                    )
                line.extend(self._buffer[:segment_length])
                del self._buffer[:segment_length]
                self._line_number += 1
                return self._line_number, bytes(line)

            if self._buffer:
                if len(line) + len(self._buffer) > self._limits.max_record_bytes:
                    raise ResourceLimitError(
                        "maximum record size exceeded",
                        line_number=self._line_number + 1,
                    )
                line.extend(self._buffer)
                self._buffer.clear()

            if self._eof:
                if not line:
                    return None
                self._line_number += 1
                return self._line_number, bytes(line)
            self._fill()


def _object_from_pairs(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, value in pairs:
        if key in result:
            raise _DuplicateObjectKey()
        result[key] = value
    return result


def _reject_constant(value: str) -> object:
    raise _NonStandardNumber(value)


def _parse_finite_float(value: str) -> float:
    parsed = float(value)
    if not math.isfinite(parsed):
        raise _NonStandardNumber()
    return parsed


def _parse_json_line(line: bytes, line_number: int) -> dict[str, object]:
    content = line[:-1] if line.endswith(b"\n") else line
    try:
        text = content.decode("utf-8", errors="strict")
    except UnicodeDecodeError:
        raise _invalid(line_number, "record is not valid UTF-8") from None
    try:
        value = json.loads(
            text,
            object_pairs_hook=_object_from_pairs,
            parse_constant=_reject_constant,
            parse_float=_parse_finite_float,
        )
    except (
        json.JSONDecodeError,
        _DuplicateObjectKey,
        _NonStandardNumber,
        RecursionError,
        ValueError,
    ):
        raise _invalid(line_number, "record is not valid strict JSON") from None
    if not isinstance(value, dict):
        raise _invalid(line_number, "each record must be a JSON object")
    return value


def _required_string(value: object, line_number: int) -> str:
    if type(value) is not str:
        raise _invalid(line_number, "field has an invalid type")
    return value


def _uuid(value: object, line_number: int) -> str:
    text = _required_string(value, line_number)
    if not _UUID_PATTERN.fullmatch(text):
        raise _invalid(line_number, "field must be a canonical UUID")
    try:
        return str(uuid.UUID(text))
    except ValueError:
        raise _invalid(line_number, "field must be a canonical UUID") from None


def _timestamp(value: object, line_number: int) -> datetime:
    text = _required_string(value, line_number)
    if not _TIMESTAMP_PATTERN.fullmatch(text):
        raise _invalid(line_number, "field must be a timezone-aware ISO timestamp")
    try:
        parsed = datetime.fromisoformat(
            text[:-1] + "+00:00" if text.endswith("Z") else text
        )
        return parsed.astimezone(UTC)
    except (ValueError, OverflowError):
        raise _invalid(
            line_number, "field must be a valid calendar timestamp"
        ) from None


def _calendar_date(value: object, line_number: int) -> date:
    text = _required_string(value, line_number)
    if not _DATE_PATTERN.fullmatch(text):
        raise _invalid(line_number, "field must be an ISO calendar date")
    try:
        return date.fromisoformat(text)
    except ValueError:
        raise _invalid(line_number, "field must be a valid calendar date") from None


def _strict_int(value: object, line_number: int) -> int:
    if type(value) is not int:
        raise _invalid(line_number, "field must be an integer")
    return value


def _nullable_uuid(value: object, line_number: int) -> str | None:
    return None if value is None else _uuid(value, line_number)


def _nullable_timestamp(value: object, line_number: int) -> datetime | None:
    return None if value is None else _timestamp(value, line_number)


def _nullable_date(value: object, line_number: int) -> date | None:
    return None if value is None else _calendar_date(value, line_number)


def _fields_match(
    value: dict[str, object], expected: set[str], line_number: int
) -> None:
    if value.keys() != expected:
        raise _invalid(line_number, "record fields do not match the contract")


def _record_type(value: dict[str, object], line_number: int) -> str:
    record_type = value.get("recordType")
    if type(record_type) is not str:
        raise _invalid(line_number, "recordType is required")
    return record_type


def _header(value: dict[str, object], line_number: int) -> ExportHeader:
    if _record_type(value, line_number) != "header":
        raise _invalid(line_number, "the first record must be the header")
    version = _strict_int(value.get("version"), line_number)
    if version != EXPORT_VERSION:
        raise UnsupportedContractError(
            "unsupported export contract version", line_number=line_number
        )
    if _required_string(value.get("format"), line_number) != EXPORT_FORMAT:
        raise UnsupportedContractError(
            "unsupported export contract format", line_number=line_number
        )
    _fields_match(value, _HEADER_FIELDS, line_number)
    organization_id = _uuid(value["organizationId"], line_number)
    project_id = _nullable_uuid(value["projectId"], line_number)
    period_start = _timestamp(value["periodStart"], line_number)
    period_end = _timestamp(value["periodEnd"], line_number)
    as_of = _timestamp(value["asOf"], line_number)
    exported_at = _timestamp(value["exportedAt"], line_number)
    if period_start >= period_end or period_end > as_of:
        raise _invalid(line_number, "reporting period boundaries are invalid")
    return ExportHeader(
        organization_id=organization_id,
        project_id=project_id,
        period_start=period_start,
        period_end=period_end,
        as_of=as_of,
        exported_at=exported_at,
    )


def _status(value: object, line_number: int) -> str:
    text = _required_string(value, line_number)
    if text not in TASK_STATUSES:
        raise _invalid(line_number, "field contains an unsupported task status")
    return text


def _task_snapshot(
    value: dict[str, object],
    header: ExportHeader,
    line_number: int,
) -> TaskSnapshot:
    _fields_match(value, _TASK_FIELDS, line_number)
    organization_id = _uuid(value["organizationId"], line_number)
    project_id = _uuid(value["projectId"], line_number)
    if organization_id != header.organization_id:
        raise _invalid(line_number, "task organization does not match header scope")
    if header.project_id is not None and project_id != header.project_id:
        raise _invalid(line_number, "task project does not match header scope")

    version = _strict_int(value["version"], line_number)
    if version < 1:
        raise _invalid(line_number, "task version must be positive")
    status = _status(value["status"], line_number)
    created_at = _timestamp(value["createdAt"], line_number)
    updated_at = _timestamp(value["updatedAt"], line_number)
    completed_at = _nullable_timestamp(value["completedAt"], line_number)
    archived_at = _nullable_timestamp(value["archivedAt"], line_number)
    if created_at > updated_at or updated_at > header.as_of:
        raise _invalid(line_number, "task snapshot timestamps are inconsistent")
    if completed_at is not None and not (created_at <= completed_at <= header.as_of):
        raise _invalid(line_number, "task completion timestamp is inconsistent")
    if archived_at is not None and not (created_at <= archived_at <= header.as_of):
        raise _invalid(line_number, "task archive timestamp is inconsistent")
    if (status == "DONE") != (completed_at is not None):
        raise _invalid(line_number, "task status and completion timestamp disagree")

    due_on = _nullable_date(value["dueOn"], line_number)
    assignee_id = _nullable_uuid(value["assigneeId"], line_number)
    return TaskSnapshot(
        organization_id=organization_id,
        project_id=project_id,
        task_id=_uuid(value["taskId"], line_number),
        version=version,
        status=status,
        due_on=due_on,
        assignee_id=assignee_id,
        created_at=created_at,
        updated_at=updated_at,
        completed_at=completed_at,
        archived_at=archived_at,
    )


def _change(
    value: object,
    parser: Callable[[object, int], ValueT],
    line_number: int,
    *,
    allow_equal: bool = False,
) -> FieldChange[ValueT]:
    if not isinstance(value, dict) or value.keys() != {"old", "new"}:
        raise _invalid(line_number, "activity delta change has an invalid shape")
    old = parser(value["old"], line_number)
    new = parser(value["new"], line_number)
    if old == new and not allow_equal:
        raise _invalid(line_number, "activity delta contains an unchanged value")
    return FieldChange(old=old, new=new)


def _created_delta(value: object, task_id: str, line_number: int) -> TaskCreatedDelta:
    if not isinstance(value, dict):
        raise _invalid(line_number, "activity delta must be an object")
    if value.keys() != _TASK_CREATED_DELTA_FIELDS:
        raise _invalid(
            line_number, "task.created delta fields do not match the contract"
        )
    delta_task_id = _uuid(value["taskId"], line_number)
    if delta_task_id != task_id:
        raise _invalid(line_number, "task.created delta references another task")
    return TaskCreatedDelta(
        task_id=delta_task_id,
        status=_status(value["status"], line_number),
        assignee_id=_nullable_uuid(value["assigneeId"], line_number),
    )


def _updated_delta(value: object, line_number: int) -> TaskUpdatedDelta:
    if not isinstance(value, dict):
        raise _invalid(line_number, "activity delta must be an object")
    if not value.keys() <= _TASK_UPDATED_DELTA_FIELDS:
        raise _invalid(
            line_number, "task.updated delta fields do not match the contract"
        )

    status_change = (
        _change(value["status"], _status, line_number) if "status" in value else None
    )
    due_on_change = (
        _change(value["dueOn"], _nullable_date, line_number)
        if "dueOn" in value
        else None
    )
    assignee_change = (
        _change(value["assigneeId"], _nullable_uuid, line_number)
        if "assigneeId" in value
        else None
    )
    completed_change = (
        _change(
            value["completedAt"],
            _nullable_timestamp,
            line_number,
            allow_equal=True,
        )
        if "completedAt" in value
        else None
    )
    if (status_change is None) != (completed_change is None):
        raise _invalid(
            line_number, "status and completion delta fields must appear together"
        )
    if status_change is not None and completed_change is not None:
        old_is_done = status_change.old == "DONE"
        new_is_done = status_change.new == "DONE"
        if (completed_change.old is not None) != old_is_done or (
            completed_change.new is not None
        ) != new_is_done:
            raise _invalid(
                line_number, "status and completion delta values are inconsistent"
            )
    return TaskUpdatedDelta(
        status=status_change,
        due_on=due_on_change,
        assignee_id=assignee_change,
        completed_at=completed_change,
    )


def _activity_record(
    value: dict[str, object],
    header: ExportHeader,
    tasks: dict[str, TaskSnapshot],
    line_number: int,
) -> ActivityRecord:
    _fields_match(value, _ACTIVITY_FIELDS, line_number)
    organization_id = _uuid(value["organizationId"], line_number)
    project_id = _uuid(value["projectId"], line_number)
    if organization_id != header.organization_id:
        raise _invalid(line_number, "activity organization does not match header scope")
    if header.project_id is not None and project_id != header.project_id:
        raise _invalid(line_number, "activity project does not match header scope")

    task_id = _uuid(value["taskId"], line_number)
    task = tasks.get(task_id)
    if task is None:
        raise _invalid(line_number, "activity references a missing task snapshot")
    if task.organization_id != organization_id or task.project_id != project_id:
        raise _invalid(line_number, "activity task scope does not match its snapshot")

    activity_id = _uuid(value["activityId"], line_number)
    occurred_at = _timestamp(value["occurredAt"], line_number)
    if occurred_at > header.as_of:
        raise _invalid(line_number, "activity occurs after the observation time")
    accepted_version = _strict_int(value["acceptedVersion"], line_number)
    if accepted_version < 1:
        raise _invalid(line_number, "accepted task version must be positive")
    if accepted_version > task.version:
        raise _invalid(
            line_number, "activity version exceeds its task snapshot version"
        )

    actor_kind = _required_string(value["actorKind"], line_number)
    if actor_kind not in ACTOR_KINDS:
        raise _invalid(line_number, "activity actor kind is unsupported")
    actor_member_id = _nullable_uuid(value["actorMemberId"], line_number)
    if (actor_kind == "member") != (actor_member_id is not None):
        raise _invalid(line_number, "activity actor fields are inconsistent")

    kind = _required_string(value["kind"], line_number)
    if kind not in ACTIVITY_KINDS:
        raise _invalid(line_number, "activity kind is unsupported")
    delta: ActivityDelta
    if kind == "task.created":
        delta = _created_delta(value["delta"], task_id, line_number)
    else:
        delta = _updated_delta(value["delta"], line_number)
    return ActivityRecord(
        organization_id=organization_id,
        project_id=project_id,
        activity_id=activity_id,
        task_id=task_id,
        occurred_at=occurred_at,
        accepted_version=accepted_version,
        actor_kind=actor_kind,
        actor_member_id=actor_member_id,
        kind=kind,
        delta=delta,
    )


class _UniquenessState:
    def __init__(self, connection: sqlite3.Connection) -> None:
        self._connection = connection
        self._pending_records = 0

    @classmethod
    def create(cls, database_path: Path) -> _UniquenessState:
        connection: sqlite3.Connection | None = None
        try:
            connection = sqlite3.connect(database_path)
            connection.execute(f"PRAGMA cache_size = -{_SQLITE_CACHE_KIB}")
            connection.execute("PRAGMA temp_store = FILE")
            connection.execute("PRAGMA mmap_size = 0")
            connection.execute("PRAGMA journal_mode = DELETE")
            connection.execute("PRAGMA synchronous = NORMAL")
            connection.execute(
                "CREATE TABLE task_snapshot_ids (task_id TEXT PRIMARY KEY)"
            )
            connection.execute(
                "CREATE TABLE activity_ids (activity_id TEXT PRIMARY KEY)"
            )
            connection.execute(
                "CREATE TABLE accepted_versions ("
                "task_id TEXT NOT NULL, accepted_version TEXT NOT NULL, "
                "PRIMARY KEY (task_id, accepted_version))"
            )
            connection.commit()
        except (OSError, sqlite3.Error) as error:
            if connection is not None:
                try:
                    connection.close()
                except sqlite3.Error:
                    error.add_note("temporary SQLite connection cleanup also failed")
            raise TemporaryStorageError("temporary uniqueness storage failed") from None
        if connection is None:
            raise TemporaryStorageError("temporary uniqueness storage failed")
        return cls(connection)

    def _insert_unique(
        self,
        sql: str,
        parameters: tuple[str, ...],
        duplicate_message: str,
        line_number: int,
    ) -> None:
        try:
            self._connection.execute(sql, parameters)
        except sqlite3.IntegrityError:
            raise _invalid(line_number, duplicate_message) from None
        except sqlite3.Error:
            raise TemporaryStorageError(
                "temporary uniqueness storage failed", line_number=line_number
            ) from None

    def _record_complete(self, line_number: int) -> None:
        self._pending_records += 1
        if self._pending_records >= _SQLITE_BATCH_RECORDS:
            self.commit(line_number)

    def add_task(self, task: TaskSnapshot, line_number: int) -> None:
        self._insert_unique(
            "INSERT INTO task_snapshot_ids (task_id) VALUES (?)",
            (task.task_id,),
            "duplicate task snapshot",
            line_number,
        )
        self._record_complete(line_number)

    def add_activity(self, activity: ActivityRecord, line_number: int) -> None:
        self._insert_unique(
            "INSERT INTO activity_ids (activity_id) VALUES (?)",
            (activity.activity_id,),
            "duplicate activity ID",
            line_number,
        )
        self._insert_unique(
            "INSERT INTO accepted_versions (task_id, accepted_version) VALUES (?, ?)",
            (activity.task_id, str(activity.accepted_version)),
            "duplicate accepted task version",
            line_number,
        )
        self._record_complete(line_number)

    def commit(self, line_number: int | None = None) -> None:
        try:
            self._connection.commit()
        except sqlite3.Error:
            raise TemporaryStorageError(
                "temporary uniqueness storage failed", line_number=line_number
            ) from None
        self._pending_records = 0


def _records(
    stream: BinaryIO,
    limits: ReaderLimits,
    state: _UniquenessState,
) -> Iterator[ExportRecord]:
    lines = _BoundedLines(stream, limits)
    first = lines.read_line()
    if first is None:
        raise InvalidExportError("export is missing its header", line_number=1)
    header_line, header_bytes = first
    header = _header(_parse_json_line(header_bytes, header_line), header_line)
    tasks: dict[str, TaskSnapshot] = {}
    yield header

    activity_started = False
    task_count = 0
    activity_count = 0
    previous_activity_key: tuple[datetime, str] | None = None
    while (line := lines.read_line()) is not None:
        line_number, raw_line = line
        value = _parse_json_line(raw_line, line_number)
        record_type = _record_type(value, line_number)
        if record_type == "header":
            raise _invalid(line_number, "header must appear exactly once and first")
        if record_type == "task":
            if activity_started:
                raise _invalid(line_number, "task snapshots must precede activities")
            if task_count >= limits.max_task_snapshots:
                raise ResourceLimitError(
                    "maximum task snapshot count exceeded", line_number=line_number
                )
            task = _task_snapshot(value, header, line_number)
            state.add_task(task, line_number)
            tasks[task.task_id] = task
            task_count += 1
            yield task
            continue
        if record_type != "activity":
            raise _invalid(line_number, "recordType is unsupported")

        activity_started = True
        if activity_count >= limits.max_activity_records:
            raise ResourceLimitError(
                "maximum activity record count exceeded", line_number=line_number
            )
        activity = _activity_record(value, header, tasks, line_number)
        activity_key = (activity.occurred_at, activity.activity_id)
        if previous_activity_key is not None and activity_key < previous_activity_key:
            raise _invalid(line_number, "activities are not in required order")
        state.add_activity(activity, line_number)
        previous_activity_key = activity_key
        activity_count += 1
        yield activity
    state.commit()


@contextmanager
def open_export(
    stream: BinaryIO,
    *,
    limits: ReaderLimits = DEFAULT_READER_LIMITS,
) -> Generator[Iterator[ExportRecord], None, None]:
    """Yield validated records; close this context to release temporary SQLite state.

    The binary input stream remains owned by the caller. Consume the iterator
    inside the context manager, including when stopping before end-of-file.
    """
    temporary_directory: TemporaryDirectory | None = None
    connection: sqlite3.Connection | None = None
    records: Iterator[ExportRecord] | None = None
    primary_error: BaseException | None = None
    try:
        try:
            temporary_directory = TemporaryDirectory(prefix="worksphere-export-")
            database_path = Path(temporary_directory.name) / "validation.sqlite3"
            state = _UniquenessState.create(database_path)
            connection = state._connection
        except (OSError, sqlite3.Error):
            raise TemporaryStorageError(
                "temporary uniqueness storage could not be created"
            ) from None
        records = _records(stream, limits, state)
        yield records
    except BaseException as error:
        primary_error = error
        raise
    finally:
        cleanup_failed = False
        if records is not None:
            records.close()
        if connection is not None:
            try:
                connection.close()
            except sqlite3.Error:
                cleanup_failed = True
        if temporary_directory is not None:
            try:
                temporary_directory.cleanup()
            except OSError:
                cleanup_failed = True
        if cleanup_failed:
            if primary_error is not None:
                primary_error.add_note(
                    "temporary export validation resources could not be fully cleaned up"
                )
            else:
                raise TemporaryStorageError(
                    "temporary export validation resources could not be fully cleaned up"
                )


__all__ = ["open_export"]
