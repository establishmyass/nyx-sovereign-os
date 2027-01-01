package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"nyx.sovereign/core/nyxd/internal/server"
)

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func main() {
	var (
		listenAddr   = flag.String("listen", envOr("NYX_LISTEN", "127.0.0.1:3080"), "HTTP listen address")
		adminSocket  = flag.String("admin-socket", envOr("NYX_ADMIN_SOCKET", ""), "Admin Unix domain socket path")
		homeDir      = flag.String("home", envOr("NYX_HOME", "/var/lib/nyx"), "Persistent state directory")
		workspace    = flag.String("workspace", envOr("NYX_WORKSPACE", ""), "Workspace directory")
		webDir       = flag.String("web", envOr("NYX_WEB_DIR", "/opt/nyx/open/web"), "Open-source Web Console assets directory")
		downloadsDir = flag.String("downloads", envOr("NYX_DOWNLOADS_DIR", ""), "Client shell artifacts directory (.apk, .AppImage, .deb)")
		sandboxBin   = flag.String("sandbox", envOr("NYX_SANDBOX_BIN", "/usr/local/bin/nyx-sandbox"), "Rust nyx-sandbox binary path")
		domain       = flag.String("domain", envOr("NYX_DOMAIN", ""), "Public HTTPS domain for Caddy on_demand_tls")
		recoveryKey  = flag.String("recovery-key", envOr("NYX_RECOVERY_KEY", ""), "ML-KEM-1024 recovery key path")
		trustProxy   = flag.Bool("trust-proxy", strings.EqualFold(os.Getenv("NYX_TRUST_PROXY"), "true") || os.Getenv("NYX_TRUST_PROXY") == "1", "Trust X-Forwarded-* from local Caddy")
		printVer     = flag.Bool("version", false, "Print version and exit")
	)
	flag.Parse()

	if *printVer {
		fmt.Printf("nyxd %s (Post-Quantum ML-KEM-1024 / ML-DSA-87 / SHA3-512)\n", server.BuildInfo())
		return
	}

	sock := *adminSocket
	if sock == "" {
		sock = filepath.Join(*homeDir, "admin.sock")
	}
	ws := *workspace
	if ws == "" {
		ws = filepath.Join(*homeDir, "workspace")
	}

	srv, err := server.New(server.Config{
		ListenAddr:      *listenAddr,
		AdminSocketPath: sock,
		HomeDir:         *homeDir,
		WorkspaceRoot:   ws,
		WebDir:          *webDir,
		DownloadsDir:    *downloadsDir,
		SandboxBin:      *sandboxBin,
		PublicDomain:    *domain,
		TrustProxy:      *trustProxy,
		RecoveryKeyPath: *recoveryKey,
	})
	if err != nil {
		log.Fatalf("nyxd init failed: %v", err)
	}
	if err := srv.Start(); err != nil {
		log.Fatalf("nyxd start failed: %v", err)
	}
	log.Printf("nyxd %s listening on %s (admin=%s domain=%q)", server.BuildInfo(), *listenAddr, sock, *domain)

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	<-sigCh

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Stop(ctx)
	log.Printf("nyxd stopped cleanly")
}
