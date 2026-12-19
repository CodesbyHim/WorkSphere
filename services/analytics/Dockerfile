FROM python:3.11.18-slim-bookworm AS build
WORKDIR /workspace
COPY services/analytics/pyproject.toml services/analytics/constraints-py311.txt ./
RUN python -m pip install --no-cache-dir setuptools==84.2.1
COPY services/analytics/app/ app/
COPY services/analytics/worksphere_metrics/ worksphere_metrics/
RUN python -m pip wheel --no-build-isolation --no-deps --wheel-dir /wheels . \
    && python -m venv --without-pip /opt/venv \
    && python -m pip --python /opt/venv install --no-cache-dir --only-binary=:all: \
        -c constraints-py311.txt /wheels/*.whl \
    && python -m pip --python /opt/venv check

FROM python:3.11.18-slim-bookworm AS runtime
# Exact Bookworm security versions; fail rather than silently selecting new versions.
COPY infra/debian-runtime-packages.txt /tmp/debian-runtime-packages.txt
RUN apt-get update \
    && (tr -d '\r' < /tmp/debian-runtime-packages.txt | xargs -r apt-get install -y --no-install-recommends --only-upgrade) \
    && rm -rf /var/lib/apt/lists/* /tmp/debian-runtime-packages.txt
# The isolated application venv needs no global build/install tooling.
RUN python -m pip uninstall --yes pip setuptools wheel
WORKDIR /app
ENV PATH="/opt/venv/bin:$PATH" PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 \
    ANALYTICS_HOST=0.0.0.0 ANALYTICS_PORT=8000
COPY --from=build /opt/venv /opt/venv
USER 10001:10001
EXPOSE 8000
CMD ["python", "-m", "app.main"]
