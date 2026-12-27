FROM node:22-bookworm

WORKDIR /app

RUN apt-get update && apt-get install -y \
    ffmpeg \
    python3 \
    python3-venv \
    python3-pip \
    build-essential \
    curl \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

RUN python3 -m venv /opt/yt-dlp \
  && /opt/yt-dlp/bin/pip install --upgrade pip \
  && /opt/yt-dlp/bin/pip install --upgrade "yt-dlp[default]" bgutil-ytdlp-pot-provider \
  && ln -s /opt/yt-dlp/bin/yt-dlp /usr/local/bin/yt-dlp

# Audio embeddings for similarity autoplay. The self-test fails the build, instead of the running
# bot, when Essentia, the model and this processor do not work together.
ARG EMBEDDING_MODEL_URL=https://essentia.upf.edu/models/feature-extractors/discogs-effnet/discogs-effnet-bs64-1.pb
# Optional: refuse any other file. The build prints the checksum of the file it received.
ARG EMBEDDING_MODEL_SHA256=
COPY docker/essentia-requirements.txt /opt/essentia-requirements.txt
RUN python3 -m venv /opt/essentia \
  && /opt/essentia/bin/pip install --no-cache-dir -r /opt/essentia-requirements.txt
RUN mkdir -p /opt/models \
  && curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 \
    -o /opt/models/discogs-effnet-bs64-1.pb "$EMBEDDING_MODEL_URL" \
  && sha256sum /opt/models/discogs-effnet-bs64-1.pb \
  && if [ -n "$EMBEDDING_MODEL_SHA256" ]; then \
    echo "$EMBEDDING_MODEL_SHA256  /opt/models/discogs-effnet-bs64-1.pb" | sha256sum -c -; fi
COPY src/workers/essentia_worker.py /opt/essentia_worker.py
RUN /opt/essentia/bin/python /opt/essentia_worker.py \
  --model /opt/models/discogs-effnet-bs64-1.pb --self-test

COPY package*.json ./

RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev; fi

COPY . .

CMD ["node", "index.js"]