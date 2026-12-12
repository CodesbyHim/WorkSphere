"""Reproducible benchmark for streaming and materialized export processing."""

from __future__ import annotations

import argparse
import hashlib
import io
import os
import platform
import sys
import tempfile
import time
import tracemalloc
from dataclasses import dataclass
from pathlib import Path
from statistics import median
from typing import BinaryIO

from benchmarks.generate_synthetic import generate_export
from worksphere_metrics.export_contract import (
    DEFAULT_READER_LIMITS,
    ExportRecord,
    ReaderLimits,
)
from worksphere_metrics.export_reader import open_export
from worksphere_metrics.processor import (
    TaskActivityReport,
    _build_report,
    process_export,
)
from worksphere_metrics.reports import write_json_report


@dataclass(frozen=True, slots=True)
class Measurement:
    approach: str
    unique_tasks: int
    activity_records: int
    duration_seconds: float
    throughput: float
    peak_python_bytes: int
    temporary_disk_bytes: int
    equivalent: bool
    report_digest: str


def process_materialized_export(
    stream: BinaryIO,
    *,
    limits: ReaderLimits = DEFAULT_READER_LIMITS,
) -> TaskActivityReport:
    """Benchmark control: validate, retain every record, then aggregate it."""
    with open_export(stream, limits=limits) as records:
        materialized: list[ExportRecord] = list(records)
    return _build_report(iter(materialized))


def validate_arguments(
    *,
    seed: int,
    repetitions: int,
    activity_volumes: list[int],
    task_volumes: list[int],
    activity_task_ratio: int,
) -> None:
    if type(seed) is not int:
        raise ValueError("seed must be an integer")
    if repetitions < 1:
        raise ValueError("repetition count must be positive")
    if not activity_volumes or any(count < 1 for count in activity_volumes):
        raise ValueError("activity volumes must contain positive integers")
    if not task_volumes or any(count < 1 for count in task_volumes):
        raise ValueError("task volumes must contain positive integers")
    if activity_task_ratio < 1:
        raise ValueError("activity-to-task ratio must be positive")


def _directory_size(path: Path) -> int:
    return sum(item.stat().st_size for item in path.iterdir() if item.is_file())


class _TrackingTemporaryDirectory:
    def __init__(
        self,
        *,
        prefix: str,
        captured: list[int],
        factory: type[tempfile.TemporaryDirectory],
    ) -> None:
        self._directory = factory(prefix=prefix)
        self.name = self._directory.name
        self._captured = captured

    def cleanup(self) -> None:
        try:
            self._captured.append(_directory_size(Path(self.name)))
        finally:
            self._directory.cleanup()


def _measure_one(
    path: Path,
    approach: str,
    reference: TaskActivityReport,
) -> Measurement:
    if tracemalloc.is_tracing():
        raise RuntimeError("benchmark requires a fresh tracemalloc session")
    disk_samples: list[int] = []
    original_factory = tempfile.TemporaryDirectory

    class TrackingDirectory(_TrackingTemporaryDirectory):
        def __init__(self, **kwargs: object) -> None:
            super().__init__(
                prefix=str(kwargs.get("prefix", "")),
                captured=disk_samples,
                factory=original_factory,
            )

    import worksphere_metrics.export_reader as reader

    reader.TemporaryDirectory = TrackingDirectory  # type: ignore[assignment,misc]
    try:
        tracemalloc.start()
        started = time.perf_counter()
        with path.open("rb") as stream:
            if approach == "streaming":
                report = process_export(stream)
            else:
                report = process_materialized_export(stream)
        elapsed = time.perf_counter() - started
        _, peak_bytes = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
        reader.TemporaryDirectory = original_factory

    serialized = io.StringIO()
    write_json_report(report, serialized)
    report_digest = hashlib.sha256(serialized.getvalue().encode("utf-8")).hexdigest()
    activity_records = report.input.activity_record_count
    task_count = report.input.task_snapshot_count
    return Measurement(
        approach=approach,
        unique_tasks=task_count,
        activity_records=activity_records,
        duration_seconds=elapsed,
        throughput=(activity_records + task_count) / elapsed if elapsed > 0 else 0.0,
        peak_python_bytes=peak_bytes,
        temporary_disk_bytes=disk_samples[0],
        equivalent=report == reference,
        report_digest=report_digest,
    )


def measure_repeated(
    path: Path,
    *,
    repetitions: int,
) -> tuple[Measurement, Measurement]:
    reference = streaming_report(path)
    streaming_runs: list[Measurement] = []
    materialized_runs: list[Measurement] = []
    for _ in range(repetitions):
        streaming = _measure_one(path, "streaming", reference)
        streaming_runs.append(streaming)
        materialized = _measure_one(path, "materialized", reference)
        materialized_runs.append(materialized)
    return _median_measurement(streaming_runs), _median_measurement(materialized_runs)


def streaming_report(path: Path) -> TaskActivityReport:
    with path.open("rb") as stream:
        return process_export(stream)


def _median_measurement(runs: list[Measurement]) -> Measurement:
    if not runs:
        raise ValueError("at least one measurement run is required")
    first = runs[0]
    return Measurement(
        approach=first.approach,
        unique_tasks=int(median([run.unique_tasks for run in runs])),
        activity_records=int(median([run.activity_records for run in runs])),
        duration_seconds=median([run.duration_seconds for run in runs]),
        throughput=median([run.throughput for run in runs]),
        peak_python_bytes=int(median([run.peak_python_bytes for run in runs])),
        temporary_disk_bytes=int(median([run.temporary_disk_bytes for run in runs])),
        equivalent=all(run.equivalent for run in runs),
        report_digest=first.report_digest,
    )


def format_bytes(value: int) -> str:
    if value < 1024:
        return f"{value} B"
    if value < 1024 * 1024:
        return f"{value / 1024:.1f} KiB"
    return f"{value / (1024 * 1024):.2f} MiB"


def cpu_description() -> str:
    return (
        os.environ.get("PROCESSOR_IDENTIFIER")
        or platform.processor()
        or platform.machine()
        or "unavailable"
    )


def print_summary(results: list[Measurement], *, seed: int, repetitions: int) -> None:
    print("WorkSphere Task 038 Processing Benchmark")
    print(f"Python: {platform.python_version()}")
    print(
        f"Operating system: {platform.system()} {platform.release()} ({sys.platform})"
    )
    print(f"CPU: {cpu_description()}")
    print(f"Dataset seed: {seed}")
    print(f"Repetition count: {repetitions}")
    print()
    print(
        "| Approach | Unique tasks | Activities | Median time (s) | "
        "Median throughput (records/s) | Peak traced Python | Temp disk | Equivalent |"
    )
    print("|---|---:|---:|---:|---:|---:|---:|:---:|")
    for result in results:
        print(
            f"| {result.approach} | {result.unique_tasks} | "
            f"{result.activity_records} | {result.duration_seconds:.6f} | "
            f"{result.throughput:.2f} | {format_bytes(result.peak_python_bytes)} | "
            f"{format_bytes(result.temporary_disk_bytes)} | "
            f"{'yes' if result.equivalent else 'no'} |"
        )
    for result in results:
        print(f"{result.approach} report SHA-256: {result.report_digest}")


def _argument_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Benchmark synthetic export processing"
    )
    parser.add_argument("--seed", type=int, default=202703)
    parser.add_argument("--repetitions", type=int, default=3)
    parser.add_argument(
        "--activity-volumes",
        nargs="+",
        type=int,
        default=[10_000, 50_000, 100_000],
    )
    parser.add_argument(
        "--task-volumes",
        nargs="+",
        type=int,
        default=[1_000, 5_000, 10_000],
    )
    parser.add_argument("--activity-task-ratio", type=int, default=10)
    parser.add_argument("--projects", type=int, default=20)
    parser.add_argument("--assignees", type=int, default=100)
    parser.add_argument("--work-directory", type=Path)
    return parser


def main(argv: list[str] | None = None) -> int:
    arguments = _argument_parser().parse_args(argv)
    try:
        validate_arguments(
            seed=arguments.seed,
            repetitions=arguments.repetitions,
            activity_volumes=arguments.activity_volumes,
            task_volumes=arguments.task_volumes,
            activity_task_ratio=arguments.activity_task_ratio,
        )
    except ValueError as error:
        print(f"benchmark: {error}", file=sys.stderr)
        return 2

    work_directory = arguments.work_directory
    equivalent = True
    with tempfile.TemporaryDirectory(prefix="worksphere-benchmark-input-") as temporary:
        root = work_directory or Path(temporary)
        root.mkdir(parents=True, exist_ok=True)
        for activity_count in arguments.activity_volumes:
            task_count = min(1_000, activity_count)
            path = root / f"group-a-t{task_count}-a{activity_count}.jsonl"
            generate_export(
                path,
                seed=arguments.seed,
                task_count=task_count,
                activity_count=activity_count,
                project_count=arguments.projects,
                assignee_count=arguments.assignees,
            )
            streaming, materialized = measure_repeated(
                path,
                repetitions=arguments.repetitions,
            )
            print(f"\nGroup A: {task_count} tasks, {activity_count} activities")
            print_summary(
                [streaming, materialized],
                seed=arguments.seed,
                repetitions=arguments.repetitions,
            )
            equivalent &= streaming.equivalent and materialized.equivalent

        for task_count in arguments.task_volumes:
            activity_count = task_count * arguments.activity_task_ratio
            path = root / f"group-b-t{task_count}-a{activity_count}.jsonl"
            generate_export(
                path,
                seed=arguments.seed,
                task_count=task_count,
                activity_count=activity_count,
                project_count=arguments.projects,
                assignee_count=arguments.assignees,
            )
            streaming, materialized = measure_repeated(
                path,
                repetitions=arguments.repetitions,
            )
            print(f"\nGroup B: {task_count} tasks, {activity_count} activities")
            print_summary(
                [streaming, materialized],
                seed=arguments.seed,
                repetitions=arguments.repetitions,
            )
            equivalent &= streaming.equivalent and materialized.equivalent
    return 0 if equivalent else 1


if __name__ == "__main__":
    raise SystemExit(main())
