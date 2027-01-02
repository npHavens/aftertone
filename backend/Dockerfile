# The FastAPI backend. Build from backend/. backend/.dockerignore lists what the build may see.
FROM python:3.12.16-slim-trixie
# The uv release CI uses; bump both together.
COPY --from=ghcr.io/astral-sh/uv:0.11.16 /uv /usr/local/bin/uv
WORKDIR /srv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never
COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-dev
COPY app ./app
# The only writable place. On Cloud Run it's memory, emptied whenever the instance stops.
ENV PATH=/srv/.venv/bin:$PATH PYTHONUNBUFFERED=1 STORE_PATH=/tmp/aftertone/aftertone.sqlite3
USER nobody
ENV PORT=8080
# One process: sessions, locks and rate limits aren't shared between workers. uvicorn's access log
# is off because it would write sign-in callback codes and searches from query strings.
CMD ["sh", "-c", "exec uvicorn --factory app.main:create_app --host 0.0.0.0 --port \"$PORT\" --no-access-log"]
