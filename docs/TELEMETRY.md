# Logs and telemetry

[← README](../README.md)

The server writes to the console, `logs/mp3stream.log` and `logs/error.log`.
Each file is kept to 5 MB, with 4 older ones next to it. In Docker they are
in `/app/logs`; mount a volume there to keep them when the container is replaced.

It can also send its traces and logs to [Grafana LGTM](https://github.com/grafana/docker-otel-lgtm),
or any other OpenTelemetry collector that accepts OTLP over HTTP. Set its
address in `.env`, or in `.env.docker` for Docker:

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=http://192.168.1.10:4318
```

This is the only switch: telemetry is on when the address is set, and off when
it is not. Use port 4318 (OTLP over HTTP), not Grafana's own port 3000 or the
gRPC port 4317. For a collector that needs a login, set
`OTEL_EXPORTER_OTLP_HEADERS`.

In Grafana, look under Explore: Tempo has one trace per request, with the
account and the result; Loki has the log lines, each linked to its trace. Audio
requests are in the trace of the `POST /api/media` that made their address.
A call to a Cast or DLNA device is a span inside the request that made it, such
as `dlna SetAVTransportURI` or `cast LOAD`, with the device and how long it took
to answer. A playback request that failed carries the error code in
`error.type`, and its log line says what the device answered.
Tokens, passwords and request bodies are not sent. Account names are, and log
lines can contain file names.

There are two services: `node-mp3stream` (change the name with
`OTEL_SERVICE_NAME`) and `jsmusicdb`. The second is what JSMusicDB reports to
this server about itself, such as errors, failed requests and playback that
stalls. Those requests are in the same trace as the work of the server. Only
this server needs to reach the collector, not the browser.

For example, everything that went wrong with playback in the app, in Loki:

```
{service_name="jsmusicdb"} | problem_kind="playback"
```
