# The in-job tool image (owner decision 2026-12-07: run the tool in the same job as the core).
# Everything the capability needs is in the image: the pinned ripgrep binary, the corpus, and the program that
# turns rg's JSON events into the capability's result shape. The image digest, not the runner's checkout, is what
# decides which binary ran - that is the whole point of pinning it.
FROM python:3.12-slim

LABEL org.opencontainers.image.title="nexus-rg" \
      org.opencontainers.image.description="pinned ripgrep 14.1.1 + corpus + result shaper for NEXUS text.search" \
      org.opencontainers.image.source="https://github.com/Ansygroup/nexus"

COPY rg /usr/local/bin/rg
RUN chmod 0755 /usr/local/bin/rg
COPY corpus /corpus
COPY run_search.py /usr/local/bin/run_search.py
RUN chmod 0755 /usr/local/bin/run_search.py

# The sandbox policy runs the container as a non-root user with a read-only root, so nothing may need to write
# outside /tmp, and nothing does: rg only reads, and the program prints to stdout.
USER 65534:65534

# No ENTRYPOINT on purpose: the sandbox runner wraps every run as `docker run … <image> timeout -s KILL <t> <argv>`,
# so `argv` from the manifest is the command itself. An ENTRYPOINT here would swallow those timeout tokens as
# this program's arguments - which is exactly what happened on 2026-12-07 (commit_sha came back as "KILL").
CMD ["python3", "/usr/local/bin/run_search.py"]
