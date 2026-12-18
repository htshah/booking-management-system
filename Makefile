.PHONY: up down build logs seed ps restart clean loadtest loadtest-clean loadtest-check

up:
	docker compose up --build -d

down:
	docker compose down

build:
	docker compose build

logs:
	docker compose logs -f

seed:
	docker compose exec backend uv run python -m app.seed $(N)

ps:
	docker compose ps

restart: down up

clean:
	docker compose down -v

# --- Load testing (see loadtest/README.md) ----------------------------------
# Runs k6 in the "k6" docker compose service.
# make loadtest PROFILE=peak PEAK_RATE=5 BASE_URL=http://<EC2_HOST>:8000
# Leave BASE_URL unset to test the local stack (http://backend:8000).
PROFILE ?= smoke
BASE_URL ?=
PEAK_RATE ?= 2
K6_ARGS ?=
LOADTEST_RUN := $(PROFILE)-$(shell date +%Y%m%d-%H%M%S)
# Inside the container, "localhost" is the container itself, so point at the host.
DOCKER_BASE_URL = $(subst localhost,host.docker.internal,$(subst 127.0.0.1,host.docker.internal,$(BASE_URL)))

loadtest:
	@mkdir -p loadtest/results
	docker compose run --rm --user "$$(id -u):$$(id -g)" \
		-e K6_WEB_DASHBOARD_EXPORT=results/$(LOADTEST_RUN)-report.html \
		k6 run $(if $(BASE_URL),-e BASE_URL=$(DOCKER_BASE_URL)) \
		-e PROFILE=$(PROFILE) -e PEAK_RATE=$(PEAK_RATE) \
		--summary-export results/$(LOADTEST_RUN)-summary.json \
		$(K6_ARGS) script.js

# Delete every booking made by simulated users. Run it on the box you tested.
loadtest-clean:
	docker compose exec db psql -U postgres -d rally_courts -c \
		"DELETE FROM bookings WHERE user_id LIKE 'loadtest-%';"

# List slots booked more than once (the API has no unique constraint on slots).
loadtest-check:
	docker compose exec db psql -U postgres -d rally_courts -c \
		"SELECT court_id, start_timestamp, COUNT(*) AS bookings FROM bookings GROUP BY court_id, start_timestamp HAVING COUNT(*) > 1 ORDER BY bookings DESC;"
