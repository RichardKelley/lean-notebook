.PHONY: setup kernel extension build lab test test-frontend test-e2e

setup: kernel extension

kernel:
	uv sync --locked
	.venv/bin/python -m lean_notebook.install

extension: kernel
	npm ci --prefix frontend --no-audit --no-fund
	$(MAKE) build

build:
	uv run --locked npm --prefix frontend run build
	mkdir -p .venv/share/jupyter/labextensions
	ln -sfn "$(CURDIR)/frontend/labextension" .venv/share/jupyter/labextensions/lean-proof-cells

lab:
	JUPYTERLAB_WORKSPACES_DIR="$(CURDIR)/.jupyter/workspaces" uv run --locked jupyter lab Lean.ipynb

test: kernel
	.venv/bin/python -m pytest -q

test-frontend:
	npm --prefix frontend test

test-e2e: build
	npm --prefix frontend run test:e2e
