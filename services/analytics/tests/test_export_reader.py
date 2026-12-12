import io
import json
import uuid
from datetime import UTC, datetime
from pathlib import Path

import pytest

from worksphere_metrics.export_contract import (
    ActivityRecord,
    ExportHeader,
    InputReadError,
    InvalidExportError,
    ReaderLimits,
    ResourceLimitError,
    TaskSnapshot,
    TaskUpdatedDelta,
    TemporaryStorageError,
    UnsupportedContractError,
)
from worksphere_metrics.export_reader import open_export

ORG_ID = "00000000-0000-4000-8000-000000000001"
PROJECT_ID = "00000000-0000-4000-8000-000000000002"
OTHER_PROJECT_ID = "00000000-0000-4000-8000-000000000003"
TASK_ID = "00000000-0000-4000-8000-000000000004"
OTHER_TASK_ID = "00000000-0000-4000-8000-000000000005"
ACTIVITY_ID = "00000000-0000-4000-8000-000000000006"
OTHER_ACTIVITY_ID = "00000000-0000-4000-8000-000000000007"
MEMBER_ID = "00000000-0000-4000-8000-000000000008"


def header_record(**changes: object) -> dict[str, object]:
    result: dict[str, object] = {
        "recordType": "header",
        "format": "worksphere.task-activity-export",
        "version": 1,
        "organizationId": ORG_ID,
        "projectId": PROJECT_ID,
        "periodStart": "2027-01-01T00:00:00Z",
        "periodEnd": "2027-01-08T00:00:00Z",
        "asOf": "2027-01-10T00:00:00Z",
        "exportedAt": "2027-01-10T00:00:00Z",
    }
    result.update(changes)
    return result


def task_record(**changes: object) -> dict[str, object]:
    result: dict[str, object] = {
        "recordType": "task",
        "organizationId": ORG_ID,
        "projectId": PROJECT_ID,
        "taskId": TASK_ID,
        "version": 2,
        "status": "IN_PROGRESS",
        "dueOn": "2027-01-12",
        "assigneeId": MEMBER_ID,
        "createdAt": "2027-01-01T00:00:00Z",
        "updatedAt": "2027-01-09T00:00:00Z",
        "completedAt": None,
        "archivedAt": None,
    }
    result.update(changes)
    return result


def activity_record(**changes: object) -> dict[str, object]:
    result: dict[str, object] = {
        "recordType": "activity",
        "organizationId": ORG_ID,
        "projectId": PROJECT_ID,
        "activityId": ACTIVITY_ID,
        "taskId": TASK_ID,
        "occurredAt": "2027-01-02T00:00:00Z",
        "acceptedVersion": 1,
        "actorKind": "member",
        "actorMemberId": MEMBER_ID,
        "kind": "task.created",
        "delta": {"taskId": TASK_ID, "status": "TODO", "assigneeId": MEMBER_ID},
    }
    result.update(changes)
    return result


def encode_records(*records: dict[str, object]) -> bytes:
    return b"".join(
        json.dumps(record, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        + b"\n"
        for record in records
    )


def read_records(
    payload: bytes, limits: ReaderLimits | None = None
) -> list[ExportHeader | TaskSnapshot | ActivityRecord]:
    with open_export(io.BytesIO(payload), limits=limits or ReaderLimits()) as records:
        return list(records)


def test_minimal_header_and_task_records_are_typed_and_canonicalized() -> None:
    upper_org = ORG_ID.upper()
    records = read_records(
        encode_records(
            header_record(organizationId=upper_org),
            task_record(organizationId=upper_org, taskId=TASK_ID.upper()),
        )
    )

    assert isinstance(records[0], ExportHeader)
    assert records[0].organization_id == ORG_ID
    assert records[0].period_start == datetime(2027, 1, 1, tzinfo=UTC)
    assert isinstance(records[1], TaskSnapshot)
    assert records[1].task_id == TASK_ID
    assert records[1].assignee_id == MEMBER_ID


def test_header_only_export_is_valid() -> None:
    records = read_records(encode_records(header_record()))
    assert len(records) == 1
    assert isinstance(records[0], ExportHeader)


def test_multiple_tasks_activities_and_organization_wide_scope() -> None:
    first_task = task_record()
    second_task = task_record(
        taskId=OTHER_TASK_ID,
        projectId=OTHER_PROJECT_ID,
        version=3,
        status="TODO",
        assigneeId=None,
    )
    first_activity = activity_record()
    second_activity = activity_record(
        activityId=OTHER_ACTIVITY_ID,
        taskId=OTHER_TASK_ID,
        projectId=OTHER_PROJECT_ID,
        occurredAt="2027-01-03T00:00:00Z",
        acceptedVersion=3,
        actorKind="system",
        actorMemberId=None,
        kind="task.updated",
        delta={"dueOn": {"old": "2027-01-12", "new": None}},
    )

    records = read_records(
        encode_records(
            header_record(projectId=None),
            first_task,
            second_task,
            first_activity,
            second_activity,
        )
    )
    assert len(records) == 5
    assert isinstance(records[-1], ActivityRecord)
    assert records[-1].project_id == OTHER_PROJECT_ID


def test_noncontiguous_activity_versions_are_allowed() -> None:
    first = activity_record()
    later = activity_record(
        activityId=OTHER_ACTIVITY_ID,
        occurredAt="2027-01-04T00:00:00Z",
        acceptedVersion=4,
        kind="task.updated",
        delta={
            "status": {"old": "TODO", "new": "IN_PROGRESS"},
            "completedAt": {"old": None, "new": None},
        },
    )
    records = read_records(
        encode_records(header_record(), task_record(version=4), first, later)
    )
    assert [record.accepted_version for record in records[2:]] == [1, 4]


def test_accepts_a_consistent_completion_transition() -> None:
    completion = activity_record(
        activityId=OTHER_ACTIVITY_ID,
        occurredAt="2027-01-05T00:00:00Z",
        acceptedVersion=3,
        kind="task.updated",
        delta={
            "status": {"old": "IN_PROGRESS", "new": "DONE"},
            "completedAt": {
                "old": None,
                "new": "2027-01-05T00:00:00Z",
            },
        },
    )
    records = read_records(
        encode_records(
            header_record(),
            task_record(
                version=3,
                status="DONE",
                completedAt="2027-01-05T00:00:00Z",
            ),
            completion,
        )
    )
    assert isinstance(records[-1], ActivityRecord)


def test_accepts_empty_filtered_update_delta() -> None:
    update = activity_record(
        kind="task.updated",
        delta={},
    )
    records = read_records(encode_records(header_record(), task_record(), update))
    assert isinstance(records[-1], ActivityRecord)
    assert isinstance(records[-1].delta, TaskUpdatedDelta)


def test_offsets_are_normalized_to_utc() -> None:
    records = read_records(
        encode_records(
            header_record(
                periodStart="2027-01-01T05:30:00+05:30",
                periodEnd="2027-01-08T00:00:00+00:00",
            )
        )
    )
    assert records[0].period_start == datetime(2027, 1, 1, tzinfo=UTC)


@pytest.mark.parametrize(
    "timestamp",
    [
        "0001-01-01T00:00:00+01:00",
        "9999-12-31T23:59:59-01:00",
        "2027-01-01T00:00:00+00:60",
        "2027-01-01T00:00:00-01:99",
    ],
)
def test_rejects_invalid_utc_conversion_and_offset_minutes(timestamp: str) -> None:
    with pytest.raises(InvalidExportError, match="line 1: .*timestamp") as error:
        read_records(encode_records(header_record(periodStart=timestamp)))
    assert timestamp not in str(error.value)


def test_rejects_format_with_wrong_type() -> None:
    with pytest.raises(InvalidExportError, match="invalid type"):
        read_records(encode_records(header_record(format=[])))


def test_strict_json_rejects_excessively_nested_data() -> None:
    nested = b"[" * 10_000 + b"0" + b"]" * 10_000
    with pytest.raises(InvalidExportError, match="invalid|strict JSON"):
        read_records(b'{"unrecognized":' + nested + b"}\n")


def test_versions_larger_than_sqlite_integers_still_have_exact_uniqueness() -> None:
    version = 2**64
    records = (
        header_record(),
        task_record(version=version),
        activity_record(acceptedVersion=version - 1, kind="task.updated", delta={}),
        activity_record(
            activityId=OTHER_ACTIVITY_ID,
            acceptedVersion=version,
            kind="task.updated",
            delta={},
        ),
    )
    parsed = read_records(encode_records(*records))
    assert [record.accepted_version for record in parsed[2:]] == [version - 1, version]
    records[-1]["acceptedVersion"] = version - 1
    with pytest.raises(InvalidExportError, match="duplicate accepted task version"):
        read_records(encode_records(*records))


@pytest.mark.parametrize(
    ("payload", "error_type"),
    [
        (b"", InvalidExportError),
        (b" \n", InvalidExportError),
        (b'{"recordType":"header"}\n', InvalidExportError),
        (
            encode_records(header_record(version=2)),
            UnsupportedContractError,
        ),
        (
            encode_records(header_record(), header_record()),
            InvalidExportError,
        ),
        (
            encode_records(header_record(), activity_record()),
            InvalidExportError,
        ),
        (
            encode_records(header_record(), task_record(), header_record()),
            InvalidExportError,
        ),
        (
            encode_records(header_record(), {**task_record(), "private": "secret"}),
            InvalidExportError,
        ),
        (
            encode_records(
                header_record(),
                {key: value for key, value in task_record().items() if key != "dueOn"},
            ),
            InvalidExportError,
        ),
        (
            encode_records(header_record(version=True)),
            InvalidExportError,
        ),
        (
            encode_records(header_record(), task_record(version=True)),
            InvalidExportError,
        ),
        (
            encode_records(header_record(), task_record(version=0)),
            InvalidExportError,
        ),
        (
            encode_records(header_record(), task_record(taskId="not-a-uuid")),
            InvalidExportError,
        ),
        (
            encode_records(header_record(), task_record(status="UNKNOWN")),
            InvalidExportError,
        ),
        (
            encode_records(header_record(), task_record(dueOn="2027-02-30")),
            InvalidExportError,
        ),
        (
            encode_records(
                header_record(),
                task_record(createdAt="2027-01-01T00:00:00"),
            ),
            InvalidExportError,
        ),
        (
            encode_records(
                header_record(),
                task_record(updatedAt="2027-01-11T00:00:00Z"),
            ),
            InvalidExportError,
        ),
        (
            encode_records(header_record(periodEnd="2027-01-01T00:00:00Z")),
            InvalidExportError,
        ),
        (
            encode_records(header_record(periodEnd="2027-01-11T00:00:00Z")),
            InvalidExportError,
        ),
        (
            encode_records(
                header_record(),
                task_record(status="DONE", completedAt=None),
            ),
            InvalidExportError,
        ),
        (
            encode_records(
                header_record(),
                task_record(completedAt="2027-01-11T00:00:00Z"),
            ),
            InvalidExportError,
        ),
        (
            encode_records(header_record(), task_record(organizationId=OTHER_TASK_ID)),
            InvalidExportError,
        ),
        (
            encode_records(header_record(), task_record(projectId=OTHER_PROJECT_ID)),
            InvalidExportError,
        ),
        (
            encode_records(
                header_record(),
                task_record(assigneeId=True),
            ),
            InvalidExportError,
        ),
    ],
)
def test_rejects_invalid_headers_and_task_snapshots(
    payload: bytes, error_type: type[Exception]
) -> None:
    with pytest.raises(error_type):
        read_records(payload)


@pytest.mark.parametrize(
    "raw_line",
    [
        b"{malformed}\n",
        b'{"recordType":"header","recordType":"header"}\n',
        b'{"recordType":"header","x":{"value":1,"value":2}}\n',
        b'{"recordType":"header","value":NaN}\n',
        b'{"recordType":"header","value":Infinity}\n',
        b'{"recordType":"header","value":-Infinity}\n',
        b'{"recordType":"header","value":1e9999}\n',
        b"\xff\n",
    ],
)
def test_rejects_malformed_json_duplicate_keys_invalid_utf8_and_constants(
    raw_line: bytes,
) -> None:
    with pytest.raises(InvalidExportError) as failure:
        read_records(raw_line)
    assert failure.value.line_number == 1


def test_rejects_duplicate_nested_delta_keys_without_exposing_record() -> None:
    raw_activity = (
        b'{"recordType":"activity","organizationId":"'
        + ORG_ID.encode()
        + b'","projectId":"'
        + PROJECT_ID.encode()
        + b'","activityId":"'
        + ACTIVITY_ID.encode()
        + b'","taskId":"'
        + TASK_ID.encode()
        + b'","occurredAt":"2027-01-02T00:00:00Z","acceptedVersion":1,'
        + b'"actorKind":"member","actorMemberId":"'
        + MEMBER_ID.encode()
        + b'","kind":"task.updated","delta":{"dueOn":{"old":null,"old":'
        + b'"SECRET","new":"2027-01-12"}}}\n'
    )
    with pytest.raises(InvalidExportError) as failure:
        read_records(encode_records(header_record(), task_record()) + raw_activity)
    assert "SECRET" not in str(failure.value)
    assert failure.value.line_number == 3


def test_rejects_missing_and_unknown_header_and_activity_fields() -> None:
    incomplete_header = header_record()
    del incomplete_header["exportedAt"]
    with pytest.raises(InvalidExportError):
        read_records(encode_records(incomplete_header))
    with pytest.raises(InvalidExportError):
        read_records(encode_records(header_record(extra="unexpected")))

    incomplete_activity = activity_record()
    del incomplete_activity["acceptedVersion"]
    with pytest.raises(InvalidExportError):
        read_records(
            encode_records(header_record(), task_record(), incomplete_activity)
        )
    with pytest.raises(InvalidExportError):
        read_records(
            encode_records(
                header_record(),
                task_record(),
                activity_record(unexpected="not allowed"),
            )
        )


@pytest.mark.parametrize(
    ("activity_changes", "task_changes"),
    [
        ({"organizationId": OTHER_TASK_ID}, {}),
        ({"projectId": OTHER_PROJECT_ID}, {}),
        ({"taskId": OTHER_TASK_ID}, {}),
        ({"acceptedVersion": 3}, {}),
        ({"acceptedVersion": None}, {}),
        ({"acceptedVersion": True}, {}),
        ({"activityId": "invalid"}, {}),
        ({"occurredAt": "2027-01-02T00:00:00"}, {}),
        ({"actorKind": "member", "actorMemberId": None}, {}),
        ({"actorKind": "system", "actorMemberId": MEMBER_ID}, {}),
        ({"kind": "other.kind"}, {}),
        ({"delta": {"title": {"old": "SECRET", "new": "other"}}}, {}),
        ({"delta": {"dueOn": {"old": "2027-01-12", "new": "2027-01-12"}}}, {}),
        (
            {
                "kind": "task.updated",
                "delta": {"dueOn": {"old": "not-a-date", "new": None}},
            },
            {},
        ),
        (
            {
                "kind": "task.updated",
                "delta": {
                    "status": {"old": "TODO", "new": "TODO"},
                    "completedAt": {"old": None, "new": None},
                },
            },
            {},
        ),
        (
            {
                "kind": "task.updated",
                "delta": {
                    "status": {"old": "TODO", "new": "DONE"},
                    "completedAt": {"old": None, "new": None},
                },
            },
            {},
        ),
        (
            {
                "kind": "task.created",
                "delta": {
                    "taskId": TASK_ID,
                    "status": "TODO",
                    "assigneeId": MEMBER_ID,
                    "description": "SECRET",
                },
            },
            {},
        ),
        (
            {
                "kind": "task.created",
                "delta": {
                    "taskId": OTHER_TASK_ID,
                    "status": "TODO",
                    "assigneeId": MEMBER_ID,
                },
            },
            {},
        ),
        (
            {
                "kind": "task.updated",
                "delta": {"completedAt": {"old": None, "new": None}},
            },
            {},
        ),
        (
            {"occurredAt": "2027-01-11T00:00:00Z"},
            {},
        ),
    ],
)
def test_rejects_invalid_activity_records(
    activity_changes: dict[str, object], task_changes: dict[str, object]
) -> None:
    payload = encode_records(
        header_record(),
        task_record(**task_changes),
        activity_record(**activity_changes),
    )
    with pytest.raises(InvalidExportError) as failure:
        read_records(payload)
    assert "SECRET" not in str(failure.value)
    assert failure.value.line_number == 3


def test_rejects_duplicate_task_snapshots_activity_ids_and_versions() -> None:
    with pytest.raises(InvalidExportError, match="duplicate task snapshot"):
        read_records(encode_records(header_record(), task_record(), task_record()))

    with pytest.raises(InvalidExportError, match="duplicate activity ID"):
        read_records(
            encode_records(
                header_record(), task_record(), activity_record(), activity_record()
            )
        )

    second_version = activity_record(
        activityId=OTHER_ACTIVITY_ID,
        occurredAt="2027-01-03T00:00:00Z",
        kind="task.updated",
        delta={"dueOn": {"old": "2027-01-12", "new": None}},
    )
    with pytest.raises(InvalidExportError, match="duplicate accepted task version"):
        read_records(
            encode_records(
                header_record(), task_record(), activity_record(), second_version
            )
        )


def test_rejects_activity_ordering_and_missing_task_references() -> None:
    later = activity_record(
        activityId=OTHER_ACTIVITY_ID,
        occurredAt="2027-01-04T00:00:00Z",
        acceptedVersion=2,
        kind="task.updated",
        delta={"dueOn": {"old": "2027-01-12", "new": None}},
    )
    with pytest.raises(InvalidExportError, match="not in required order"):
        read_records(
            encode_records(header_record(), task_record(), later, activity_record())
        )
    with pytest.raises(InvalidExportError, match="missing task snapshot"):
        read_records(
            encode_records(
                header_record(),
                task_record(),
                activity_record(taskId=OTHER_TASK_ID),
            )
        )


def test_nonseekable_input_is_read_incrementally_with_bounded_calls() -> None:
    many_tasks = [
        task_record(
            taskId=str(uuid.UUID(int=index + 10)),
            version=1,
            status="TODO",
            assigneeId=None,
        )
        for index in range(100)
    ]
    payload = encode_records(header_record(), *many_tasks)

    class NonSeekable:
        def __init__(self, data: bytes) -> None:
            self.data = data
            self.position = 0
            self.requests: list[int] = []

        def read(self, size: int = -1) -> bytes:
            assert type(size) is int and size > 0
            self.requests.append(size)
            chunk = self.data[self.position : self.position + size]
            self.position += len(chunk)
            return chunk

    stream = NonSeekable(payload)
    with open_export(stream) as records:
        assert isinstance(next(records), ExportHeader)
        assert isinstance(next(records), TaskSnapshot)
        assert stream.position < len(payload)
        assert max(stream.requests) <= 8192
    assert not hasattr(stream, "seek")


def test_record_and_total_input_limits_are_enforced_before_unbounded_reads() -> None:
    payload = encode_records(header_record())
    with pytest.raises(ResourceLimitError, match="record size"):
        read_records(payload, ReaderLimits(max_record_bytes=32))
    with pytest.raises(ResourceLimitError, match="input size"):
        read_records(payload, ReaderLimits(max_input_bytes=32))
    assert (
        len(
            read_records(
                payload,
                ReaderLimits(
                    max_record_bytes=len(payload),
                    max_input_bytes=len(payload),
                ),
            )
        )
        == 1
    )


def test_task_and_activity_count_limits_are_enforced() -> None:
    second_task = task_record(taskId=OTHER_TASK_ID)
    with pytest.raises(ResourceLimitError, match="task snapshot count"):
        read_records(
            encode_records(header_record(), task_record(), second_task),
            ReaderLimits(max_task_snapshots=1),
        )

    second_activity = activity_record(
        activityId=OTHER_ACTIVITY_ID,
        occurredAt="2027-01-03T00:00:00Z",
        acceptedVersion=2,
        kind="task.updated",
        delta={"dueOn": {"old": "2027-01-12", "new": None}},
    )
    with pytest.raises(ResourceLimitError, match="activity record count"):
        read_records(
            encode_records(
                header_record(), task_record(), activity_record(), second_activity
            ),
            ReaderLimits(max_activity_records=1),
        )


def test_uniqueness_batches_accept_more_than_one_thousand_snapshots() -> None:
    snapshots = [
        task_record(
            taskId=str(uuid.UUID(int=index + 100_000)),
            version=1,
            status="TODO",
            assigneeId=None,
        )
        for index in range(1001)
    ]
    records = read_records(encode_records(header_record(), *snapshots))
    assert len(records) == 1002


class _TrackingTemporaryDirectory:
    real_factory = None
    paths: list[Path] = []

    def __init__(self, **kwargs: object) -> None:
        assert type(self).real_factory is not None
        self._directory = type(self).real_factory(**kwargs)
        self.paths.append(Path(self._directory.name))

    @property
    def name(self) -> str:
        return self._directory.name

    def cleanup(self) -> None:
        self._directory.cleanup()


def _track_temporary_directories(monkeypatch: pytest.MonkeyPatch) -> list[Path]:
    import tempfile

    _TrackingTemporaryDirectory.real_factory = tempfile.TemporaryDirectory
    _TrackingTemporaryDirectory.paths = []
    monkeypatch.setattr(
        "worksphere_metrics.export_reader.TemporaryDirectory",
        _TrackingTemporaryDirectory,
    )
    return _TrackingTemporaryDirectory.paths


def test_temporary_sqlite_is_removed_after_success_validation_failure_and_early_exit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    paths = _track_temporary_directories(monkeypatch)
    assert len(read_records(encode_records(header_record(), task_record()))) == 2
    assert len(paths) == 1 and not paths[0].exists()

    with pytest.raises(InvalidExportError):
        read_records(encode_records(header_record(), task_record(status="INVALID")))
    assert len(paths) == 2 and not paths[1].exists()

    with open_export(
        io.BytesIO(encode_records(header_record(), task_record()))
    ) as records:
        next(records)
    assert len(paths) == 3 and not paths[2].exists()


def test_temporary_storage_and_input_read_failures_are_safe(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fail_directory(**kwargs: object) -> None:
        assert kwargs == {"prefix": "worksphere-export-"}
        raise OSError("synthetic filesystem failure")

    monkeypatch.setattr(
        "worksphere_metrics.export_reader.TemporaryDirectory",
        fail_directory,
    )
    with pytest.raises(TemporaryStorageError) as failure:
        read_records(encode_records(header_record()))
    assert "synthetic filesystem failure" not in str(failure.value)
    monkeypatch.undo()

    class BrokenInput:
        def read(self, size: int) -> bytes:
            assert size > 0
            raise OSError("synthetic input failure")

    with pytest.raises(InputReadError) as failure:
        with open_export(BrokenInput()) as records:  # type: ignore[arg-type]
            next(records)
    assert failure.value.code == "input_read_failure"
    assert "synthetic input failure" not in str(failure.value)


def test_sqlite_creation_failure_is_reported_without_leaking_details(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import worksphere_metrics.export_reader as export_reader

    def fail_connect(path: Path) -> None:
        assert path.name == "validation.sqlite3"
        raise OSError("synthetic database failure")

    monkeypatch.setattr(export_reader.sqlite3, "connect", fail_connect)
    with pytest.raises(TemporaryStorageError) as failure:
        read_records(encode_records(header_record()))
    assert "synthetic database failure" not in str(failure.value)


def test_sqlite_full_stops_processing_and_cleans_up(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from worksphere_metrics import export_reader

    paths = _track_temporary_directories(monkeypatch)
    create = export_reader._UniquenessState.create

    def restrict_pages(path: Path) -> export_reader._UniquenessState:
        state = create(path)
        connection = state._connection
        pages = connection.execute("PRAGMA page_count").fetchone()[0]
        connection.execute(f"PRAGMA max_page_count = {pages}")
        return state

    monkeypatch.setattr(export_reader._UniquenessState, "create", restrict_pages)
    stream = io.BytesIO(
        encode_records(
            header_record(),
            *(task_record(taskId=str(uuid.UUID(int=index))) for index in range(1000)),
        )
    )
    with pytest.raises(
        TemporaryStorageError, match="temporary uniqueness storage failed"
    ):
        with open_export(stream) as records:
            for _ in records:
                pass
    assert not stream.closed
    assert len(paths) == 1 and not paths[0].exists()


def test_cleanup_failure_does_not_hide_primary_validation_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    real_factory = __import__("tempfile").TemporaryDirectory

    class CleanupFailure:
        def __init__(self, **kwargs: object) -> None:
            self._directory = real_factory(**kwargs)
            self.name = self._directory.name

        def cleanup(self) -> None:
            self._directory.cleanup()
            raise OSError("synthetic cleanup failure")

    monkeypatch.setattr(
        "worksphere_metrics.export_reader.TemporaryDirectory",
        CleanupFailure,
    )
    with pytest.raises(InvalidExportError) as failure:
        read_records(encode_records(header_record(), task_record(status="INVALID")))
    assert failure.value.line_number == 2
    with pytest.raises(TemporaryStorageError):
        read_records(encode_records(header_record()))


def test_reader_limits_reject_booleans_and_nonpositive_values() -> None:
    with pytest.raises(ValueError):
        ReaderLimits(max_task_snapshots=True)
    with pytest.raises(ValueError):
        ReaderLimits(max_input_bytes=0)
