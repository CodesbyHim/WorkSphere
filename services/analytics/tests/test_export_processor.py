import io
import json
import uuid
from datetime import UTC, datetime, timedelta
from decimal import Decimal, localcontext
from pathlib import Path

import pytest

from worksphere_metrics.export_contract import (
    InvalidExportError,
)
from worksphere_metrics.processor import (
    REPORT_FORMAT,
    REPORT_VERSION,
    OverdueTaskDetail,
    TaskActivityReport,
    process_export,
)

ORG_ID = "00000000-0000-4000-8000-000000000001"
PROJECT_A = "00000000-0000-4000-8000-000000000002"
PROJECT_B = "00000000-0000-4000-8000-000000000003"
MEMBER_ID = "00000000-0000-4000-8000-000000000004"
PERIOD_START = "2027-01-01T00:00:00Z"
PERIOD_END = "2027-01-11T00:00:00Z"
AS_OF = "2027-01-12T00:00:00Z"


def task_id(number: int) -> str:
    return str(uuid.UUID(int=100 + number))


def header_record(**changes: object) -> dict[str, object]:
    result: dict[str, object] = {
        "recordType": "header",
        "format": "worksphere.task-activity-export",
        "version": 1,
        "organizationId": ORG_ID,
        "projectId": None,
        "periodStart": PERIOD_START,
        "periodEnd": PERIOD_END,
        "asOf": AS_OF,
        "exportedAt": AS_OF,
    }
    result.update(changes)
    return result


def task_record(
    number: int,
    *,
    project_id: str = PROJECT_A,
    version: int = 1,
    status: str = "TODO",
    due_on: str | None = None,
    assignee_id: str | None = None,
    created_at: str = "2026-12-01T00:00:00Z",
    updated_at: str = "2027-01-01T00:00:00Z",
    completed_at: str | None = None,
    archived_at: str | None = None,
    organization_id: str = ORG_ID,
) -> dict[str, object]:
    return {
        "recordType": "task",
        "organizationId": organization_id,
        "projectId": project_id,
        "taskId": task_id(number),
        "version": version,
        "status": status,
        "dueOn": due_on,
        "assigneeId": assignee_id,
        "createdAt": created_at,
        "updatedAt": updated_at,
        "completedAt": completed_at,
        "archivedAt": archived_at,
    }


class ActivityFactory:
    def __init__(self) -> None:
        self._next_id = 1000

    def create(
        self,
        number: int,
        occurred_at: str,
        version: int,
        *,
        project_id: str = PROJECT_A,
        status: str = "TODO",
        assignee_id: str | None = None,
    ) -> dict[str, object]:
        return self._record(
            number,
            occurred_at,
            version,
            project_id,
            "task.created",
            {
                "taskId": task_id(number),
                "status": status,
                "assigneeId": assignee_id,
            },
        )

    def update(
        self,
        number: int,
        occurred_at: str,
        version: int,
        delta: dict[str, object],
        *,
        project_id: str = PROJECT_A,
    ) -> dict[str, object]:
        return self._record(
            number,
            occurred_at,
            version,
            project_id,
            "task.updated",
            delta,
        )

    def _record(
        self,
        number: int,
        occurred_at: str,
        version: int,
        project_id: str,
        kind: str,
        delta: dict[str, object],
    ) -> dict[str, object]:
        activity_id_value = str(uuid.UUID(int=self._next_id))
        self._next_id += 1
        return {
            "recordType": "activity",
            "organizationId": ORG_ID,
            "projectId": project_id,
            "activityId": activity_id_value,
            "taskId": task_id(number),
            "occurredAt": occurred_at,
            "acceptedVersion": version,
            "actorKind": "member",
            "actorMemberId": MEMBER_ID,
            "kind": kind,
            "delta": delta,
        }


def encode_records(*records: dict[str, object]) -> bytes:
    return b"".join(
        json.dumps(record, separators=(",", ":")).encode("utf-8") + b"\n"
        for record in records
    )


def main_export() -> bytes:
    activities = ActivityFactory()
    events = [
        activities.create(3, "2026-12-31T00:00:00Z", 1),
        activities.create(6, "2026-12-31T00:00:00Z", 1, project_id=PROJECT_B),
        activities.update(
            3,
            "2027-01-01T00:00:00Z",
            2,
            {
                "status": {"old": "TODO", "new": "DONE"},
                "completedAt": {
                    "old": None,
                    "new": "2027-01-01T00:00:00Z",
                },
            },
        ),
        activities.create(1, "2027-01-01T00:00:01Z", 1),
        activities.update(
            1,
            "2027-01-02T00:00:00Z",
            2,
            {
                "status": {"old": "TODO", "new": "DONE"},
                "completedAt": {
                    "old": None,
                    "new": "2027-01-02T00:00:00Z",
                },
            },
        ),
        activities.update(
            1,
            "2027-01-03T00:00:00Z",
            4,
            {
                "status": {"old": "DONE", "new": "IN_PROGRESS"},
                "completedAt": {
                    "old": "2027-01-02T00:00:00Z",
                    "new": None,
                },
            },
        ),
        activities.update(
            1,
            "2027-01-04T00:00:00Z",
            6,
            {
                "status": {"old": "IN_PROGRESS", "new": "DONE"},
                "completedAt": {
                    "old": None,
                    "new": "2027-01-04T00:00:00Z",
                },
            },
        ),
        activities.update(
            1,
            "2027-01-05T00:00:00Z",
            7,
            {
                "status": {"old": "DONE", "new": "IN_PROGRESS"},
                "completedAt": {
                    "old": "2027-01-04T00:00:00Z",
                    "new": None,
                },
            },
        ),
        activities.create(
            2,
            "2027-01-06T00:00:00Z",
            1,
            status="DONE",
        ),
        activities.update(5, "2027-01-07T00:00:00Z", 2, {}),
        activities.update(
            6,
            "2027-01-08T00:00:00Z",
            3,
            {"dueOn": {"old": "2027-01-08", "new": "2027-01-07"}},
            project_id=PROJECT_B,
        ),
        activities.update(
            10,
            "2027-01-09T00:00:00Z",
            3,
            {
                "status": {"old": "IN_PROGRESS", "new": "DONE"},
                "completedAt": {
                    "old": None,
                    "new": "2027-01-09T00:00:00Z",
                },
            },
        ),
        activities.update(
            4,
            "2027-01-11T00:00:00Z",
            2,
            {
                "status": {"old": "IN_PROGRESS", "new": "DONE"},
                "completedAt": {
                    "old": None,
                    "new": "2027-01-11T00:00:00Z",
                },
            },
        ),
    ]
    events.sort(key=lambda event: (event["occurredAt"], event["activityId"]))
    snapshots = [
        task_record(
            1,
            version=7,
            status="IN_PROGRESS",
            due_on="2027-01-10",
        ),
        task_record(
            2,
            version=1,
            status="DONE",
            due_on="2027-01-05",
            created_at="2027-01-06T00:00:00Z",
            updated_at="2027-01-06T00:00:00Z",
            completed_at="2027-01-06T00:00:00Z",
        ),
        task_record(
            3,
            version=2,
            status="DONE",
            due_on="2027-01-01",
            completed_at="2027-01-01T00:00:00Z",
            updated_at="2027-01-01T00:00:00Z",
        ),
        task_record(
            4,
            version=2,
            status="DONE",
            due_on="2027-01-08",
            completed_at="2027-01-11T00:00:00Z",
            updated_at="2027-01-11T00:00:00Z",
        ),
        task_record(
            5, version=2, status="TODO", due_on=None, updated_at="2027-01-07T00:00:00Z"
        ),
        task_record(
            6,
            project_id=PROJECT_B,
            version=3,
            status="TODO",
            due_on="2027-01-07",
            updated_at="2027-01-08T00:00:00Z",
            archived_at="2027-01-08T12:00:00Z",
        ),
        task_record(7, status="BLOCKED", due_on="2027-01-12"),
        task_record(8, status="TODO", due_on=None),
        task_record(
            9,
            project_id=PROJECT_B,
            status="BLOCKED",
            due_on="2027-01-08",
            assignee_id=MEMBER_ID,
        ),
        task_record(
            10,
            version=3,
            status="DONE",
            due_on="2027-01-08",
            completed_at="2027-01-09T00:00:00Z",
            updated_at="2027-01-09T00:00:00Z",
        ),
        task_record(11, status="TODO", due_on="2027-01-08"),
    ]
    return encode_records(
        header_record(asOf="2027-01-11T18:30:00-05:30"),
        *snapshots,
        *events,
    )


def test_minimal_snapshot_and_header_only_exports() -> None:
    empty_stream = io.BytesIO(encode_records(header_record()))
    empty = process_export(empty_stream)
    assert not empty_stream.closed
    assert empty.version == REPORT_VERSION
    assert empty.format == REPORT_FORMAT
    assert empty.productivity.completed_task_count == 0
    assert empty.productivity.throughput_per_day == Decimal("0.000000")
    assert empty.overdue.tasks == ()
    assert empty.input.task_snapshot_count == 0

    single = process_export(io.BytesIO(encode_records(header_record(), task_record(1))))
    assert single.input.task_snapshot_count == 1
    assert single.input.activity_record_count == 0


def test_project_scoped_export_preserves_project_scope() -> None:
    report = process_export(
        io.BytesIO(
            encode_records(
                header_record(projectId=PROJECT_A),
                task_record(1, project_id=PROJECT_A),
            )
        )
    )
    assert report.scope.project_id == PROJECT_A


def test_productivity_overdue_and_counts_match_independent_expected_values() -> None:
    report = process_export(io.BytesIO(main_export()))

    assert report.scope.organization_id == ORG_ID
    assert report.scope.project_id is None
    assert report.period.start == datetime(2027, 1, 1, tzinfo=UTC)
    assert report.period.end == datetime(2027, 1, 11, tzinfo=UTC)
    assert report.period.as_of == datetime(2027, 1, 12, tzinfo=UTC)
    assert report.productivity.completed_task_count == 3
    assert report.productivity.completion_event_count == 4
    assert report.productivity.reopened_task_count == 1
    assert report.productivity.active_task_count == 5
    assert report.productivity.throughput_per_day == Decimal("0.300000")
    assert report.overdue.overdue_task_count == 3
    assert report.overdue.overdue_task_days == 10
    assert report.overdue.tasks == (
        OverdueTaskDetail(
            task_id=task_id(11),
            project_id=PROJECT_A,
            assignee_id=None,
            due_on=datetime(2027, 1, 8).date(),
            days_overdue=4,
        ),
        OverdueTaskDetail(
            task_id=task_id(9),
            project_id=PROJECT_B,
            assignee_id=MEMBER_ID,
            due_on=datetime(2027, 1, 8).date(),
            days_overdue=4,
        ),
        OverdueTaskDetail(
            task_id=task_id(1),
            project_id=PROJECT_A,
            assignee_id=None,
            due_on=datetime(2027, 1, 10).date(),
            days_overdue=2,
        ),
    )
    assert report.input.task_snapshot_count == 11
    assert report.input.activity_record_count == 13
    assert report.input.archived_task_snapshot_count == 1
    assert report.input.archived_task_activity_record_count == 2
    assert report.input.duplicate_count == 0
    assert report.input.warning_count == 0


def test_empty_update_is_not_active_and_history_gaps_are_not_inferred() -> None:
    report = process_export(io.BytesIO(main_export()))
    assert report.productivity.active_task_count == 5
    assert report.productivity.completion_event_count == 4
    assert report.productivity.completed_task_count == 3


def test_half_even_throughput_rounding_uses_exact_interval_duration() -> None:
    start = datetime(2000, 1, 1, tzinfo=UTC)
    end = start + timedelta(days=400_000)
    header = header_record(
        periodStart=start.isoformat().replace("+00:00", "Z"),
        periodEnd=end.isoformat().replace("+00:00", "Z"),
        asOf=end.isoformat().replace("+00:00", "Z"),
    )
    created = "2000-01-01T00:00:00Z"
    records = [
        header,
        task_record(
            1,
            version=2,
            status="DONE",
            created_at=created,
            updated_at=created,
            completed_at=created,
        ),
        ActivityFactory().update(
            1,
            "2000-01-01T00:00:00Z",
            2,
            {
                "status": {"old": "TODO", "new": "DONE"},
                "completedAt": {"old": None, "new": created},
            },
        ),
    ]
    report = process_export(io.BytesIO(encode_records(*records)))
    assert report.productivity.completed_task_count == 1
    assert report.productivity.throughput_per_day == Decimal("0.000002")


def test_throughput_is_independent_of_callers_decimal_precision() -> None:
    with localcontext(prec=1):
        report = process_export(io.BytesIO(main_export()))
    assert report.productivity.throughput_per_day == Decimal("0.300000")


def test_processor_exhausts_a_nonseekable_stream() -> None:
    payload = main_export()

    class NonSeekable:
        def __init__(self, data: bytes) -> None:
            self.data = data
            self.position = 0

        def read(self, size: int = -1) -> bytes:
            assert size > 0
            chunk = self.data[self.position : self.position + size]
            self.position += len(chunk)
            return chunk

    stream = NonSeekable(payload)
    report = process_export(stream)  # type: ignore[arg-type]
    assert report.input.activity_record_count == 13
    assert stream.position == len(payload)
    assert not hasattr(stream, "seek")


@pytest.mark.parametrize(
    ("records", "line"),
    [
        (
            [
                header_record(),
                task_record(1),
                ActivityFactory().create(1, "2027-01-01T00:00:00Z", 1),
                ActivityFactory().create(1, "2027-01-02T00:00:00Z", 1),
            ],
            4,
        ),
        (
            [header_record(), task_record(1, organization_id=task_id(99))],
            2,
        ),
    ],
)
def test_reader_rejects_duplicate_and_cross_tenant_records(
    records: list[dict[str, object]], line: int
) -> None:
    with pytest.raises(InvalidExportError) as failure:
        process_export(io.BytesIO(encode_records(*records)))
    assert failure.value.line_number == line


def test_late_validation_failure_returns_no_report_and_cleans_temporary_state(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import tempfile

    original_factory = tempfile.TemporaryDirectory
    paths: list[Path] = []

    class TrackingTemporaryDirectory:
        def __init__(self, **kwargs: object) -> None:
            self._directory = original_factory(**kwargs)
            self.name = self._directory.name
            paths.append(Path(self.name))

        def cleanup(self) -> None:
            self._directory.cleanup()

    monkeypatch.setattr(
        "worksphere_metrics.export_reader.TemporaryDirectory",
        TrackingTemporaryDirectory,
    )
    empty_report = process_export(io.BytesIO(encode_records(header_record())))
    assert empty_report.input.task_snapshot_count == 0
    assert len(paths) == 1
    assert not paths[0].exists()

    valid_prefix = encode_records(
        header_record(),
        task_record(1),
        ActivityFactory().create(1, "2027-01-02T00:00:00Z", 1),
    )
    with pytest.raises(InvalidExportError) as failure:
        process_export(io.BytesIO(valid_prefix + b'{"recordType":"activity"}\n'))
    assert failure.value.line_number == 4
    assert len(paths) == 2
    assert not paths[1].exists()


def test_report_type_and_archived_counts_include_out_of_period_activity() -> None:
    report = process_export(io.BytesIO(main_export()))
    assert isinstance(report, TaskActivityReport)
    assert report.input.archived_task_activity_record_count == 2
    assert report.input.archived_task_snapshot_count == 1
