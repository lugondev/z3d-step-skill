PYTHON ?= .venv/bin/python
HOST   ?= 127.0.0.1
PORT   ?= 8765

.PHONY: dev stop restart test test-quick

dev: ## Chạy FrameTile Studio server (http://$(HOST):$(PORT))
	@if lsof -nP -iTCP:$(PORT) -sTCP:LISTEN >/dev/null 2>&1; then \
		echo "Port $(PORT) đang bị chiếm:"; lsof -nP -iTCP:$(PORT) -sTCP:LISTEN; \
		echo "→ chạy 'make restart' (tắt tiến trình cũ rồi chạy lại) hoặc 'make dev PORT=<khác>'"; exit 1; \
	fi
	cd frametile && ../$(PYTHON) server.py --host $(HOST) --port $(PORT)

stop: ## Tắt tiến trình đang chiếm PORT
	@pids=$$(lsof -t -iTCP:$(PORT) -sTCP:LISTEN 2>/dev/null); \
	if [ -n "$$pids" ]; then echo "kill $$pids"; kill $$pids; else echo "Không có gì chạy trên port $(PORT)"; fi

restart: stop
	@sleep 0.5
	@$(MAKE) --no-print-directory dev

test:
	cd frametile && ../$(PYTHON) test_frametile.py

test-quick:
	cd frametile && ../$(PYTHON) test_frametile.py --quick
