COMPOSE := docker compose --profile dev
RUN_APP := $(COMPOSE) run --build --rm --no-deps app

.PHONY: install dev lint typecheck test

install:
	umask 077 && touch .env
	$(RUN_APP) node scripts/init-env.mjs
	$(RUN_APP) pnpm install --frozen-lockfile

dev: install
	$(COMPOSE) up -d --wait

lint:
	$(RUN_APP) pnpm lint

typecheck:
	$(RUN_APP) pnpm typecheck

test:
	$(COMPOSE) up -d --wait dynamodb-test
	$(COMPOSE) run --build --rm --no-deps -e DYNAMODB_ENDPOINT=http://dynamodb-test:8000 app pnpm test
