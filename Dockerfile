FROM scratch
ARG TARGETARCH
COPY LICENSE /LICENSE
COPY --chmod=0555 release/linux-${TARGETARCH}/agent-hub-server /agent-hub-server
USER 65532:65532
EXPOSE 8765
ENTRYPOINT ["/agent-hub-server", "/config/server.secret.json", "--library", "/data", "--port", "8765"]
