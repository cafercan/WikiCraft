# Deployment and scaling

Installing step by step is in the [admin guide](admin-guide.md#install), every setting in the
[configuration reference](configuration.md).

WikiCraft runs as a single stateless binary. Pick the mode that fits:

| | Single instance (default) | Scaled (several replicas) |
|---|---|---|
| Start with | `docker compose up -d` | [`deploy/kubernetes`](../deploy/kubernetes) (`kubectl apply -k`) or [`deploy/compose/docker-compose.scale.yml`](../deploy/compose/docker-compose.scale.yml) |
| Database | PostgreSQL | PostgreSQL (managed/HA recommended) |
| Attachments & import uploads | local volume (`/data`) | S3-compatible: `WIKICRAFT_S3_BUCKET`, `_ENDPOINT`, `_REGION`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY` |
| Search | `WIKICRAFT_SEARCH=tantivy` (embedded) | `WIKICRAFT_SEARCH=postgres` (shared full-text index) |
| Live collaboration | in-process | `WIKICRAFT_CLUSTER=postgres` (replicas relay edits via LISTEN/NOTIFY; **no sticky sessions needed**) |
| Background jobs | Postgres queue | same queue; any replica claims jobs, heartbeats, crashed jobs are detected |
| Sessions, SSO state, login throttling | PostgreSQL | PostgreSQL |

Nothing else is kept on local disk in scaled mode: `/data` only holds import scratch space
(an `emptyDir` on Kubernetes), and the container runs as non-root with a read-only root filesystem.

## Operations

- **Logs**: stdout only; `WIKICRAFT_LOG_FORMAT=json` for log shippers (Loki, ELK, Datadog). Every
  request gets an `x-request-id` (accepted from your proxy or generated), included in the logs.
  Levels via `RUST_LOG` (e.g. `info,wikicraft=debug`).
- **Probes**: liveness `GET /api/health`, readiness `GET /api/ready` (503 while shutting down or
  when the database is unreachable); `wikicraft healthcheck` for container `HEALTHCHECK`s.
- **Metrics**: Prometheus text format at `GET /api/metrics` (HTTP responses, latency, WebSocket
  connections, live rooms, DB pool, jobs); protect with `WIKICRAFT_METRICS_TOKEN`.
- **Shutdown**: SIGTERM marks the pod not-ready, drains and flushes live documents.
- **Migrations** run automatically on startup and are serialized by a Postgres advisory lock, so
  rolling updates with several pods are safe.
- **Fonts for PDF export**: Noto Sans is built in; for other scripts (CJK, Arabic, …) install fonts
  in the image or put `.ttf`/`.otf` files in `<data dir>/fonts`.
