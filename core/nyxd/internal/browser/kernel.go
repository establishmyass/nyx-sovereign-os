package browser

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	KernelFingerprintChromium = "fingerprint-chromium"
	KernelStandardChromium    = "standard-chromium"
	DisplayXvfbHeadful        = "xvfb-headful"
	DisplayHeadlessFallback   = "headless-fallback"
)

// discoverBrowserKernel prefers the C++ anti-detect adryfish/fingerprint-chromium kernel
// before falling back to standard Chrome/Chromium on dev machines.
func discoverBrowserKernel() (binPath, kind, version string) {
	if env := strings.TrimSpace(os.Getenv("NYX_FINGERPRINT_CHROME_BIN")); env != "" {
		if isExecutableFile(env) {
			return env, KernelFingerprintChromium, probeBinaryVersion(env)
		}
	}
	for _, c := range []string{
		"/usr/local/bin/fingerprint-chromium",
		"/opt/nyx-fp-chromium/chrome",
	} {
		if isExecutableFile(c) {
			return c, KernelFingerprintChromium, probeBinaryVersion(c)
		}
	}
	if env := strings.TrimSpace(os.Getenv("NYX_CHROME_BIN")); env != "" {
		if isExecutableFile(env) {
			k := KernelStandardChromium
			if strings.Contains(strings.ToLower(env), "fingerprint") || strings.Contains(strings.ToLower(env), "fp-chromium") {
				k = KernelFingerprintChromium
			}
			return env, k, probeBinaryVersion(env)
		}
	}
	for _, c := range []string{
		"/usr/bin/google-chrome",
		"/usr/bin/google-chrome-stable",
		"/usr/bin/chromium",
		"/usr/bin/chromium-browser",
	} {
		if isExecutableFile(c) {
			return c, KernelStandardChromium, probeBinaryVersion(c)
		}
	}
	for _, name := range []string{"fingerprint-chromium", "google-chrome", "chromium", "chromium-browser"} {
		if p, err := exec.LookPath(name); err == nil {
			k := KernelStandardChromium
			if strings.Contains(name, "fingerprint") {
				k = KernelFingerprintChromium
			}
			return p, k, probeBinaryVersion(p)
		}
	}
	return "", "", ""
}

func isExecutableFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir() && (info.Mode()&0o111 != 0)
}

func probeBinaryVersion(bin string) string {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, bin, "--version").CombinedOutput()
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(out), "\n") {
		if s := strings.TrimSpace(line); s != "" {
			return s
		}
	}
	return ""
}

// xvfbHandle supervises an isolated virtual X11 framebuffer so fingerprint-chromium runs
// in true headful mode (eliminating --headless artifacts and leaking HeadlessChrome traits).
type xvfbHandle struct {
	display  string
	authFile string
	cmd      *exec.Cmd
}

// writeXAuthCookie writes a minimal MIT-MAGIC-COOKIE-1 Xauthority file (mode 0600) so Xvfb never needs `-ac`.
func writeXAuthCookie(dir string, displayNum int) (string, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	var cookie [16]byte
	if _, err := rand.Read(cookie[:]); err != nil {
		return "", err
	}
	hostname, _ := os.Hostname()
	if hostname == "" {
		hostname = "localhost"
	}
	dispStr := strconv.Itoa(displayNum)
	const proto = "MIT-MAGIC-COOKIE-1"

	var buf bytes.Buffer
	writeStr := func(s string) {
		_ = binary.Write(&buf, binary.BigEndian, uint16(len(s)))
		buf.WriteString(s)
	}
	// FamilyLocal (256) entry for current hostname + FamilyWild (65535) for universal local socket match
	for _, fam := range []uint16{256, 65535} {
		_ = binary.Write(&buf, binary.BigEndian, fam)
		if fam == 256 {
			writeStr(hostname)
		} else {
			writeStr("")
		}
		writeStr(dispStr)
		writeStr(proto)
		_ = binary.Write(&buf, binary.BigEndian, uint16(len(cookie)))
		buf.Write(cookie[:])
	}
	path := filepath.Join(dir, fmt.Sprintf(".xauth-%d-%d", displayNum, time.Now().UnixNano()))
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		return "", err
	}
	return path, nil
}

func startXvfb(width, height int, authDir string) (*xvfbHandle, error) {
	if strings.TrimSpace(os.Getenv("NYX_BROWSER_FORCE_HEADLESS")) == "1" {
		return nil, errors.New("headless forced via NYX_BROWSER_FORCE_HEADLESS")
	}
	xvfbBin, err := exec.LookPath("Xvfb")
	if err != nil {
		return nil, err
	}
	if width < 800 {
		width = 1366
	}
	if height < 600 {
		height = 768
	}
	_ = os.MkdirAll("/tmp/.X11-unix", 0o1777)

	for num := 95; num <= 180; num++ {
		lockFile := fmt.Sprintf("/tmp/.X%d-lock", num)
		sockFile := fmt.Sprintf("/tmp/.X11-unix/X%d", num)
		if _, err := os.Stat(lockFile); err == nil {
			continue
		}
		if _, err := os.Stat(sockFile); err == nil {
			continue
		}
		disp := fmt.Sprintf(":%d", num)
		screenSpec := fmt.Sprintf("%dx%dx24", width, height)
		authFile := ""
		xArgs := []string{disp, "-screen", "0", screenSpec, "-nolisten", "tcp", "-noreset"}
		if authDir != "" {
			if af, err := writeXAuthCookie(authDir, num); err == nil {
				authFile = af
				xArgs = append(xArgs, "-auth", authFile)
			}
		}
		cmd := exec.Command(xvfbBin, xArgs...)
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		if err := cmd.Start(); err != nil {
			if authFile != "" {
				_ = os.Remove(authFile)
			}
			return nil, err
		}

		// Wait up to 2s for the X11 unix socket to appear.
		deadline := time.Now().Add(2 * time.Second)
		ready := false
		for time.Now().Before(deadline) {
			if _, err := os.Stat(sockFile); err == nil {
				ready = true
				break
			}
			// Check if Xvfb exited early (e.g. display race).
			if cmd.Process != nil && syscall.Kill(cmd.Process.Pid, 0) != nil {
				break
			}
			time.Sleep(40 * time.Millisecond)
		}
		if ready {
			return &xvfbHandle{display: disp, authFile: authFile, cmd: cmd}, nil
		}
		killProcessGroup(cmd)
		if authFile != "" {
			_ = os.Remove(authFile)
		}
	}
	return nil, errors.New("no free Xvfb display available in :95..:180")
}

func (x *xvfbHandle) Close() {
	if x == nil {
		return
	}
	if x.cmd != nil {
		killProcessGroup(x.cmd)
		x.cmd = nil
	}
	if x.authFile != "" {
		_ = os.Remove(x.authFile)
		x.authFile = ""
	}
}
