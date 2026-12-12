import io
import json
import tracemalloc
from datetime import datetime
from pathlib import Path

import pytest

import worksphere_metrics.export_reader as export_reader
from benchmarks.benchmark_processing import (
    measure_repeated,
    process_materialized_export,
    validate_arguments,
)
from benchmarks.generate_synthetic import (
    generate_export,
    iter_synthetic_records,
)
from worksphere_metrics.processor import process_export

FIXTURES = Path(__file__).resolve().parents[1] / "benchmarks" / "fixtures"


def test_synthetic_generation_is_deterministic_and_valid(tmp_path: Path) -> None:
    first = tmp_path / "first.jsonl"
    second = tmp_path / "second.jsonl"
    options = {
        "seed": 12345,
        "task_count": 25,
        "activity_count": 250,
        "project_count": 4,
        "assignee_count": 8,
        "completion_frequency": 0.25,
        "reopening_frequency": 0.15,
    }
    generate_export(first, **options)
    generate_export(second, **options)
    assert first.read_bytes() == second.read_bytes()

    with first.open("rb") as stream:
        report = process_export(stream)
    assert report.input.task_snapshot_count == 25
    assert report.input.activity_record_count == 250
    assert report.scope.project_id is None


def test_synthetic_generator_rejects_invalid_arguments() -> None:
    with pytest.raises(ValueError):
        list(
            iter_synthetic_records(
                seed=1,
                task_count=0,
                activity_count=10,
                project_count=2,
                assignee_count=2,
            )
        )
    with pytest.raises(ValueError):
        list(
            iter_synthetic_records(
                seed=1,
                task_count=10,
                activity_count=9,
                project_count=2,
                assignee_count=2,
            )
        )


@pytest.mark.parametrize("reopens", [False, True])
def test_generator_reopening_frequency_and_chronological_history(
    reopens: bool,
) -> None:
    header, snapshot, creation, completion, update = iter_synthetic_records(
        seed=7,
        task_count=1,
        activity_count=3,
        project_count=1,
        assignee_count=1,
        completion_frequency=1.0,
        reopening_frequency=float(reopens),
    )
    assert header["periodStart"] == snapshot["createdAt"] == creation["occurredAt"]
    assert header["periodEnd"] == snapshot["updatedAt"] == update["occurredAt"]
    assert completion["delta"]["completedAt"]["new"] == completion["occurredAt"]
    assert (
        datetime.fromisoformat(creation["occurredAt"])
        < datetime.fromisoformat(completion["occurredAt"])
        < datetime.fromisoformat(update["occurredAt"])
    )
    if reopens:
        assert update["delta"]["status"]["old"] == "DONE"
        assert update["delta"]["status"]["new"] == snapshot["status"]
        assert snapshot["completedAt"] is None
    else:
        assert update["delta"] == {}
        assert snapshot["completedAt"] == completion["occurredAt"]


def test_invalid_generator_arguments_preserve_existing_file(tmp_path: Path) -> None:
    destination = tmp_path / "export.jsonl"
    destination.write_bytes(b"existing")
    with pytest.raises(ValueError):
        generate_export(
            destination,
            seed=7,
            task_count=1,
            activity_count=0,
            project_count=1,
            assignee_count=1,
        )
    assert destination.read_bytes() == b"existing"


def test_known_answer_fixture_matches_streaming_and_materialized() -> None:
    fixture = (FIXTURES / "synthetic_known.jsonl").read_bytes()
    expected = json.loads(
        (FIXTURES / "synthetic_known_expected.json").read_text(encoding="utf-8")
    )
    streaming = process_export(io.BytesIO(fixture))
    materialized = process_materialized_export(io.BytesIO(fixture))
    assert streaming == materialized

    assert (
        streaming.productivity.completed_task_count
        == expected["productivity"]["completedTaskCount"]
    )
    assert (
        streaming.productivity.completion_event_count
        == expected["productivity"]["completionEventCount"]
    )
    assert (
        streaming.productivity.reopened_task_count
        == expected["productivity"]["reopenedTaskCount"]
    )
    assert (
        streaming.productivity.active_task_count
        == expected["productivity"]["activeTaskCount"]
    )
    assert (
        str(streaming.productivity.throughput_per_day)
        == expected["productivity"]["throughputPerDay"]
    )
    assert (
        streaming.overdue.overdue_task_count == expected["overdue"]["overdueTaskCount"]
    )
    assert streaming.overdue.overdue_task_days == expected["overdue"]["overdueTaskDays"]
    assert streaming.input.task_snapshot_count == expected["input"]["taskSnapshotCount"]
    assert (
        streaming.input.activity_record_count
        == expected["input"]["activityRecordCount"]
    )
    assert (
        streaming.input.archived_task_snapshot_count
        == expected["input"]["archivedTaskSnapshotCount"]
    )
    assert (
        streaming.input.archived_task_activity_record_count
        == expected["input"]["archivedTaskActivityRecordCount"]
    )

    assert [
        {
            "taskId": task.task_id,
            "projectId": task.project_id,
            "assigneeId": task.assignee_id,
            "dueOn": task.due_on.isoformat(),
            "daysOverdue": task.days_overdue,
        }
        for task in streaming.overdue.tasks
    ] == expected["overdue"]["tasks"]


def test_benchmark_argument_validation() -> None:
    validate_arguments(
        seed=1,
        repetitions=2,
        activity_volumes=[10],
        task_volumes=[2],
        activity_task_ratio=5,
    )
    with pytest.raises(ValueError):
        validate_arguments(
            seed=1,
            repetitions=0,
            activity_volumes=[10],
            task_volumes=[2],
            activity_task_ratio=5,
        )
    with pytest.raises(ValueError):
        validate_arguments(
            seed=1,
            repetitions=2,
            activity_volumes=[],
            task_volumes=[2],
            activity_task_ratio=5,
        )


def test_benchmark_smoke(tmp_path: Path) -> None:
    source = tmp_path / "smoke.jsonl"
    generate_export(
        source,
        seed=7,
        task_count=20,
        activity_count=200,
        project_count=3,
        assignee_count=5,
    )
    streaming, materialized = measure_repeated(source, repetitions=1)
    assert streaming.equivalent
    assert materialized.equivalent
    assert streaming.activity_records == 200
    assert materialized.activity_records == 200
    assert streaming.report_digest == materialized.report_digest
    assert len(streaming.report_digest) == 64
    assert streaming.temporary_disk_bytes == materialized.temporary_disk_bytes > 0


def test_failed_measurement_stops_tracing_and_restores_reader_factory(
    tmp_path: Path,
) -> None:
    from benchmarks import benchmark_processing

    source = FIXTURES / "synthetic_known.jsonl"
    reference = benchmark_processing.streaming_report(source)
    original_factory = export_reader.TemporaryDirectory
    with pytest.raises(FileNotFoundError):
        benchmark_processing._measure_one(
            tmp_path / "missing.jsonl", "streaming", reference
        )
    assert not tracemalloc.is_tracing()
    assert export_reader.TemporaryDirectory is original_factory
