FROM oven/bun:1.3.14-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /build
RUN bun add --exact zod@4.1.13
COPY apps/conduction-host apps/conduction-host
RUN bun apps/conduction-host/fetch-pins.ts /opt/harness
RUN T3CODE_HOME=/tmp/policy-check HOME=/tmp/policy-check /opt/harness/t3/t3 policy check apps/conduction-host/policy.json
COPY organization-integrations/starter-agent-runtime organization-integrations/starter-agent-runtime
RUN bun build --target=bun --outfile=/opt/conduction/main.js organization-integrations/starter-agent-runtime/conductor/main.ts

FROM oven/bun:1.3.14-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git procps && rm -rf /var/lib/apt/lists/* \
  && useradd --uid 10001 --user-group --no-create-home --shell /usr/sbin/nologin harness \
  && install -d -m 0700 /var/lib/conduction \
  && install -d -m 0755 /run/harness
COPY --from=build /opt/harness /opt/harness
COPY --from=build /opt/conduction /opt/conduction
COPY apps/conduction-host/policy.json /etc/t3code/policy.json
ENV STARTER_HARNESS_EXECUTABLE=/opt/harness/t3/t3 \
  STARTER_HARNESS_PATH=/opt/harness/bin:/usr/local/bin:/usr/bin:/bin \
  STARTER_HARNESS_HOME=/run/harness/home \
  STARTER_HARNESS_WORK=/run/harness/work \
  STARTER_HARNESS_UID=10001
# The steward starts as root so that the harness can be given a lesser uid.
USER root
WORKDIR /opt/conduction
EXPOSE 8080
ENTRYPOINT ["bun", "/opt/conduction/main.js"]
