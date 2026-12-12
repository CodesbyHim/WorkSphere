import io
import json
import os
import subprocess
import sys
from pathlib import Path
from typing import BinaryIO

import pytest

import worksphere_metrics.cli as cli
from worksphere_metrics.export_contract import ResourceLimitError

ORG_ID = "00000000-0000-4000-8000-000000000001"
ANALYTICS_ROOT = Path(__file__).resolve().parents[1]


def header(version: int = 1) -> dict[str, object]:
    return {
        "recordType": "header",
        "format": "worksphere.task-activity-export",
        "version": version,
        "organizationId": ORG_ID,
        "projectId": None,
        "periodStart": "2027-01-01T00:00:00Z",
        "periodEnd": "2027-01-02T00:00:00Z",
        "asOf": "2027-01-02T00:00:00Z",
        "exportedAt": "2027-01-02T00:00:00Z",
    }


def payload(*records: dict[str, object]) -> bytes:
    return b"".join(
        json.dumps(record, separators=(",", ":")).encode("utf-8") + b"\n"
        for record in records
    )


class _Stdin:
    def __init__(self, value: bytes) -> None:
        self.buffer: BinaryIO = io.BytesIO(value)


def run_main(
    monkeypatch: pytest.MonkeyPatch,
    input_bytes: bytes,
    arguments: list[str],
) -> tuple[int, str, str, _Stdin, io.StringIO]:
    stdin = _Stdin(input_bytes)
    stdout = io.StringIO()
    stderr = io.StringIO()
    monkeypatch.setattr(cli.sys, "stdin", stdin)
    monkeypatch.setattr(cli.sys, "stdout", stdout)
    monkeypatch.setattr(cli.sys, "stderr", stderr)
    result = cli.main(["process", "--input", "-", "--output", "-", *arguments])
    return result, stdout.getvalue(), stderr.getvalue(), stdin, stdout


@pytest.mark.parametrize("output_format", ["json", "csv"])
def test_subprocess_runs_documented_file_command(
    tmp_path: Path, output_format: str
) -> None:
    source = tmp_path / "export.jsonl"
    destination = tmp_path / f"report.{output_format}"
    source.write_bytes(payload(header()))

    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "worksphere_metrics.cli",
            "process",
            "--input",
            str(source),
            "--output",
            str(destination),
            "--format",
            output_format,
        ],
        cwd=ANALYTICS_ROOT,
        capture_output=True,
        check=False,
    )

    assert result.returncode == 0
    assert result.stdout == b""
    assert result.stderr == b""
    report_text = destination.read_text(encoding="utf-8")
    if output_format == "json":
        assert json.loads(report_text)["input"]["taskSnapshotCount"] == 0
    else:
        assert report_text.startswith("rowType,group,name,")
        assert "archivedTaskActivityRecordCount" in report_text


@pytest.mark.parametrize("output_format", ["json", "csv"])
def test_stdin_stdout_processing_does_not_close_caller_streams(
    monkeypatch: pytest.MonkeyPatch, output_format: str
) -> None:
    result, output, error, stdin, stdout = run_main(
        monkeypatch,
        payload(header()),
        ["--format", output_format],
    )

    assert result == 0
    assert error == ""
    assert (
        output.startswith("{")
        if output_format == "json"
        else output.startswith("rowType,")
    )
    assert not stdin.buffer.closed
    assert not stdout.closed


def test_late_validation_failure_emits_no_stdout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    result, output, error, stdin, stdout = run_main(
        monkeypatch,
        payload(header(), {"recordType": "task"}),
        ["--format", "json"],
    )

    assert result == 2
    assert output == ""
    assert "invalid input: line 2" in error
    assert not stdin.buffer.closed
    assert not stdout.closed


def test_malformed_and_unsupported_input_use_documented_exit_codes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    malformed, _, malformed_error, _, _ = run_main(
        monkeypatch,
        b'{"recordType":"header","token":"PRIVATE"}\n',
        ["--format", "json"],
    )
    assert malformed == 2
    assert "PRIVATE" not in malformed_error

    unsupported, _, unsupported_error, _, _ = run_main(
        monkeypatch, payload(header(version=2)), ["--format", "json"]
    )
    assert unsupported == 3
    assert "unsupported contract" in unsupported_error


def test_unexpected_processing_failure_uses_exit_code_five(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        cli,
        "process_export",
        lambda stream: (_ for _ in ()).throw(RuntimeError("private traceback detail")),
    )
    result, _, error, _, _ = run_main(
        monkeypatch, payload(header()), ["--format", "json"]
    )
    assert result == 5
    assert "unexpected processing failure" in error
    assert "private traceback detail" not in error


def test_resource_limit_uses_invalid_input_exit_code(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fail_with_limit(stream: BinaryIO) -> None:
        raise ResourceLimitError("maximum input size exceeded")

    monkeypatch.setattr(cli, "process_export", fail_with_limit)
    result, output, error, _, _ = run_main(
        monkeypatch, payload(header()), ["--format", "json"]
    )
    assert result == 2
    assert output == ""
    assert "invalid input" in error


def test_missing_input_and_invalid_destination_use_documented_codes(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    missing = cli.main(
        [
            "process",
            "--input",
            str(tmp_path / "missing.jsonl"),
            "--output",
            str(tmp_path / "report.json"),
            "--format",
            "json",
        ]
    )
    assert missing == 2
    assert "could not be opened" in capsys.readouterr().err

    source = tmp_path / "export.jsonl"
    source.write_bytes(payload(header()))
    invalid_destination = tmp_path / "not-a-directory" / "report.json"
    output_failure = cli.main(
        [
            "process",
            "--input",
            str(source),
            "--output",
            str(invalid_destination),
            "--format",
            "json",
        ]
    )
    assert output_failure == 4
    assert "output file could not be written" in capsys.readouterr().err


def test_existing_output_is_preserved_and_temp_removed_on_validation_failure(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    source = tmp_path / "invalid.jsonl"
    destination = tmp_path / "report.json"
    source.write_bytes(payload(header(), {"recordType": "task"}))
    destination.write_text("existing report", encoding="utf-8")

    result = cli.main(
        [
            "process",
            "--input",
            str(source),
            "--output",
            str(destination),
            "--format",
            "json",
        ]
    )

    assert result == 2
    assert destination.read_text(encoding="utf-8") == "existing report"
    assert list(tmp_path.glob(".report.json.*.tmp")) == []
    assert "invalid input" in capsys.readouterr().err


def test_output_replace_failure_preserves_destination_and_cleans_temp(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    source = tmp_path / "export.jsonl"
    destination = tmp_path / "report.json"
    source.write_bytes(payload(header()))
    destination.write_text("old report", encoding="utf-8")

    def fail_replace(source_path: str | Path, destination_path: str | Path) -> None:
        assert Path(source_path).parent == tmp_path
        assert Path(destination_path) == destination
        raise PermissionError("private OS details")

    monkeypatch.setattr(cli.os, "replace", fail_replace)
    result = cli.main(
        [
            "process",
            "--input",
            str(source),
            "--output",
            str(destination),
            "--format",
            "json",
        ]
    )

    assert result == 4
    assert destination.read_text(encoding="utf-8") == "old report"
    assert list(tmp_path.glob(".report.json.*.tmp")) == []
    error = capsys.readouterr().err
    assert "output file could not be written" in error
    assert "private OS details" not in error


def test_successful_output_replaces_atomically_after_serialization(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "export.jsonl"
    destination = tmp_path / "report.json"
    source.write_bytes(payload(header()))
    destination.write_text("old report", encoding="utf-8")
    actual_replace = cli.os.replace

    def observe_replace(source_path: str | Path, destination_path: str | Path) -> None:
        assert Path(source_path).parent == tmp_path
        assert Path(destination_path) == destination
        assert destination.read_text(encoding="utf-8") == "old report"
        actual_replace(source_path, destination_path)

    monkeypatch.setattr(cli.os, "replace", observe_replace)
    result = cli.main(
        [
            "process",
            "--input",
            str(source),
            "--output",
            str(destination),
            "--format",
            "json",
        ]
    )

    assert result == 0
    assert json.loads(destination.read_text(encoding="utf-8"))["version"] == 1
    assert list(tmp_path.glob(".report.json.*.tmp")) == []


def test_serialization_failure_preserves_output_and_removes_temp(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    source = tmp_path / "export.jsonl"
    destination = tmp_path / "report.json"
    source.write_bytes(payload(header()))
    destination.write_text("old report", encoding="utf-8")

    def fail_serialization(report: object, stream: object) -> None:
        raise ValueError("private serialization detail")

    monkeypatch.setattr(cli, "write_json_report", fail_serialization)
    result = cli.main(
        [
            "process",
            "--input",
            str(source),
            "--output",
            str(destination),
            "--format",
            "json",
        ]
    )

    assert result == 5
    assert destination.read_text(encoding="utf-8") == "old report"
    assert list(tmp_path.glob(".report.json.*.tmp")) == []
    error = capsys.readouterr().err
    assert "report serialization failed" in error
    assert "private serialization detail" not in error


def test_stdout_write_failure_uses_output_exit_code(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class BrokenOutput(io.StringIO):
        def write(self, value: str) -> int:
            raise OSError("private output details")

    stdin = _Stdin(payload(header()))
    stdout = BrokenOutput()
    stderr = io.StringIO()
    monkeypatch.setattr(cli.sys, "stdin", stdin)
    monkeypatch.setattr(cli.sys, "stdout", stdout)
    monkeypatch.setattr(cli.sys, "stderr", stderr)

    result = cli.main(["process", "--input", "-", "--output", "-", "--format", "json"])

    assert result == 4
    assert "stdout could not be written" in stderr.getvalue()
    assert "private output details" not in stderr.getvalue()
    assert not stdin.buffer.closed
    assert not stdout.closed


def test_same_file_and_hard_link_inputs_are_rejected_before_replacement(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    source = tmp_path / "export.jsonl"
    source.write_bytes(payload(header()))

    same = cli.main(
        [
            "process",
            "--input",
            str(source),
            "--output",
            str(source),
            "--format",
            "json",
        ]
    )
    assert same == 2
    assert source.read_bytes() == payload(header())
    assert "same file" in capsys.readouterr().err

    hard_link = tmp_path / "hard-link.jsonl"
    try:
        hard_link.hardlink_to(source)
    except OSError:
        pytest.skip("hard links are unavailable")
    linked = cli.main(
        [
            "process",
            "--input",
            str(source),
            "--output",
            str(hard_link),
            "--format",
            "json",
        ]
    )
    assert linked == 2
    assert source.read_bytes() == payload(header())


@pytest.mark.parametrize("points_to_input", [True, False])
def test_symbolic_link_destination(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], points_to_input: bool
) -> None:
    source = tmp_path / "export.jsonl"
    source.write_bytes(payload(header()))
    target = source if points_to_input else tmp_path / "existing-report.json"
    if not points_to_input:
        target.write_bytes(b"old report")
    symbolic_link = tmp_path / "report.json"
    try:
        symbolic_link.symlink_to(target)
    except (OSError, NotImplementedError):
        pytest.skip("this environment does not permit symbolic links")
    linked_symbolically = cli.main(
        [
            "process",
            "--input",
            str(source),
            "--output",
            str(symbolic_link),
            "--format",
            "json",
        ]
    )
    assert source.read_bytes() == payload(header())
    if points_to_input:
        assert linked_symbolically == 2
        assert "same file" in capsys.readouterr().err
        assert symbolic_link.is_symlink()
    else:
        assert linked_symbolically == 0
        assert not symbolic_link.is_symlink()
        assert json.loads(symbolic_link.read_bytes())["version"] == 1
        assert target.read_bytes() == b"old report"


def test_cli_help_and_invalid_arguments_use_standard_usage(
    capsys: pytest.CaptureFixture[str],
) -> None:
    with pytest.raises(SystemExit) as help_result:
        cli.main(["--help"])
    assert help_result.value.code == 0
    assert "usage:" in capsys.readouterr().out

    with pytest.raises(SystemExit) as invalid_result:
        cli.main(
            ["process", "--input", "-", "--output", "-", "--format", "PRIVATE_VALUE"]
        )
    assert invalid_result.value.code == 2
    error = capsys.readouterr().err
    assert "usage:" in error
    assert "PRIVATE_VALUE" not in error


def test_module_exit_code_when_stdout_pipe_has_no_reader(tmp_path: Path) -> None:
    source = tmp_path / "export.jsonl"
    source.write_bytes(payload(header()))
    read_fd, write_fd = os.pipe()
    os.close(read_fd)
    with os.fdopen(write_fd, "wb") as broken_pipe:
        result = subprocess.run(
            [
                sys.executable,
                "-m",
                "worksphere_metrics.cli",
                "process",
                "--input",
                str(source),
                "--output",
                "-",
                "--format",
                "json",
            ],
            cwd=ANALYTICS_ROOT,
            stdout=broken_pipe,
            stderr=subprocess.PIPE,
            check=False,
        )
    assert result.returncode == 4
    assert b"stdout could not be written" in result.stderr
    assert b"BrokenPipeError" not in result.stderr
