package main

import (
	"bufio"
	"crypto/mlkem"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const minPassphrase = 12

// openStream sends a request without a time limit and hands back the response body. Backups can be many
// gigabytes, so neither direction is held in memory.
func (c *apiClient) openStream(method, path string, body io.Reader, size int64, headers map[string]string) (*http.Response, error) {
	req, err := http.NewRequest(method, "http://nyx-admin"+path, body)
	if err != nil {
		return nil, err
	}
	if size >= 0 {
		req.ContentLength = size
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	client := &http.Client{Transport: c.http.Transport}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("cannot reach nyxd via %s: %w", c.socketPath, err)
	}
	if resp.StatusCode < 400 {
		return resp, nil
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	var errObj struct {
		Error string `json:"error"`
	}
	if json.Unmarshal(data, &errObj) == nil && errObj.Error != "" {
		return nil, fmt.Errorf("HTTP %d: %s", resp.StatusCode, errObj.Error)
	}
	return nil, fmt.Errorf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(data)))
}

// readPassphrase takes the passphrase from stdin (--passphrase-stdin) or asks on the terminal without echo.
// It is never accepted as an argument, where other users of the machine could read it.
func readPassphrase(fromStdin, confirm bool, stdin io.Reader, out io.Writer) (string, error) {
	if fromStdin {
		raw, err := io.ReadAll(io.LimitReader(stdin, 64*1024))
		if err != nil {
			return "", err
		}
		pass := strings.TrimRight(string(raw), "\r\n")
		if pass == "" {
			return "", errors.New("empty passphrase on stdin")
		}
		return pass, nil
	}
	f, ok := stdin.(*os.File)
	if ok {
		st, err := f.Stat()
		ok = err == nil && st.Mode()&os.ModeCharDevice != 0
	}
	if !ok {
		return "", errors.New("no terminal to ask for the passphrase; pipe it in with --passphrase-stdin")
	}
	stty := func(arg string) error {
		cmd := exec.Command("stty", arg)
		cmd.Stdin = f
		return cmd.Run()
	}
	if err := stty("-echo"); err != nil {
		return "", errors.New("cannot switch off terminal echo; pipe the passphrase in with --passphrase-stdin")
	}
	defer func() { _ = stty("echo") }()
	rd := bufio.NewReader(f)
	ask := func(prompt string) (string, error) {
		fmt.Fprint(out, prompt)
		line, err := rd.ReadString('\n')
		fmt.Fprintln(out)
		return strings.TrimRight(line, "\r\n"), err
	}
	pass, err := ask("Recovery passphrase: ")
	if err != nil {
		return "", err
	}
	if confirm {
		again, err := ask("Repeat it: ")
		if err != nil {
			return "", err
		}
		if again != pass {
			return "", errors.New("the two passphrases differ")
		}
	}
	return pass, nil
}

func loadRecoveryKey(path string) (*mlkem.DecapsulationKey1024, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	seed, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(raw)))
	if err != nil {
		return nil, fmt.Errorf("%s is not a Nyx recovery key", path)
	}
	dk, err := mlkem.NewDecapsulationKey1024(seed)
	if err != nil {
		return nil, fmt.Errorf("%s is not a Nyx recovery key", path)
	}
	return dk, nil
}

func cmdRecoveryKey(args []string, out io.Writer) error {
	fs := flag.NewFlagSet("recovery-key", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	outPath := fs.String("out", "", "where to write the key")
	usage := errors.New("usage: nyx recovery-key new --out <FILE>")
	if len(args) == 0 || args[0] != "new" {
		return usage
	}
	if err := fs.Parse(args[1:]); err != nil || *outPath == "" {
		return usage
	}
	dk, err := mlkem.GenerateKey1024()
	if err != nil {
		return err
	}
	f, err := os.OpenFile(*outPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, err = f.WriteString(base64.StdEncoding.EncodeToString(dk.Bytes()) + "\n")
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		_ = os.Remove(*outPath)
		return err
	}
	fmt.Fprintf(out, "Recovery key written to %s (mode 0600).\nMove it off this server now: backups made with it can only be opened with this file.\n", *outPath)
	return nil
}

func cmdBackup(c *apiClient, args []string, stdin io.Reader, out io.Writer) error {
	fs := flag.NewFlagSet("backup", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	outPath := fs.String("out", fmt.Sprintf("nyx-backup-%s.nyxpqbak", time.Now().UTC().Format("20060102-150405")), "output path")
	passStdin := fs.Bool("passphrase-stdin", false, "read the recovery passphrase from stdin")
	kemFile := fs.String("kem-key-file", "", "encrypt to an offline ML-KEM-1024 recovery key instead of a passphrase")
	if err := fs.Parse(args); err != nil {
		return err
	}
	body := map[string]any{}
	how := "the recovery passphrase"
	if *kemFile != "" {
		dk, err := loadRecoveryKey(*kemFile)
		if err != nil {
			return err
		}
		body["mode"] = "ml-kem-1024"
		body["kemPublicKeyB64"] = base64.StdEncoding.EncodeToString(dk.EncapsulationKey().Bytes())
		how = "the recovery key file"
	} else {
		pass, err := readPassphrase(*passStdin, true, stdin, out)
		if err != nil {
			return err
		}
		if len(pass) < minPassphrase {
			return fmt.Errorf("the passphrase needs at least %d characters", minPassphrase)
		}
		body["mode"] = "scrypt-pq"
		body["passphrase"] = pass
	}
	payload, err := json.Marshal(body)
	if err != nil {
		return err
	}
	resp, err := c.openStream(http.MethodPost, "/api/v1/backup/export", strings.NewReader(string(payload)), -1, map[string]string{"Content-Type": "application/json"})
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	// The final name only ever holds a complete archive.
	tmp, err := os.CreateTemp(filepath.Dir(*outPath), ".nyx-backup-*") // mode 0600
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	n, err := io.Copy(tmp, resp.Body)
	if err == nil && resp.ContentLength >= 0 && n != resp.ContentLength {
		err = io.ErrUnexpectedEOF
	}
	if err == nil {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return fmt.Errorf("the backup was not received completely, nothing was written: %w", err)
	}
	if err := os.Rename(tmp.Name(), *outPath); err != nil {
		return err
	}
	fmt.Fprintf(out, "Wrote encrypted backup %s (%d bytes, mode 0600).\nIt opens on any Nyx server with %s. Keep both off this machine.\n", *outPath, n, how)
	return nil
}

func cmdRestore(c *apiClient, args []string, stdin io.Reader, out io.Writer) error {
	fs := flag.NewFlagSet("restore", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	passStdin := fs.Bool("passphrase-stdin", false, "read the recovery passphrase from stdin")
	kemFile := fs.String("kem-key-file", "", "offline ML-KEM-1024 recovery key the backup was made with")
	localKey := fs.Bool("server-key", false, "open a backup made before 8.0.0 with the key stored on this server")
	allowForeign := fs.Bool("allow-foreign-identity", false, "accept a backup from another server")
	filePath := ""
	rest := args
	if len(rest) > 0 && !strings.HasPrefix(rest[0], "-") {
		filePath, rest = rest[0], rest[1:]
	}
	if err := fs.Parse(rest); err != nil {
		return err
	}
	if filePath == "" {
		filePath = fs.Arg(0)
	}
	if filePath == "" {
		return errors.New("usage: nyx restore <file.nyxpqbak> [--passphrase-stdin | --kem-key-file FILE | --server-key] [--allow-foreign-identity]")
	}
	f, err := os.Open(filePath)
	if err != nil {
		return err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return err
	}
	hdrs := map[string]string{"Content-Type": "application/octet-stream"}
	switch {
	case *kemFile != "":
		dk, err := loadRecoveryKey(*kemFile)
		if err != nil {
			return err
		}
		hdrs["X-Nyx-KEM-Seed-B64"] = base64.StdEncoding.EncodeToString(dk.Bytes())
	case *localKey:
	default:
		pass, err := readPassphrase(*passStdin, false, stdin, out)
		if err != nil {
			return err
		}
		hdrs["X-Nyx-Passphrase-B64"] = base64.StdEncoding.EncodeToString([]byte(pass))
	}
	if *allowForeign {
		hdrs["X-Nyx-Allow-Foreign-Identity"] = "1"
	}
	resp, err := c.openStream(http.MethodPost, "/api/v1/backup/restore", f, st.Size(), hdrs)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	var res struct {
		OK              bool `json:"ok"`
		FilesVerified   int  `json:"filesVerified"`
		SessionsRevoked bool `json:"sessionsRevoked"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&res); err != nil || !res.OK {
		return fmt.Errorf("the server did not confirm the restore (%v); check `nyx status` before trying again", err)
	}
	fmt.Fprintf(out, "Restored %d verified files; all devices are signed out (%v). The previous state is kept on the server in .pre-restore.\n", res.FilesVerified, res.SessionsRevoked)
	return nil
}
