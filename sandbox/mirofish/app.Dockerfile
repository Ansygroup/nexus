# MiroFish-Offline app image: python deps only, no keys, no cloud SDKs configured.
FROM python:3.11-slim
RUN apt-get update && apt-get install -y --no-install-recommends build-essential gcc g++ python3-dev curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY backend/requirements.txt /app/backend/requirements.txt
RUN pip install --no-cache-dir -r /app/backend/requirements.txt
# camel-ai 0.2.78 does `from mcp.server import FastMCP`; mcp 2.x moved it, so pin the 1.x line
RUN pip install --no-cache-dir "mcp>=1.3,<2"
# does the OASIS simulation package resolve? print the answer, never fail the build here
RUN python -c "import oasis, sys; print('oasis module:', oasis.__file__)" || echo "OASIS_IMPORT_FAILED"
COPY . /app
ENV PYTHONUNBUFFERED=1 PYTHONPATH=/app/backend
WORKDIR /app/backend
CMD ["python", "run.py"]
