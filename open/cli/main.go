// Nyx Sovereign OS — Open-Source Application Home CLI (MIT License)
// Communicates strictly over the documented Unix Admin Socket HTTP API (/api/v1/*).
package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const cliVersion = "8.0.0"

type apiClient struct {
	socketPath string
	http       *http.Client
}

func newClient(sock string) *apiClient {
	tr := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", sock)
		},
	}
	return &apiClient{
		socketPath: sock,
		http:       &http.Client{Transport: tr, Timeout: 60 * time.Second},
	}
}

func defaultSocketPath() string {
	if s := strings.TrimSpace(os.Getenv("NYX_ADMIN_SOCKET")); s != "" {
		return s
	}
	candidates := []string{"/run/nyx/admin.sock"}
	if h := strings.TrimSpace(os.Getenv("NYX_HOME")); h != "" {
		candidates = append([]string{filepath.Join(h, "admin.sock")}, candidates...)
	}
	candidates = append(candidates, "/var/lib/nyx/admin.sock")
	for _, c := range candidates {
		if _, err := os.Stat(c); err == nil {
			return c
		}
	}
	return "/run/nyx/admin.sock"
}

func (c *apiClient) doJSON(method, path string, body any, out any) error {
	var r io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		r = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, "http://nyx-admin"+path, r)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return fmt.Errorf("cannot reach nyxd via %s: %w", c.socketPath, err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 32*1024*1024))
	if err != nil {
		return err
	}
	if resp.StatusCode >= 400 {
		var errObj struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(data, &errObj) == nil && errObj.Error != "" {
			return fmt.Errorf("HTTP %d: %s", resp.StatusCode, errObj.Error)
		}
		return fmt.Errorf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(data)))
	}
	if out != nil && len(data) > 0 {
		return json.Unmarshal(data, out)
	}
	return nil
}

func (c *apiClient) doRaw(method, path string, body io.Reader, headers map[string]string) ([]byte, error) {
	req, err := http.NewRequest(method, "http://nyx-admin"+path, body)
	if err != nil {
		return nil, err
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("cannot reach nyxd via %s: %w", c.socketPath, err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 256*1024*1024))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 400 {
		var errObj struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(data, &errObj) == nil && errObj.Error != "" {
			return nil, fmt.Errorf("HTTP %d: %s", resp.StatusCode, errObj.Error)
		}
		return nil, fmt.Errorf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(data)))
	}
	return data, nil
}

func runCLI(args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	sock := defaultSocketPath()
	// Allow optional global --socket <path> flag before subcommand
	if len(args) >= 2 && (args[0] == "--socket" || args[0] == "-socket") {
		sock = args[1]
		args = args[2:]
	} else if len(args) >= 1 && strings.HasPrefix(args[0], "--socket=") {
		sock = strings.TrimPrefix(args[0], "--socket=")
		args = args[1:]
	}

	if len(args) == 0 || args[0] == "help" || args[0] == "-h" || args[0] == "--help" {
		printUsage(stdout)
		return nil
	}
	if args[0] == "version" || args[0] == "--version" {
		fmt.Fprintf(stdout, "nyx CLI %s (MIT Open Application Home Platform)\n", cliVersion)
		return nil
	}

	client := newClient(sock)
	switch args[0] {
	case "status":
		return cmdStatus(client, stdout)
	case "link":
		return cmdLink(client, stdout)
	case "vault":
		return cmdVault(client, args[1:], stdin, stdout)
	case "backup":
		return cmdBackup(client, args[1:], stdout)
	case "restore":
		return cmdRestore(client, args[1:], stdin, stdout)
	case "cairn":
		return cmdCairn(client, args[1:], stdout)
	case "coding":
		return cmdCoding(client, args[1:], stdout)
	case "safe":
		return cmdSafe(client, args[1:], stdout)
	case "drive":
		return cmdDrive(client, args[1:], stdout)
	case "browser":
		return cmdBrowser(client, args[1:], stdout)
	case "skydive":
		return cmdSkydive(client, args[1:], stdout)
	case "pulse":
		return cmdPulse(client, args[1:], stdout)
	case "memory":
		return cmdMemory(client, args[1:], stdout)
	case "plan":
		return cmdPlan(client, args[1:], stdout)
	case "models":
		return cmdModels(client, args[1:], stdout)
	case "proxy":
		return cmdProxy(client, args[1:], stdin, stdout)
	case "audit":
		return cmdAudit(client, args[1:], stdout)
	default:
		printUsage(stderr)
		return fmt.Errorf("unknown command %q", args[0])
	}
}

func printUsage(w io.Writer) {
	fmt.Fprint(w, `Nyx Sovereign OS CLI (MIT Open-Source Client)

Usage:
  nyx [--socket PATH] <command> [args...]

Commands:
  status                          Show core health, sandbox isolation, PQ crypto suite & audit chain
  link                            Issue a 10-minute private first-owner enrollment URL
  vault list                      List secret names stored in Vault v4-PQ (write-only)
  vault set <KEY> --stdin         Store a secret read from stdin (raw argv secrets are rejected)
  vault delete <KEY>              Delete a secret from Vault v4-PQ
  backup [--out FILE]             Export an ML-KEM-1024 + ML-DSA-87 encrypted .nyxpqbak archive
  restore <FILE> [--passphrase-stdin]  Verify and restore a .nyxpqbak archive
  cairn list                      List Cairn Fact-Intent Hypergraph security projects
  cairn show <ID>                 Show Facts, Intents, and Hints of a Cairn project
  cairn create --title T --origin O --goal G [--repo PATH] [--budget USD]
  cairn hint <ID> <TEXT...>       Append a strategic Hint to a Cairn project
  coding list                     List concurrent isolated Coding & Auto-Patch jobs
  coding diff <ID>                Print unified Git patch for a coding job
  coding receipt <ID>             Print ML-DSA-87 signed verification receipt JSON
  coding apply <ID>               Verify ML-DSA-87 receipt and apply patch cleanly to workspace
  safe list                       List metadata of items in Personal Blind-Fill Safe
  drive list [PATH]               List folders and files in Post-Quantum Sovereign Drive
  drive token [LABEL]             Mint a dedicated WebDAV mount token (username: nyx)
  browser status|profiles|profile|open|act|batch|extract|tabs|screenshot|stop  Operate the C++ Fingerprint AI Browser
  models discover [PROVIDER]      Dynamically sync live models from API providers & Code Plan CLIs
  plan list|install|update|discover|login|status|code|logout  Manage 4 native Code Plan subscriptions
  proxy status|set|test|off       Configure & test Kokoro smart outbound proxy (AI + high-risk presets)
  audit verify                    Cryptographically verify SHA3-512 + ML-DSA-87 audit chain
  version                         Print CLI version
`)
}

func cmdStatus(c *apiClient, out io.Writer) error {
	var h map[string]any
	if err := c.doJSON(http.MethodGet, "/api/v1/health", nil, &h); err != nil {
		return err
	}
	var audit map[string]any
	_ = c.doJSON(http.MethodPost, "/api/v1/security/audit/verify", nil, &audit)
	fmt.Fprintf(out, "Nyx Sovereign OS %v\n", h["version"])
	fmt.Fprintf(out, "  Domain:       %v\n", h["domain"])
	fmt.Fprintf(out, "  Enrolled:     %v\n", h["enrolled"])
	fmt.Fprintf(out, "  Uptime:       %vs\n", h["uptimeSec"])
	fmt.Fprintf(out, "  Memory:       alloc=%.2f MB  sys=%.2f MB\n", asFloat(h["allocMB"]), asFloat(h["sysMB"]))
	fmt.Fprintf(out, "  Signer KeyID: %v\n", h["signerKeyId"])
	if pq, ok := h["pqSuite"].(map[string]any); ok {
		fmt.Fprintf(out, "  PQ Crypto:    %v | KEM=%v | Sig=%v | Hash=%v\n", pq["standard"], pq["kem"], pq["signature"], pq["hashAndAudit"])
	}
	if sb, ok := h["sandbox"].(map[string]any); ok {
		fmt.Fprintf(out, "  Sandbox:      available=%v offlineCapable=%v root=%v\n", sb["available"], sb["offlineCapable"], sb["root"])
		if note, ok := sb["note"]; ok && note != "" {
			fmt.Fprintf(out, "  Sandbox Note: %v\n", note)
		}
	}
	if audit != nil {
		fmt.Fprintf(out, "  Audit Chain:  ok=%v verifiedCount=%v (%v)\n", audit["ok"], audit["verifiedCount"], audit["algorithm"])
	}
	return nil
}

func cmdLink(c *apiClient, out io.Writer) error {
	var resp struct {
		URL       string `json:"url"`
		ExpiresAt int64  `json:"expiresAt"`
	}
	if err := c.doJSON(http.MethodPost, "/api/v1/admin/link", nil, &resp); err != nil {
		return err
	}
	exp := time.UnixMilli(resp.ExpiresAt).UTC().Format(time.RFC3339)
	fmt.Fprintf(out, "Private first-owner setup link (valid 10m until %s):\n%s\n", exp, resp.URL)
	return nil
}

func cmdVault(c *apiClient, args []string, stdin io.Reader, out io.Writer) error {
	if len(args) == 0 {
		return errors.New("usage: nyx vault <list|set|delete>")
	}
	switch args[0] {
	case "list":
		var resp struct {
			Keys []string `json:"keys"`
		}
		if err := c.doJSON(http.MethodGet, "/api/v1/vault/keys", nil, &resp); err != nil {
			return err
		}
		if len(resp.Keys) == 0 {
			fmt.Fprintln(out, "(vault empty)")
			return nil
		}
		for _, k := range resp.Keys {
			fmt.Fprintln(out, k)
		}
		return nil
	case "set":
		// Strictly forbid secrets in argv (visible in ps / /proc/*/cmdline)!
		if len(args) < 3 {
			return errors.New("usage: printf 'secret' | nyx vault set <KEY> --stdin (raw argv secrets are forbidden)")
		}
		key := strings.TrimSpace(args[1])
		if key == "" || strings.HasPrefix(key, "-") {
			return errors.New("invalid vault key name")
		}
		if len(args) != 3 || args[2] != "--stdin" {
			return errors.New("refusing raw secret on command line: pass secret via stdin using `nyx vault set <KEY> --stdin`")
		}
		raw, err := io.ReadAll(io.LimitReader(stdin, 256*1024))
		if err != nil {
			return err
		}
		val := strings.TrimRight(string(raw), "\r\n")
		if val == "" {
			return errors.New("empty secret on stdin")
		}
		if err := c.doJSON(http.MethodPost, "/api/v1/vault/set", map[string]string{"key": key, "value": val}, nil); err != nil {
			return err
		}
		fmt.Fprintf(out, "Stored %s in Vault v4-PQ (AES-256-GCM + HKDF-SHA3-512)\n", key)
		return nil
	case "delete":
		if len(args) != 2 {
			return errors.New("usage: nyx vault delete <KEY>")
		}
		if err := c.doJSON(http.MethodDelete, "/api/v1/vault/"+url.PathEscape(args[1]), nil, nil); err != nil {
			return err
		}
		fmt.Fprintf(out, "Deleted %s from Vault v4-PQ\n", args[1])
		return nil
	default:
		return fmt.Errorf("unknown vault subcommand %q", args[0])
	}
}

func cmdBackup(c *apiClient, args []string, out io.Writer) error {
	fs := flag.NewFlagSet("backup", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	outPath := fs.String("out", fmt.Sprintf("nyx-backup-%s.nyxpqbak", time.Now().UTC().Format("20060102-150405")), "output path")
	if err := fs.Parse(args); err != nil {
		return err
	}
	payload, _ := json.Marshal(map[string]string{"mode": "ml-kem-1024"})
	data, err := c.doRaw(http.MethodPost, "/api/v1/backup/export", bytes.NewReader(payload), map[string]string{"Content-Type": "application/json"})
	if err != nil {
		return err
	}
	if err := os.WriteFile(*outPath, data, 0o600); err != nil {
		return err
	}
	fmt.Fprintf(out, "Wrote ML-KEM-1024 + ML-DSA-87 post-quantum backup: %s (%d bytes, mode 0600)\n", *outPath, len(data))
	return nil
}

func cmdRestore(c *apiClient, args []string, stdin io.Reader, out io.Writer) error {
	fs := flag.NewFlagSet("restore", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	passStdin := fs.Bool("passphrase-stdin", false, "read backup passphrase from stdin")
	allowForeign := fs.Bool("allow-foreign-identity", false, "allow restoring an archive signed by a different node identity")
	filePath := ""
	rest := args
	if len(rest) > 0 && !strings.HasPrefix(rest[0], "-") {
		filePath = rest[0]
		rest = rest[1:]
	}
	if err := fs.Parse(rest); err != nil {
		return err
	}
	if filePath == "" && fs.NArg() > 0 {
		filePath = fs.Arg(0)
	}
	if filePath == "" {
		return errors.New("usage: nyx restore <file.nyxpqbak> [--passphrase-stdin] [--allow-foreign-identity]")
	}
	raw, err := os.ReadFile(filePath)
	if err != nil {
		return err
	}
	hdrs := map[string]string{"Content-Type": "application/octet-stream"}
	if *passStdin {
		pRaw, err := io.ReadAll(io.LimitReader(stdin, 64*1024))
		if err != nil {
			return err
		}
		pass := strings.TrimRight(string(pRaw), "\r\n")
		if pass == "" {
			return errors.New("empty passphrase on stdin")
		}
		hdrs["X-Nyx-Passphrase-B64"] = base64.StdEncoding.EncodeToString([]byte(pass))
	}
	if *allowForeign {
		hdrs["X-Nyx-Allow-Foreign-Identity"] = "1"
	}
	respBytes, err := c.doRaw(http.MethodPost, "/api/v1/backup/restore", bytes.NewReader(raw), hdrs)
	if err != nil {
		return err
	}
	var resp struct {
		FilesVerified   int  `json:"filesVerified"`
		SessionsRevoked bool `json:"sessionsRevoked"`
	}
	_ = json.Unmarshal(respBytes, &resp)
	fmt.Fprintf(out, "Restored %d verified files; pre-restore device sessions revoked=%v\n", resp.FilesVerified, resp.SessionsRevoked)
	return nil
}

func cmdCairn(c *apiClient, args []string, out io.Writer) error {
	if len(args) == 0 {
		return errors.New("usage: nyx cairn <list|show|create|hint>")
	}
	switch args[0] {
	case "list":
		var resp struct {
			Projects []map[string]any `json:"projects"`
		}
		if err := c.doJSON(http.MethodGet, "/api/v1/cairn/projects", nil, &resp); err != nil {
			return err
		}
		if len(resp.Projects) == 0 {
			fmt.Fprintln(out, "(no Cairn projects)")
			return nil
		}
		for _, p := range resp.Projects {
			fmt.Fprintf(out, "%-16v [%-9v] facts=%v intents=%v hints=%v spent=$%.4f  %v\n",
				p["id"], p["status"], p["factCount"], p["intentCount"], p["hintCount"], asFloat(p["spentUsd"]), p["title"])
		}
		return nil
	case "show":
		if len(args) != 2 {
			return errors.New("usage: nyx cairn show <projectId>")
		}
		var proj map[string]any
		if err := c.doJSON(http.MethodGet, "/api/v1/cairn/projects/"+url.PathEscape(args[1]), nil, &proj); err != nil {
			return err
		}
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(proj)
	case "create":
		fs := flag.NewFlagSet("cairn create", flag.ContinueOnError)
		fs.SetOutput(io.Discard)
		title := fs.String("title", "", "project title")
		origin := fs.String("origin", "", "starting fact")
		goal := fs.String("goal", "", "objective")
		repo := fs.String("repo", "", "local repo path")
		budget := fs.Float64("budget", 0, "USD budget cap")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		var proj map[string]any
		err := c.doJSON(http.MethodPost, "/api/v1/cairn/projects", map[string]any{
			"title": *title, "origin": *origin, "goal": *goal, "repoPath": *repo, "budgetUsd": *budget,
		}, &proj)
		if err != nil {
			return err
		}
		fmt.Fprintf(out, "Created Cairn project %v (%v)\n", proj["id"], proj["title"])
		return nil
	case "hint":
		if len(args) < 3 {
			return errors.New("usage: nyx cairn hint <projectId> <hint text>")
		}
		text := strings.Join(args[2:], " ")
		if err := c.doJSON(http.MethodPost, "/api/v1/cairn/projects/"+url.PathEscape(args[1])+"/hint", map[string]string{"content": text}, nil); err != nil {
			return err
		}
		fmt.Fprintf(out, "Hint appended to %s\n", args[1])
		return nil
	default:
		return fmt.Errorf("unknown cairn subcommand %q", args[0])
	}
}

func cmdCoding(c *apiClient, args []string, out io.Writer) error {
	if len(args) == 0 {
		return errors.New("usage: nyx coding <list|diff|receipt>")
	}
	switch args[0] {
	case "list":
		var resp struct {
			Jobs []map[string]any `json:"jobs"`
		}
		if err := c.doJSON(http.MethodGet, "/api/v1/coding/jobs", nil, &resp); err != nil {
			return err
		}
		if len(resp.Jobs) == 0 {
			fmt.Fprintln(out, "(no coding jobs)")
			return nil
		}
		for _, j := range resp.Jobs {
			fmt.Fprintf(out, "%-18v [%-8v] cost=$%.4f  %v\n", j["id"], j["status"], asFloat(j["costUsd"]), j["title"])
		}
		return nil
	case "diff":
		if len(args) != 2 {
			return errors.New("usage: nyx coding diff <jobId>")
		}
		raw, err := c.doRaw(http.MethodGet, "/api/v1/coding/jobs/"+url.PathEscape(args[1])+"/patch", nil, nil)
		if err != nil {
			return err
		}
		_, err = out.Write(raw)
		return err
	case "receipt":
		if len(args) != 2 {
			return errors.New("usage: nyx coding receipt <jobId>")
		}
		raw, err := c.doRaw(http.MethodGet, "/api/v1/coding/jobs/"+url.PathEscape(args[1])+"/receipt", nil, nil)
		if err != nil {
			return err
		}
		_, err = out.Write(raw)
		return err
	case "apply":
		if len(args) != 2 {
			return errors.New("usage: nyx coding apply <jobId>")
		}
		var resp map[string]any
		if err := c.doJSON(http.MethodPost, "/api/v1/coding/jobs/"+url.PathEscape(args[1])+"/apply", nil, &resp); err != nil {
			return err
		}
		fmt.Fprintf(out, "Applied verified ML-DSA-87 patch for job %s cleanly.\n", args[1])
		return nil
	default:
		return fmt.Errorf("unknown coding subcommand %q", args[0])
	}
}

func cmdSafe(c *apiClient, args []string, out io.Writer) error {
	if len(args) == 0 || args[0] != "list" {
		return errors.New("usage: nyx safe list")
	}
	var resp struct {
		Items []map[string]any `json:"items"`
	}
	if err := c.doJSON(http.MethodGet, "/api/v1/safe/items", nil, &resp); err != nil {
		return err
	}
	if len(resp.Items) == 0 {
		fmt.Fprintln(out, "(personal safe empty)")
		return nil
	}
	for _, it := range resp.Items {
		fmt.Fprintf(out, "%-16v [%-7v] %v\n", it["id"], it["kind"], it["label"])
	}
	return nil
}

func cmdDrive(c *apiClient, args []string, out io.Writer) error {
	if len(args) == 0 {
		return errors.New("usage: nyx drive <list [path] | token [label]>")
	}
	switch args[0] {
	case "list":
		p := "/"
		if len(args) >= 2 {
			p = args[1]
		}
		var resp struct {
			AIAccess string           `json:"aiAccess"`
			Items    []map[string]any `json:"items"`
		}
		if err := c.doJSON(http.MethodGet, "/api/v1/drive/list?path="+url.QueryEscape(p), nil, &resp); err != nil {
			return err
		}
		fmt.Fprintf(out, "Path: %s (aiAccess=%s)\n", p, resp.AIAccess)
		for _, it := range resp.Items {
			kind := "FILE"
			if b, ok := it["isDir"].(bool); ok && b {
				kind = "DIR "
			}
			fmt.Fprintf(out, "  %s  %-28v  ai=%-10v  size=%.0f\n", kind, it["name"], it["aiAccess"], asFloat(it["sizeBytes"]))
		}
		return nil
	case "token":
		lbl := "CLI WebDAV Mount"
		if len(args) >= 2 {
			lbl = strings.Join(args[1:], " ")
		}
		var resp struct {
			ID       string `json:"id"`
			Username string `json:"username"`
			Token    string `json:"token"`
			Endpoint string `json:"endpoint"`
		}
		if err := c.doJSON(http.MethodPost, "/api/v1/drive/webdav-tokens", map[string]string{"label": lbl}, &resp); err != nil {
			return err
		}
		fmt.Fprintf(out, "WebDAV Mount Credentials (shown once!):\n  Endpoint: %s\n  Username: %s\n  Token:    %s\n", resp.Endpoint, resp.Username, resp.Token)
		return nil
	default:
		return fmt.Errorf("unknown drive subcommand %q", args[0])
	}
}

func cmdAudit(c *apiClient, args []string, out io.Writer) error {
	if len(args) == 0 || args[0] != "verify" {
		return errors.New("usage: nyx audit verify")
	}
	var resp map[string]any
	if err := c.doJSON(http.MethodPost, "/api/v1/security/audit/verify", nil, &resp); err != nil {
		return err
	}
	fmt.Fprintf(out, "Audit chain verified: ok=%v entries=%v algorithm=%v\n", resp["ok"], resp["verifiedCount"], resp["algorithm"])
	return nil
}

func cmdModels(c *apiClient, args []string, out io.Writer) error {
	if len(args) == 0 || args[0] == "discover" {
		prov := ""
		if len(args) >= 2 {
			prov = args[1]
		}
		var resp map[string]any
		if err := c.doJSON(http.MethodPost, "/api/v1/models/discover", map[string]string{"providerId": prov}, &resp); err != nil {
			return err
		}
		raw, _ := json.MarshalIndent(resp, "", "  ")
		fmt.Fprintln(out, string(raw))
		return nil
	}
	return errors.New("usage: nyx models discover [PROVIDER_ID]")
}

func cmdBrowser(c *apiClient, args []string, out io.Writer) error {
	if len(args) == 0 {
		return errors.New("usage: nyx browser <status|profiles|profile|open|act|batch|extract|tabs|screenshot|stop>")
	}
	switch args[0] {
	case "status":
		var st map[string]any
		if err := c.doJSON(http.MethodGet, "/api/v1/browser/status", nil, &st); err != nil {
			return err
		}
		if len(args) >= 2 && args[1] == "--json" {
			raw, _ := json.MarshalIndent(st, "", "  ")
			fmt.Fprintln(out, string(raw))
			return nil
		}
		fmt.Fprintf(out, "Browser: available=%v running=%v kernel=%v display=%v sandbox=%v takeover=%v url=%v title=%v\n",
			st["available"], st["running"], st["kernelKind"], st["displayMode"], st["sandboxMode"], st["takeoverRequired"], st["url"], st["title"])
		return nil
	case "profiles":
		var resp map[string]any
		if err := c.doJSON(http.MethodGet, "/api/v1/browser/profiles", nil, &resp); err != nil {
			return err
		}
		raw, _ := json.MarshalIndent(resp, "", "  ")
		fmt.Fprintln(out, string(raw))
		return nil
	case "profile":
		if len(args) < 2 {
			return errors.New("usage: nyx browser profile <create|switch|rotate|reset|delete> <ID> [--platform windows|macos|linux] [--brand Chrome|Edge] [--timezone TZ]")
		}
		sub := args[1]
		fs := flag.NewFlagSet("browser profile", flag.ContinueOnError)
		plat := fs.String("platform", "windows", "OS platform")
		brand := fs.String("brand", "Chrome", "Browser brand")
		tz := fs.String("timezone", "America/New_York", "IANA timezone")
		loc := fs.String("locale", "en-US", "Browser locale")
		name := fs.String("name", "", "Profile label")
		id := ""
		rest := args[2:]
		if len(rest) > 0 && !strings.HasPrefix(rest[0], "-") {
			id = rest[0]
			rest = rest[1:]
		}
		_ = fs.Parse(rest)
		actMap := map[string]string{"create": "save", "save": "save", "switch": "switch", "use": "switch", "rotate": "rotate_seed", "reset": "reset_storage", "delete": "delete"}
		act := actMap[sub]
		if act == "" {
			return fmt.Errorf("unknown browser profile action %q", sub)
		}
		body := map[string]any{
			"action":    act,
			"profileId": id,
			"profile": map[string]any{
				"id": id, "name": *name, "platform": *plat, "brand": *brand,
				"timezone": *tz, "locale": *loc, "autoGeoAlign": true,
			},
		}
		var resp map[string]any
		if err := c.doJSON(http.MethodPost, "/api/v1/browser/profiles", body, &resp); err != nil {
			return err
		}
		raw, _ := json.MarshalIndent(resp, "", "  ")
		fmt.Fprintln(out, string(raw))
		return nil
	case "open":
		if len(args) < 2 {
			return errors.New("usage: nyx browser open <URL> [--profile ID] [--markdown]")
		}
		targetURL := args[1]
		fs := flag.NewFlagSet("browser open", flag.ContinueOnError)
		prof := fs.String("profile", "", "Fingerprint profile ID")
		md := fs.Bool("markdown", false, "Extract semantic Markdown")
		_ = fs.Parse(args[2:])
		var st map[string]any
		if err := c.doJSON(http.MethodPost, "/api/v1/browser/navigate", map[string]any{
			"url": targetURL, "profileId": *prof, "extractMarkdown": *md,
		}, &st); err != nil {
			return err
		}
		raw, _ := json.MarshalIndent(st, "", "  ")
		fmt.Fprintln(out, string(raw))
		return nil
	case "act":
		if len(args) < 2 {
			return errors.New("usage: nyx browser act '<JSON ActionRequest>'")
		}
		var body map[string]any
		if err := json.Unmarshal([]byte(args[1]), &body); err != nil {
			return fmt.Errorf("invalid action JSON: %w", err)
		}
		var st map[string]any
		if err := c.doJSON(http.MethodPost, "/api/v1/browser/act", body, &st); err != nil {
			return err
		}
		raw, _ := json.MarshalIndent(st, "", "  ")
		fmt.Fprintln(out, string(raw))
		return nil
	case "batch":
		if len(args) < 2 {
			return errors.New("usage: nyx browser batch '<JSON steps array>'")
		}
		var steps []map[string]any
		if err := json.Unmarshal([]byte(args[1]), &steps); err != nil {
			return fmt.Errorf("invalid batch steps JSON: %w", err)
		}
		var res map[string]any
		if err := c.doJSON(http.MethodPost, "/api/v1/browser/batch", map[string]any{"steps": steps}, &res); err != nil {
			return err
		}
		raw, _ := json.MarshalIndent(res, "", "  ")
		fmt.Fprintln(out, string(raw))
		return nil
	case "extract":
		mode := "markdown"
		if len(args) >= 2 && !strings.HasPrefix(args[1], "-") {
			mode = args[1]
		}
		fs := flag.NewFlagSet("browser extract", flag.ContinueOnError)
		sel := fs.String("selector", "", "Optional CSS selector")
		if len(args) >= 2 && !strings.HasPrefix(args[1], "-") {
			_ = fs.Parse(args[2:])
		} else {
			_ = fs.Parse(args[1:])
		}
		var res map[string]any
		if err := c.doJSON(http.MethodPost, "/api/v1/browser/extract", map[string]string{"mode": mode, "selector": *sel}, &res); err != nil {
			return err
		}
		raw, _ := json.MarshalIndent(res, "", "  ")
		fmt.Fprintln(out, string(raw))
		return nil
	case "tabs":
		sub := "list"
		if len(args) >= 2 {
			sub = args[1]
		}
		var resp map[string]any
		if sub == "list" {
			if err := c.doJSON(http.MethodGet, "/api/v1/browser/tabs", nil, &resp); err != nil {
				return err
			}
		} else {
			argVal := ""
			if len(args) >= 3 {
				argVal = args[2]
			}
			body := map[string]string{"action": sub}
			if sub == "new" {
				body["url"] = argVal
			} else {
				body["tabId"] = argVal
			}
			if err := c.doJSON(http.MethodPost, "/api/v1/browser/tabs", body, &resp); err != nil {
				return err
			}
		}
		raw, _ := json.MarshalIndent(resp, "", "  ")
		fmt.Fprintln(out, string(raw))
		return nil
	case "screenshot":
		fs := flag.NewFlagSet("browser screenshot", flag.ContinueOnError)
		annotated := fs.Bool("annotated", false, "Include Set-of-Marks [#ref] visual overlays")
		outFile := fs.String("out", "nyx-browser.jpg", "Output JPEG path")
		_ = fs.Parse(args[1:])
		ep := "/api/v1/browser/screenshot"
		if *annotated {
			ep += "?annotated=1"
		}
		data, err := c.doRaw(http.MethodGet, ep, nil, nil)
		if err != nil {
			return err
		}
		if err := os.WriteFile(*outFile, data, 0o600); err != nil {
			return err
		}
		fmt.Fprintf(out, "Saved %d bytes to %s (annotated=%v)\n", len(data), *outFile, *annotated)
		return nil
	case "stop":
		if err := c.doJSON(http.MethodPost, "/api/v1/browser/stop", nil, nil); err != nil {
			return err
		}
		fmt.Fprintln(out, "Isolated browser stopped; RAM & Xvfb reclaimed.")
		return nil
	default:
		return fmt.Errorf("unknown browser subcommand %q", args[0])
	}
}

func cmdSkydive(c *apiClient, args []string, out io.Writer) error {
	if len(args) == 0 {
		return errors.New("usage: nyx skydive <list | pair [LABEL] | stop <DEVICE_ID>>")
	}
	switch args[0] {
	case "list":
		var resp struct {
			Devices []map[string]any `json:"devices"`
		}
		if err := c.doJSON(http.MethodGet, "/api/v1/skydive/devices", nil, &resp); err != nil {
			return err
		}
		if len(resp.Devices) == 0 {
			fmt.Fprintln(out, "(no paired Skydive desktops)")
			return nil
		}
		for _, d := range resp.Devices {
			fmt.Fprintf(out, "%-16v [%-12v] armed=%-5v suspended=%-5v  %v\n",
				d["id"], d["platform"], d["armed"], d["suspended"], d["name"])
		}
		return nil
	case "pair":
		lbl := "Linux Desktop"
		if len(args) >= 2 {
			lbl = strings.Join(args[1:], " ")
		}
		var resp struct {
			Code      string `json:"code"`
			Label     string `json:"label"`
			ExpiresAt int64  `json:"expiresAt"`
		}
		if err := c.doJSON(http.MethodPost, "/api/v1/skydive/pair", map[string]string{"label": lbl}, &resp); err != nil {
			return err
		}
		fmt.Fprintf(out, "Skydive 6-digit pairing code for %s (valid 5m): %s\n", resp.Label, resp.Code)
		return nil
	case "stop":
		if len(args) < 2 {
			return errors.New("usage: nyx skydive stop <DEVICE_ID>")
		}
		if err := c.doJSON(http.MethodPost, "/api/v1/skydive/devices/"+url.PathEscape(args[1])+"/stop", nil, nil); err != nil {
			return err
		}
		fmt.Fprintf(out, "Skydive emergency stop applied to %s\n", args[1])
		return nil
	default:
		return fmt.Errorf("unknown skydive subcommand %q", args[0])
	}
}

func cmdPulse(c *apiClient, args []string, out io.Writer) error {
	if len(args) == 0 {
		return errors.New("usage: nyx pulse <list | run <SCHEDULE_ID>>")
	}
	switch args[0] {
	case "list":
		var resp struct {
			Schedules []map[string]any `json:"schedules"`
			Goals     []map[string]any `json:"goals"`
		}
		if err := c.doJSON(http.MethodGet, "/api/v1/pulse", nil, &resp); err != nil {
			return err
		}
		fmt.Fprintf(out, "Schedules (%d):\n", len(resp.Schedules))
		for _, s := range resp.Schedules {
			fmt.Fprintf(out, "  %-14v [%-12v] enabled=%-5v %v\n", s["id"], s["lastStatus"], s["enabled"], s["title"])
		}
		fmt.Fprintf(out, "Goals (%d):\n", len(resp.Goals))
		for _, g := range resp.Goals {
			fmt.Fprintf(out, "  %-14v [%-12v] waves=%.0f/%.0f $%.4f %v\n",
				g["id"], g["status"], asFloat(g["completedWaves"]), asFloat(g["maxWaves"]), asFloat(g["spentUsd"]), g["title"])
		}
		return nil
	case "run":
		if len(args) < 2 {
			return errors.New("usage: nyx pulse run <SCHEDULE_ID>")
		}
		if err := c.doJSON(http.MethodPost, "/api/v1/pulse/schedules/"+url.PathEscape(args[1])+"/run", nil, nil); err != nil {
			return err
		}
		fmt.Fprintf(out, "Triggered Pulse schedule %s\n", args[1])
		return nil
	default:
		return fmt.Errorf("unknown pulse subcommand %q", args[0])
	}
}

func cmdMemory(c *apiClient, args []string, out io.Writer) error {
	if len(args) == 0 {
		return errors.New("usage: nyx memory <list | revisions [DOC_ID] | rollback <REV_ID>>")
	}
	switch args[0] {
	case "list":
		var resp struct {
			Items []map[string]any `json:"items"`
		}
		if err := c.doJSON(http.MethodGet, "/api/v1/memory", nil, &resp); err != nil {
			return err
		}
		for _, it := range resp.Items {
			fmt.Fprintf(out, "%-16v [%-8v] %v\n", it["id"], it["scope"], it["title"])
		}
		return nil
	case "revisions":
		q := ""
		if len(args) >= 2 {
			q = "?docId=" + url.QueryEscape(args[1])
		}
		var resp struct {
			Revisions []map[string]any `json:"revisions"`
		}
		if err := c.doJSON(http.MethodGet, "/api/v1/memory/revisions"+q, nil, &resp); err != nil {
			return err
		}
		for _, r := range resp.Revisions {
			fmt.Fprintf(out, "%-16v doc=%-16v action=%-8v actor=%v\n", r["revId"], r["docId"], r["action"], r["actor"])
		}
		return nil
	case "rollback":
		if len(args) < 2 {
			return errors.New("usage: nyx memory rollback <REV_ID>")
		}
		var resp map[string]any
		if err := c.doJSON(http.MethodPost, "/api/v1/memory/rollback", map[string]string{"revId": args[1]}, &resp); err != nil {
			return err
		}
		fmt.Fprintf(out, "Memory rolled back from %s (ok=%v)\n", args[1], resp["ok"])
		return nil
	default:
		return fmt.Errorf("unknown memory subcommand %q", args[0])
	}
}

func cmdPlan(c *apiClient, args []string, out io.Writer) error {
	if len(args) == 0 {
		return errors.New("usage: nyx plan <list | install|update|discover|login|status|code|logout <vendor> [...]")
	}
	switch args[0] {
	case "list":
		var resp struct {
			Plans []map[string]any `json:"plans"`
		}
		if err := c.doJSON(http.MethodGet, "/api/v1/plans", nil, &resp); err != nil {
			return err
		}
		for _, p := range resp.Plans {
			fmt.Fprintf(out, "%-12v installed=%-5v signedIn=%-5v route=%-32v %v\n",
				p["id"], p["installed"], p["signedIn"], p["defaultRoute"], p["planName"])
		}
		return nil
	case "install":
		if len(args) < 2 {
			return errors.New("usage: nyx plan install <cc|codex|grokbuild|antigravity>")
		}
		vendor := strings.ToLower(strings.TrimSpace(args[1]))
		longClient := newClient(c.socketPath)
		longClient.http.Timeout = 6 * time.Minute
		var resp struct {
			OK   bool           `json:"ok"`
			Plan map[string]any `json:"plan"`
		}
		if err := longClient.doJSON(http.MethodPost, "/api/v1/plans/"+url.PathEscape(vendor)+"/install", nil, &resp); err != nil {
			return err
		}
		fmt.Fprintf(out, "Installed %s CLI (%v): %v\n", vendor, resp.Plan["binary"], resp.Plan["binaryPath"])
		return nil
	case "update":
		if len(args) < 2 {
			return errors.New("usage: nyx plan update <cc|codex|grokbuild|antigravity>")
		}
		vendor := strings.ToLower(strings.TrimSpace(args[1]))
		longClient := newClient(c.socketPath)
		longClient.http.Timeout = 6 * time.Minute
		var resp struct {
			OK   bool           `json:"ok"`
			Plan map[string]any `json:"plan"`
		}
		if err := longClient.doJSON(http.MethodPost, "/api/v1/plans/"+url.PathEscape(vendor)+"/update", nil, &resp); err != nil {
			return err
		}
		fmt.Fprintf(out, "Updated %s CLI (version=%v)\n", vendor, resp.Plan["cliVersion"])
		return nil
	case "discover":
		if len(args) < 2 {
			return errors.New("usage: nyx plan discover <cc|codex|grokbuild|antigravity>")
		}
		vendor := strings.ToLower(strings.TrimSpace(args[1]))
		var resp struct {
			OK   bool           `json:"ok"`
			Plan map[string]any `json:"plan"`
		}
		if err := c.doJSON(http.MethodPost, "/api/v1/plans/"+url.PathEscape(vendor)+"/discover", nil, &resp); err != nil {
			return err
		}
		raw, _ := json.MarshalIndent(resp.Plan, "", "  ")
		fmt.Fprintln(out, string(raw))
		return nil
	case "login":
		if len(args) < 2 {
			return errors.New("usage: nyx plan login <cc|codex|grokbuild|antigravity>")
		}
		vendor := strings.ToLower(strings.TrimSpace(args[1]))
		var si map[string]any
		if err := c.doJSON(http.MethodPost, "/api/v1/plans/"+url.PathEscape(vendor)+"/signin/start", nil, &si); err != nil {
			return err
		}
		// Briefly poll for official OAuth URL / device code printed on startup.
		for i := 0; i < 8; i++ {
			if s, _ := si["url"].(string); s != "" {
				break
			}
			if s, _ := si["state"].(string); s != "running" {
				break
			}
			time.Sleep(400 * time.Millisecond)
			_ = c.doJSON(http.MethodGet, "/api/v1/plans/"+url.PathEscape(vendor)+"/signin/status", nil, &si)
		}
		printSignInState(out, vendor, si)
		return nil
	case "status":
		if len(args) < 2 {
			return errors.New("usage: nyx plan status <cc|codex|grokbuild|antigravity>")
		}
		vendor := strings.ToLower(strings.TrimSpace(args[1]))
		var si map[string]any
		if err := c.doJSON(http.MethodGet, "/api/v1/plans/"+url.PathEscape(vendor)+"/signin/status", nil, &si); err != nil {
			return err
		}
		printSignInState(out, vendor, si)
		return nil
	case "code":
		if len(args) < 3 {
			return errors.New("usage: nyx plan code <vendor> <verification-code-or-callback-url>")
		}
		vendor := strings.ToLower(strings.TrimSpace(args[1]))
		val := strings.Join(args[2:], " ")
		var si map[string]any
		if err := c.doJSON(http.MethodPost, "/api/v1/plans/"+url.PathEscape(vendor)+"/signin/input", map[string]string{"input": val}, &si); err != nil {
			return err
		}
		fmt.Fprintf(out, "Delivered sign-in code to %s (state=%v)\n", vendor, si["state"])
		return nil
	case "logout":
		if len(args) < 2 {
			return errors.New("usage: nyx plan logout <cc|codex|grokbuild|antigravity>")
		}
		vendor := strings.ToLower(strings.TrimSpace(args[1]))
		if err := c.doJSON(http.MethodPost, "/api/v1/plans/"+url.PathEscape(vendor)+"/signout", nil, nil); err != nil {
			return err
		}
		fmt.Fprintf(out, "Signed out %s and wiped isolated plan credentials.\n", vendor)
		return nil
	default:
		return fmt.Errorf("unknown plan subcommand %q", args[0])
	}
}

func printSignInState(out io.Writer, vendor string, si map[string]any) {
	fmt.Fprintf(out, "Code Plan Sign-In (%s): state=%v\n", vendor, si["state"])
	if u, _ := si["url"].(string); u != "" {
		fmt.Fprintf(out, "  Official Auth URL: %s\n", u)
	}
	if code, _ := si["deviceCode"].(string); code != "" {
		fmt.Fprintf(out, "  Device Code:       %s\n", code)
	}
	if errMsg, _ := si["error"].(string); errMsg != "" {
		fmt.Fprintf(out, "  Error:             %s\n", errMsg)
	}
	if txt, _ := si["output"].(string); strings.TrimSpace(txt) != "" {
		lines := strings.Split(strings.TrimSpace(txt), "\n")
		if len(lines) > 6 {
			lines = lines[len(lines)-6:]
		}
		fmt.Fprintf(out, "  Recent Output:\n    %s\n", strings.Join(lines, "\n    "))
	}
}

func cmdProxy(c *apiClient, args []string, stdin io.Reader, out io.Writer) error {
	if len(args) == 0 {
		return errors.New("usage: nyx proxy <status | set --host H --port P [...] | test | off>")
	}
	switch args[0] {
	case "status":
		var resp struct {
			Policy           map[string]any `json:"policy"`
			SmartProxyActive bool           `json:"smartProxyActive"`
		}
		if err := c.doJSON(http.MethodGet, "/api/v1/egress/outbound-policy", nil, &resp); err != nil {
			return err
		}
		p := resp.Policy
		fmt.Fprintf(out, "Kokoro Smart Outbound Proxy:\n")
		fmt.Fprintf(out, "  Enabled:      %v (smartRouter=%v, blockUdp=%v)\n", p["enabled"], resp.SmartProxyActive, p["blockUdp"])
		fmt.Fprintf(out, "  Mode:         %v\n", p["mode"])
		fmt.Fprintf(out, "  Upstream:     %v://%v:%v (user=%v passwordSet=%v)\n", p["protocol"], p["host"], p["port"], p["username"], p["passwordSet"])
		fmt.Fprintf(out, "  Presets:      %v\n", p["presets"])
		if cd, ok := p["customDomains"]; ok {
			fmt.Fprintf(out, "  Custom:       %v\n", cd)
		}
		if bd, ok := p["bypassDomains"]; ok {
			fmt.Fprintf(out, "  Bypass:       %v\n", bd)
		}
		return nil
	case "set":
		for _, a := range args[1:] {
			if a == "--password" || strings.HasPrefix(a, "--password=") || a == "-password" || strings.HasPrefix(a, "-password=") {
				return errors.New("refusing raw proxy password on command line: pass via stdin using `--password-stdin`")
			}
		}
		fs := flag.NewFlagSet("proxy set", flag.ContinueOnError)
		fs.SetOutput(io.Discard)
		proto := fs.String("protocol", "socks5", "socks5 | http | https")
		host := fs.String("host", "", "upstream proxy host or IP")
		port := fs.Int("port", 0, "upstream proxy port")
		user := fs.String("user", "", "upstream proxy username")
		passStdin := fs.Bool("password-stdin", false, "read upstream proxy password from stdin")
		clearPass := fs.Bool("clear-password", false, "clear stored proxy password from Vault")
		mode := fs.String("mode", "selective", "selective | all")
		presetsStr := fs.String("presets", "preset:ai,preset:high-risk", "comma-separated presets")
		domainsStr := fs.String("domains", "", "comma-separated custom domains")
		bypassStr := fs.String("bypass", "", "comma-separated bypass domains")
		blockUDP := fs.Bool("block-udp", true, "block UDP/QUIC to prevent IP leaks")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		if strings.TrimSpace(*host) == "" || *port <= 0 {
			return errors.New("usage: nyx proxy set --host <IP/HOST> --port <PORT> [--protocol socks5|http|https] [--user USER] [--password-stdin]")
		}
		password := ""
		if *passStdin {
			raw, err := io.ReadAll(io.LimitReader(stdin, 64*1024))
			if err != nil {
				return err
			}
			password = strings.TrimRight(string(raw), "\r\n")
		}
		splitCSV := func(s string) []string {
			if strings.TrimSpace(s) == "" {
				return []string{}
			}
			parts := strings.Split(s, ",")
			outList := make([]string, 0, len(parts))
			for _, part := range parts {
				if v := strings.TrimSpace(part); v != "" {
					outList = append(outList, v)
				}
			}
			return outList
		}
		payload := map[string]any{
			"enabled":       true,
			"mode":          *mode,
			"protocol":      *proto,
			"host":          strings.TrimSpace(*host),
			"port":          *port,
			"username":      strings.TrimSpace(*user),
			"password":      password,
			"clearPassword": *clearPass,
			"presets":       splitCSV(*presetsStr),
			"customDomains": splitCSV(*domainsStr),
			"bypassDomains": splitCSV(*bypassStr),
			"blockUdp":      *blockUDP,
		}
		var resp struct {
			OK     bool           `json:"ok"`
			Policy map[string]any `json:"policy"`
		}
		if err := c.doJSON(http.MethodPost, "/api/v1/egress/outbound-policy", payload, &resp); err != nil {
			return err
		}
		fmt.Fprintf(out, "Saved & enabled Kokoro smart outbound proxy: %v://%v:%v (mode=%v, passwordSet=%v)\n",
			resp.Policy["protocol"], resp.Policy["host"], resp.Policy["port"], resp.Policy["mode"], resp.Policy["passwordSet"])
		return nil
	case "test":
		var res struct {
			OK        bool   `json:"ok"`
			IP        string `json:"ip"`
			Country   string `json:"country"`
			City      string `json:"city"`
			Org       string `json:"org"`
			LatencyMs int64  `json:"latencyMs"`
			Error     string `json:"error"`
		}
		if err := c.doJSON(http.MethodPost, "/api/v1/egress/outbound-policy/test", nil, &res); err != nil {
			return err
		}
		if !res.OK {
			return fmt.Errorf("proxy test failed (%dms): %s", res.LatencyMs, res.Error)
		}
		fmt.Fprintf(out, "Proxy Exit Verified (%dms): IP=%s  Location=%s, %s  Org=%s\n",
			res.LatencyMs, res.IP, res.City, res.Country, res.Org)
		return nil
	case "off":
		var cur struct {
			Policy map[string]any `json:"policy"`
		}
		if err := c.doJSON(http.MethodGet, "/api/v1/egress/outbound-policy", nil, &cur); err != nil {
			return err
		}
		cur.Policy["enabled"] = false
		if err := c.doJSON(http.MethodPost, "/api/v1/egress/outbound-policy", cur.Policy, nil); err != nil {
			return err
		}
		fmt.Fprintln(out, "Kokoro smart outbound proxy disabled (saved settings preserved).")
		return nil
	default:
		return fmt.Errorf("unknown proxy subcommand %q", args[0])
	}
}

func asFloat(v any) float64 {
	if f, ok := v.(float64); ok {
		return f
	}
	return 0
}

func main() {
	if err := runCLI(os.Args[1:], os.Stdin, os.Stdout, os.Stderr); err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
}
