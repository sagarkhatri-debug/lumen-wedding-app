FROM python:3.12-slim

# Install ffmpeg (required to extract & compress MP3 audio) and CA certs
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Copy standalone Deno binary so yt-dlp can solve YouTube JS challenges cleanly
COPY --from=denoland/deno:bin /deno /usr/local/bin/deno

# Install yt-dlp with [default] extras (includes EJS challenge solvers)
RUN pip install --no-cache-dir -U "yt-dlp[default]"

# Run as non-root user for security
RUN useradd -m -u 1000 lumen && mkdir -p /app /tmp/lumen-dl /tmp/.cache && chown -R lumen:lumen /app /tmp/lumen-dl /tmp/.cache

WORKDIR /app
COPY --chown=lumen:lumen server.py /app/server.py

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    XDG_CACHE_HOME=/tmp/.cache \
    PORT=9000

USER lumen
EXPOSE 9000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD python -c 'import os, urllib.request; urllib.request.urlopen("http://127.0.0.1:" + os.environ.get("PORT", "9000") + "/", timeout=3)'

CMD ["python", "/app/server.py"]
