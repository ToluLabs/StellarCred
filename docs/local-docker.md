# Local Docker Compose quickstart

This guide runs StellarCred locally with Docker Compose, using the Compose
files at the repository root: `docker-compose.yml` (indexer and frontend)
and the optional `docker-compose.redis.yml` (Redis). For the full setup
reference, see `SETUP.md` in the repository root.

## Prerequisites

- Docker with the Compose v2 plugin (`docker compose version` should work).
- Ports `3000` (frontend), `4000` (indexer) and, if you use the optional
  Redis file, `6379` free on your machine.

## Configure the environment

The `indexer` and `frontend` services read environment variables from a
`.env` file in the repository root. Create it from the example and fill in
the values you need:

```bash
cp .env.example .env
```

Never commit your `.env` file; it may contain secrets.

## Start the stack

From the repository root:

```bash
docker compose up --build -d
```

This builds and starts two services:

- `indexer`, published on <http://localhost:4000>.
- `frontend`, published on <http://localhost:3000>.

The indexer stores its data in the `indexer-data` Docker volume, so it
survives container restarts.

To also run Redis, add the optional Compose file:

```bash
docker compose -f docker-compose.yml -f docker-compose.redis.yml up --build -d
```

Redis is then published on `localhost:6379`.

## Check that it is healthy

Both services define health checks (the indexer on `/health`, the frontend
on `/`). Wait until `docker compose ps` reports them as `healthy`:

```bash
docker compose ps
curl http://localhost:4000/health
curl -I http://localhost:3000/
```

## View logs

```bash
docker compose logs -f
docker compose logs -f indexer
docker compose logs -f frontend
```

Press `Ctrl+C` to stop following the logs; the containers keep running.

## Stop and reset

Stop the stack while keeping the indexer data volume:

```bash
docker compose down
```

Reset everything, including the `indexer-data` volume:

```bash
docker compose down -v
```

Warning: `docker compose down -v` deletes the local indexer data. Use it
only when you want a clean start.

If you started Redis with the extra Compose file, pass the same `-f` flags
to `down` so its container and volume are handled too:

```bash
docker compose -f docker-compose.yml -f docker-compose.redis.yml down -v
```

## Troubleshooting

- A service stays `unhealthy`: check `docker compose logs <service>` first;
  a missing or invalid value in `.env` is the most common cause.
- A port is already in use: stop the process using `3000`, `4000` or `6379`,
  or change the published port in `docker-compose.yml` locally.
- Code changes are not picked up: rebuild with
  `docker compose up --build -d`.
