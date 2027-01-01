package browser

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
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
	num      int
	authFile string
	proc     *childProc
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

// Where X servers keep their lock files and sockets. Fixed by the X11 protocol; variables for tests.
var (
	xLockPath   = func(num int) string { return fmt.Sprintf("/tmp/.X%d-lock", num) }
	xSocketPath = func(num int) string { return fmt.Sprintf("/tmp/.X11-unix/X%d", num) }
)

// xLockOwner returns the PID recorded in a display's lock file, or 0 if there is none or it is unreadable.
func xLockOwner(num int) int {
	raw, err := os.ReadFile(xLockPath(num))
	if err != nil {
		return 0
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil || pid <= 0 {
		return 0
	}
	return pid
}

// pidAlive errs on the side of "alive": only ESRCH proves that a process is gone.
func pidAlive(pid int) bool {
	return !errors.Is(syscall.Kill(pid, 0), syscall.ESRCH)
}

func xSocketAnswers(num int) bool {
	c, err := net.DialTimeout("unix", xSocketPath(num), 300*time.Millisecond)
	if err != nil {
		return !errors.Is(err, syscall.ECONNREFUSED) && !errors.Is(err, os.ErrNotExist)
	}
	_ = c.Close()
	return true
}

// displayFree reports whether a display number can be used. A lock whose owner is dead counts as free:
// Xvfb itself replaces such a lock atomically, so we never delete a lock that another server might have
// just taken over. Anything that cannot be proven stale is treated as in use.
func displayFree(num int) bool {
	if _, err := os.Lstat(xLockPath(num)); err == nil {
		pid := xLockOwner(num)
		if pid == 0 || pidAlive(pid) {
			return false
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return false
	}
	return !xSocketAnswers(num)
}

func startXvfb(ctx context.Context, width, height int, authDir string) (*xvfbHandle, error) {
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
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if !displayFree(num) {
			continue
		}
		xv, err := startXvfbOn(ctx, xvfbBin, num, width, height, authDir)
		if err != nil {
			return nil, err
		}
		if xv != nil {
			return xv, nil
		}
	}
	return nil, errors.New("no free Xvfb display available in :95..:180")
}

// startXvfbOn returns (nil, nil) if the server did not come up on this display (e.g. it lost a race).
func startXvfbOn(ctx context.Context, bin string, num, width, height int, authDir string) (*xvfbHandle, error) {
	x := &xvfbHandle{display: fmt.Sprintf(":%d", num), num: num}
	args := []string{x.display, "-screen", "0", fmt.Sprintf("%dx%dx24", width, height), "-nolisten", "tcp", "-noreset"}
	if authDir != "" {
		// Without a cookie the display would be open to every local process, so a failure is final.
		af, err := writeXAuthCookie(authDir, num)
		if err != nil {
			return nil, err
		}
		x.authFile = af
		args = append(args, "-auth", af)
	}
	proc, err := startChild(exec.Command(bin, args...))
	if err != nil {
		x.Close()
		return nil, err
	}
	x.proc = proc
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline) && !proc.exited(); {
		if xLockOwner(num) == proc.pid() && xSocketAnswers(num) {
			return x, nil
		}
		if err := sleepCtx(ctx, 40*time.Millisecond); err != nil {
			x.Close()
			return nil, err
		}
	}
	x.Close()
	return nil, nil
}

// Close ends the server gracefully so it removes its own lock and socket. If it had to be killed, the
// files are removed here, but only while the lock still names our process.
func (x *xvfbHandle) Close() {
	if x == nil {
		return
	}
	if x.proc != nil {
		x.proc.terminate(3 * time.Second)
		if xLockOwner(x.num) == x.proc.pid() {
			_ = os.Remove(xSocketPath(x.num))
			_ = os.Remove(xLockPath(x.num))
		}
		x.proc = nil
	}
	if x.authFile != "" {
		_ = os.Remove(x.authFile)
		x.authFile = ""
	}
}
