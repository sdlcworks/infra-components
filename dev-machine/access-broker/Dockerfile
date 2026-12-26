FROM node:22-slim
WORKDIR /opt/machine-access-broker
COPY src/ src/
RUN mkdir -p /var/lib/broker && chown node:node /var/lib/broker
USER node
ENV BROKER_LISTEN_PORT=8080 BROKER_STATE_DIR=/var/lib/broker
EXPOSE 8080
CMD ["node", "--experimental-strip-types", "src/main.ts"]
