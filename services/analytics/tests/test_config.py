from pathlib import Path

import pytest
from pydantic import ValidationError

from app.config import Settings


@pytest.fixture(autouse=True)
def isolated_environment(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("ANALYTICS_HOST", raising=False)
    monkeypatch.delenv("ANALYTICS_PORT", raising=False)


def test_defaults() -> None:
    settings = Settings()

    assert str(settings.host) == "127.0.0.1"
    assert settings.port == 8000


def test_loads_shared_dotenv_and_prefers_shell_values(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    (tmp_path / ".env").write_text(
        "API_PORT=4000\nANALYTICS_PORT=8100\nANALYTICS_HOST=::1\n",
        encoding="utf-8",
    )

    from_file = Settings()
    assert str(from_file.host) == "::1"
    assert from_file.port == 8100

    monkeypatch.setenv("ANALYTICS_PORT", "8200")
    assert Settings().port == 8200


@pytest.mark.parametrize("port", ["0", "65536", "8000.5", "synthetic-invalid-port"])
def test_rejects_invalid_port(monkeypatch: pytest.MonkeyPatch, port: str) -> None:
    monkeypatch.setenv("ANALYTICS_PORT", port)

    with pytest.raises(ValidationError) as failure:
        Settings()

    assert failure.value.errors(include_input=False)[0]["loc"] == ("port",)
    assert "input_value" not in str(failure.value)


def test_rejects_invalid_host_without_exposing_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ANALYTICS_HOST", "synthetic-private-host")

    with pytest.raises(ValidationError) as failure:
        Settings()

    assert failure.value.errors(include_input=False)[0]["loc"] == ("host",)
    assert "synthetic-private-host" not in str(failure.value)
