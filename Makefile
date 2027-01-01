CACHE_DIR ?= /tmp/nyx-build-cache
GOCACHE ?= $(CACHE_DIR)/go
CARGO_TARGET_DIR ?= $(CACHE_DIR)/cargo
BIN_DIR ?= $(CACHE_DIR)/bin

.PHONY: all build test verify clean

all: verify test build

build:
	@mkdir -p $(BIN_DIR)
	cd core/nyxd && GOCACHE=$(GOCACHE) CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o $(BIN_DIR)/nyxd ./cmd/nyxd
	cd open/cli && GOCACHE=$(GOCACHE) CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o $(BIN_DIR)/nyx .
	CARGO_TARGET_DIR=$(CARGO_TARGET_DIR) cargo build --release --manifest-path core/nyx-sandbox/Cargo.toml
	cp $(CARGO_TARGET_DIR)/release/nyx-sandbox $(BIN_DIR)/nyx-sandbox

test:
	CARGO_TARGET_DIR=$(CARGO_TARGET_DIR) cargo test --manifest-path core/nyx-sandbox/Cargo.toml
	cd core/nyxd && GOCACHE=$(GOCACHE) CGO_ENABLED=0 go vet ./... && GOCACHE=$(GOCACHE) go test -race -count=1 ./...
	cd open/cli && GOCACHE=$(GOCACHE) CGO_ENABLED=0 go vet ./... && GOCACHE=$(GOCACHE) go test -race -count=1 ./...

verify:
	node scripts/verify-open-core.mjs

clean:
	rm -rf $(CACHE_DIR)
