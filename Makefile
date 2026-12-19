.PHONY: setup kernel extension build dist lab test test-frontend test-e2e test-compat

setup: kernel extension

kernel:
	uv sync --locked

extension: kernel
	npm ci --prefix frontend --no-audit --no-fund
	$(MAKE) build

build:
	uv run --locked npm --prefix frontend run build
	cp frontend/install.json jupyter-data/share/jupyter/labextensions/lean-proof-cells/
	uv sync --locked --reinstall-package lean-notebook

dist: build
	uv build --no-sources

lab:
	JUPYTERLAB_WORKSPACES_DIR="$(CURDIR)/.jupyter/workspaces" uv run --locked jupyter lab Lean.ipynb

test: kernel
	.venv/bin/python -m pytest -q

test-frontend:
	npm --prefix frontend test

test-e2e: build
	npm --prefix frontend run test:e2e

test-compat: build
	.venv/bin/python tests/check_jupyterlab.py
