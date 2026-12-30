# Everything that runs during the build runs on the builder's own platform; the target stage only receives files,
# so a builder of another architecture needs no emulation.
FROM oven/bun:1.3.14-slim AS bun
FROM buildpack-deps:trixie-scm AS seat

FROM --platform=$BUILDPLATFORM oven/bun:1.3.14-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /build
RUN bun add --exact zod@4.1.13
COPY apps/conduction-host apps/conduction-host
RUN bun apps/conduction-host/fetch-pins.ts /opt/harness
COPY organization-integrations/starter-agent-runtime organization-integrations/starter-agent-runtime
RUN bun build --target=bun --outfile=/opt/conduction/main.js organization-integrations/starter-agent-runtime/conductor/main.ts
COPY --from=seat /etc/passwd /etc/group /seat/etc/
RUN echo "harness:x:10001:10001::/nonexistent:/usr/sbin/nologin" >> /seat/etc/passwd \
  && echo "harness:x:10001:" >> /seat/etc/group \
  && install -d -m 0700 /seat/var/lib/conduction \
  && install -d -m 0755 /seat/run/harness

FROM seat
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --from=build /seat/ /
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
