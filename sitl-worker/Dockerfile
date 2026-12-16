# Multi-stage ARM64-compatible ArduCopter Headless SITL Worker for DroneOps (Oracle A1.Flex)
FROM ubuntu:24.04 AS builder

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    git ca-certificates python3 python3-pip python3-dev python3-venv \
    build-essential g++ ccache pkg-config \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /src
RUN git clone --depth 1 --branch Copter-4.5 https://github.com/ArduPilot/ardupilot.git \
    && cd ardupilot \
    && git submodule update --init --recursive --depth 1

WORKDIR /src/ardupilot
RUN python3 -m venv /opt/build-venv \
    && /opt/build-venv/bin/pip install --no-cache-dir empy==3.3.4 pexpect future pymavlink \
    && /opt/build-venv/bin/python ./waf configure --board sitl \
    && /opt/build-venv/bin/python ./waf copter

FROM python:3.12-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
    libstdc++6 ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=builder /src/ardupilot/build/sitl/bin/arducopter /usr/local/bin/arducopter
COPY --from=builder /src/ardupilot/Tools/autotest/default_params/copter.parm /app/copter.parm
RUN pip install --no-cache-dir pymavlink==2.4.42 \
    && useradd --system --create-home --uid 10001 sitl

COPY --chown=sitl:sitl sitl_runner.py /app/sitl_runner.py
RUN chown -R sitl:sitl /app

ENV SITL_PORT=8787 \
    SITL_BINARY=/usr/local/bin/arducopter \
    SITL_DEFAULTS=/app/copter.parm \
    SITL_MAX_CONCURRENCY=2

USER sitl
EXPOSE 8787
CMD ["python3", "/app/sitl_runner.py"]
