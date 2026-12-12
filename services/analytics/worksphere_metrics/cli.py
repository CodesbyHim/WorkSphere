"""Command-line entry point for processing version-one task activity exports."""

from __future__ import annotations

import argparse
import csv
import os
import sys
import tempfile
from pathlib import Path
from typing import TextIO

from worksphere_metrics.export_contract import (
    ExportReaderError,
    InputReadError,
    InvalidExportError,
    ProcessingError,
    ResourceLimitError,
    TemporaryStorageError,
    UnsupportedContractError,
)
from worksphere_metrics.processor import TaskActivityReport, process_export
from worksphere_metrics.reports import write_csv_report, write_json_report


class _InputOpenFailure(Exception):
    pass


class _OutputFailure(Exception):
    pass


class _ArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        self.print_usage(sys.stderr)
        self.exit(2, "worksphere-metrics: invalid arguments; use --help for usage\n")


def _argument_parser() -> argparse.ArgumentParser:
    parser = _ArgumentParser(
        prog="python -m worksphere_metrics.cli",
        description="Validate and process a version-one task/activity JSONL export.",
    )
    commands = parser.add_subparsers(dest="command", required=True)
    process = commands.add_parser("process", help="process an export into a report")
    process.add_argument("--input", required=True, metavar="PATH")
    process.add_argument("--output", required=True, metavar="PATH")
    process.add_argument("--format", required=True, choices=("json", "csv"))
    return parser


def _report_from_input(input_name: str) -> TaskActivityReport:
    if input_name == "-":
        return process_export(sys.stdin.buffer)
    try:
        source = Path(input_name).open("rb")
    except (OSError, ValueError):
        raise _InputOpenFailure() from None
    with source:
        return process_export(source)


def _same_input_and_output(input_name: str, output_name: str) -> bool:
    if input_name == "-" or output_name == "-":
        return False
    source = Path(input_name)
    destination = Path(output_name)
    try:
        source_resolved = source.resolve(strict=True)
    except (OSError, RuntimeError, ValueError):
        raise _InputOpenFailure() from None
    try:
        destination_resolved = destination.resolve(strict=False)
    except (OSError, RuntimeError, ValueError):
        raise _OutputFailure() from None
    if source_resolved == destination_resolved:
        return True
    try:
        return os.path.samefile(source, destination)
    except FileNotFoundError:
        return False
    except (OSError, ValueError):
        raise _OutputFailure() from None


def _write_report(
    report: TaskActivityReport, output_format: str, stream: TextIO
) -> None:
    if output_format == "json":
        write_json_report(report, stream)
    else:
        write_csv_report(report, stream)


def _write_file_report(
    report: TaskActivityReport,
    output_format: str,
    output_name: str,
) -> None:
    if "\x00" in output_name:
        raise _OutputFailure()
    destination = Path(output_name)
    temporary_path: Path | None = None
    failure: Exception | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            newline="",
            prefix=f".{destination.name}.",
            suffix=".tmp",
            dir=destination.parent,
            delete=False,
        ) as temporary:
            temporary_path = Path(temporary.name)
            _write_report(report, output_format, temporary)
            temporary.flush()
        os.replace(temporary_path, destination)
        temporary_path = None
    except OSError:
        failure = _OutputFailure()
    except Exception as error:
        failure = error
    finally:
        if temporary_path is not None:
            try:
                temporary_path.unlink()
            except FileNotFoundError:
                pass
            except OSError:
                _diagnostic("temporary output file could not be removed")
                if failure is None:
                    failure = _OutputFailure()
    if failure is not None:
        raise failure


def _diagnostic(message: str) -> None:
    try:
        print(f"worksphere-metrics: {message}", file=sys.stderr)
    except OSError:
        pass


def _report_reader_cleanup(error: BaseException) -> None:
    notes = getattr(error, "__notes__", ())
    if any("temporary export validation resources" in note for note in notes):
        _diagnostic("temporary validation resources could not be fully cleaned up")


def main(argv: list[str] | None = None) -> int:
    """Run the CLI and return its documented process exit code."""
    arguments = _argument_parser().parse_args(argv)
    try:
        if arguments.output != "-" and _same_input_and_output(
            arguments.input, arguments.output
        ):
            _diagnostic("input and output refer to the same file")
            return 2
        report = _report_from_input(arguments.input)
    except _OutputFailure:
        _diagnostic("output path could not be resolved")
        return 4
    except _InputOpenFailure:
        _diagnostic("input file could not be opened")
        return 2
    except UnsupportedContractError as error:
        _report_reader_cleanup(error)
        _diagnostic(f"unsupported contract: {error}")
        return 3
    except (InvalidExportError, ResourceLimitError) as error:
        _report_reader_cleanup(error)
        _diagnostic(f"invalid input: {error}")
        return 2
    except (InputReadError, TemporaryStorageError, ProcessingError) as error:
        _report_reader_cleanup(error)
        _diagnostic(f"processing failure: {error}")
        return 5
    except ExportReaderError as error:
        _report_reader_cleanup(error)
        _diagnostic(f"processing failure: {error}")
        return 5
    except Exception as error:
        _report_reader_cleanup(error)
        _diagnostic("unexpected processing failure")
        return 5

    if arguments.output != "-":
        try:
            _write_file_report(report, arguments.format, arguments.output)
        except _OutputFailure:
            _diagnostic("output file could not be written")
            return 4
        except Exception:
            _diagnostic("report serialization failed")
            return 5
        return 0

    try:
        _write_report(report, arguments.format, sys.stdout)
        sys.stdout.flush()
    except OSError:
        _diagnostic("stdout could not be written; stdout output may be partial")
        return 4
    except (csv.Error, UnicodeError):
        _diagnostic("report serialization failed")
        return 5
    except Exception:
        _diagnostic("report serialization failed")
        return 5
    return 0


def _run_module() -> int:
    # Own newline handling in the process entry point. main() leaves host streams alone.
    sys.stdout.reconfigure(newline="")
    result = main()
    if result == 4:
        try:
            sys.stdout.flush()
        except OSError:
            # Buffered writes can fail again at interpreter shutdown and override exit 4.
            with open(os.devnull, "wb") as sink:
                os.dup2(sink.fileno(), sys.stdout.fileno())
    return result


if __name__ == "__main__":
    raise SystemExit(_run_module())


__all__ = ["main"]
