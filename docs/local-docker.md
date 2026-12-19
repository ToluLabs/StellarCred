# Local Docker Compose Quickstart

Run the local `StellarCred` stack from the `docker/` directory using Docker Compose.

## Prerequisites

- Docker Engine with the Compose v2 plugin (`docker compose version`)
- A local environment file if your Compose stack references one (for example, `cp docker/.env.example docker/.env`)

Confirm the exact Compose filename in `docker/` before running commands (commonly `docker/docker-compose.yml` or `docker/compose.yaml`).

## Start the stack

Start services in detached mode and verify they stay running:

```bash
docker compose -f docker/docker-compose.yml up -d --build
docker compose -f docker/docker-compose.yml ps