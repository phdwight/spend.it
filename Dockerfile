# syntax=docker/dockerfile:1.6
FROM python:3.12-slim AS base

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1 \
    SPENDIT_DB_PATH=/data/spendit.db \
    APP_PORT=61700

WORKDIR /app

COPY requirements.txt ./
RUN pip install -r requirements.txt

COPY app ./app

# Run as a non-root user that owns the app and the database directory.
RUN useradd --create-home --uid 1000 spendit \
    && mkdir -p /data \
    && chown -R spendit:spendit /app /data
USER spendit

# Persistent volume for the SQLite database. Declared after the chown: build
# steps that touch a path after its VOLUME line are not reliably kept.
VOLUME ["/data"]

# Documentation only — the actual listening port is APP_PORT (default 61700).
EXPOSE 61700

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD python -c "import os,sys,urllib.request;\
sys.exit(0 if urllib.request.urlopen(f'http://127.0.0.1:{os.environ[\"APP_PORT\"]}/api/health',timeout=3).status==200 else 1)"

# A shell expands $APP_PORT at container start; `exec` then replaces it so
# uvicorn is PID 1 and receives SIGTERM directly (clean, immediate shutdown).
CMD ["sh", "-c", "exec uvicorn app.main:app --host 0.0.0.0 --port \"$APP_PORT\""]
