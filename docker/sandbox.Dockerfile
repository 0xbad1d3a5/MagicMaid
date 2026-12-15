FROM python:3.12-slim

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HOME=/home/sandbox

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    file \
    g++ \
    gcc \
    git \
    jq \
    less \
    make \
    nodejs \
    npm \
    openssh-client \
    procps \
    ripgrep \
    rsync \
    sqlite3 \
    unzip \
    zip \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd -g 1000 sandbox \
  && useradd -m -u 1000 -g 1000 -s /bin/bash sandbox \
  && mkdir -p /workspace /home/sandbox \
  && chown -R sandbox:sandbox /workspace /home/sandbox

USER sandbox
WORKDIR /workspace

CMD ["sleep", "infinity"]
