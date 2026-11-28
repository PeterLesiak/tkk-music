# Backend development

Start the backend, MariaDB, Redis, and automatic SQL migrations with:

```sh
docker compose --env-file packages/backend/.env up --build
```

On a fresh checkout, copy `packages/backend/.env.example` to `packages/backend/.env` first. The backend is available on port 3000; MariaDB and Redis stay on the Compose network. Stop the services with `docker compose --env-file packages/backend/.env down`.
