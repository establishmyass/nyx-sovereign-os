package browser

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// childProc is a supervised child in its own process group. done is closed once it has been reaped.
type childProc struct {
	cmd  *exec.Cmd
	done chan struct{}
}

func startChild(cmd *exec.Cmd) (*childProc, error) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	p := &childProc{cmd: cmd, done: make(chan struct{})}
	go func() {
		_ = cmd.Wait()
		close(p.done)
	}()
	return p, nil
}

func (p *childProc) pid() int { return p.cmd.Process.Pid }

func (p *childProc) exited() bool {
	select {
	case <-p.done:
		return true
	default:
		return false
	}
}

// terminate asks the process to exit, kills it after grace, and always kills leftovers of its group.
func (p *childProc) terminate(grace time.Duration) {
	if p == nil {
		return
	}
	if !p.exited() {
		_ = p.cmd.Process.Signal(syscall.SIGTERM)
		select {
		case <-p.done:
		case <-time.After(grace):
		}
	}
	_ = syscall.Kill(-p.pid(), syscall.SIGKILL)
	<-p.done
}

const (
	// Chromium creates "<TMPDIR>/org.chromium.Chromium.scoped_dir.XXXXXX/SingletonSocket".
	chromiumSocketSuffix = len("/org.chromium.Chromium.scoped_dir.XXXXXX/SingletonSocket")
	maxUnixSocketPath    = 107 // sizeof(sun_path) - 1
	runDirPattern        = "b*"
	runDirRandomLen      = 11 // "b" + up to 10 digits from os.MkdirTemp
)

// makeRunDir creates a fresh 0700 directory for Chromium's temporary files and sockets, so that no
// other local process (in particular a sandboxed one that shares /tmp) can reach the SingletonSocket.
// It lives under the Nyx home. Only if that path is too long for a unix socket does it fall back to a
// private directory in the system temp dir.
func (m *Manager) makeRunDir() (string, error) {
	home, err := filepath.Abs(m.homeDir)
	if err != nil {
		return "", err
	}
	base := filepath.Join(home, "run", "browser")
	if len(base)+1+runDirRandomLen+chromiumSocketSuffix > maxUnixSocketPath {
		return os.MkdirTemp("", "nyx-b*")
	}
	if err := os.MkdirAll(base, 0o700); err != nil {
		return "", err
	}
	for _, d := range []string{filepath.Dir(base), base} {
		if err := os.Chmod(d, 0o700); err != nil {
			return "", err
		}
	}
	// Left over from a crash: this Manager owns the directory and has no browser running now.
	if old, err := filepath.Glob(filepath.Join(base, runDirPattern)); err == nil {
		for _, d := range old {
			_ = os.RemoveAll(d)
		}
	}
	return os.MkdirTemp(base, runDirPattern)
}

func (m *Manager) ensureRunningOp(ctx context.Context) error {
	if m.cdp != nil && !m.cdp.closed.Load() {
		m.touch()
		return nil
	}
	m.stopOp()
	m.mu.Lock()
	prof := m.activeProfileLocked()
	m.state.ActiveProfile = &prof
	profDir := m.profileDirLocked(prof.ID)
	m.mu.Unlock()

	if m.dialTargetFn != nil {
		c, err := m.dialTargetFn(ctx)
		if err != nil {
			return err
		}
		m.markRunning("mock", "mock")
		m.attachOp(ctx, c, "mock-tab-1")
		return nil
	}
	if m.binaryPath == "" {
		bin, kind, ver := discoverBrowserKernel()
		m.mu.Lock()
		m.binaryPath, m.kernelKind, m.kernelVersion = bin, kind, ver
		m.mu.Unlock()
	}
	if m.binaryPath == "" {
		return errors.New("browser: fingerprint-chromium / Chrome binary not found on host")
	}
	if err := os.MkdirAll(filepath.Join(profDir, "xdg"), 0o700); err != nil {
		return err
	}
	_ = os.Chmod(profDir, 0o700)
	runDir, err := m.makeRunDir()
	if err != nil {
		return fmt.Errorf("browser: cannot create a private runtime directory: %w", err)
	}
	m.mu.Lock()
	m.runDir = runDir
	m.mu.Unlock()

	// Isolated headful display if available (avoids headless detection), then headless; for each, the
	// standard sandbox first and service-confined mode if systemd or the kernel denies user namespaces.
	type mode struct{ headful, noSandbox bool }
	modes := []mode{{false, false}, {false, true}}
	if xv, xerr := startXvfb(ctx, prof.ViewportW, prof.ViewportH, filepath.Join(profDir, "xdg")); xerr == nil {
		m.mu.Lock()
		m.xvfb = xv
		m.mu.Unlock()
		modes = []mode{{true, false}, {true, true}, {false, true}}
	}
	var errs []string
	for _, md := range modes {
		if err := ctx.Err(); err != nil {
			m.stopOp()
			return err
		}
		if !md.headful && m.xvfb != nil {
			m.xvfb.Close()
			m.mu.Lock()
			m.xvfb = nil
			m.mu.Unlock()
		}
		err := m.launchChromeOp(ctx, prof, profDir, md.headful, md.noSandbox)
		if err == nil {
			display, sandbox := DisplayHeadlessFallback, "standard"
			if md.headful {
				display = DisplayXvfbHeadful
			}
			if md.noSandbox {
				sandbox = "service-confined"
			}
			m.markRunning(display, sandbox)
			m.refreshTabsOp(ctx)
			return nil
		}
		errs = append(errs, err.Error())
	}
	ctxErr := ctx.Err()
	m.stopOp()
	if ctxErr != nil {
		return ctxErr
	}
	return fmt.Errorf("browser launch failed: %s", strings.Join(errs, "; "))
}

func (m *Manager) markRunning(display, sandbox string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.displayMode, m.sandboxMode = display, sandbox
	m.lastActivity = time.Now()
	m.state.Running = true
	m.state.KernelKind = m.kernelKind
	m.state.KernelVersion = m.kernelVersion
	m.state.DisplayMode = display
	m.state.SandboxMode = sandbox
	m.state.LastActivityAt = m.lastActivity.UnixMilli()
}

func (m *Manager) touch() {
	m.mu.Lock()
	m.lastActivity = time.Now()
	m.state.LastActivityAt = m.lastActivity.UnixMilli()
	m.mu.Unlock()
}

// devtoolsTarget is one entry of Chromium's /json/list.
type devtoolsTarget struct {
	ID       string `json:"id"`
	ParentID string `json:"parentId"`
	Type     string `json:"type"`
	Title    string `json:"title"`
	URL      string `json:"url"`
	WSURL    string `json:"webSocketDebuggerUrl"`
}

func devtoolsList(ctx context.Context, port int) ([]devtoolsTarget, error) {
	var out []devtoolsTarget
	err := devtoolsGet(ctx, http.MethodGet, port, "list", &out)
	return out, err
}

func devtoolsGet(ctx context.Context, method string, port int, path string, out any) error {
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, fmt.Sprintf("http://127.0.0.1:%d/json/%s", port, path), nil)
	if err != nil {
		return err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("devtools %s: HTTP %d", path, resp.StatusCode)
	}
	if out == nil {
		return nil
	}
	return json.NewDecoder(resp.Body).Decode(out)
}

func (m *Manager) launchChromeOp(ctx context.Context, prof FingerprintProfile, profDir string, headful, noSandbox bool) error {
	port, err := freeLocalPort()
	if err != nil {
		return err
	}
	m.mu.Lock()
	geoCountry, geoTZ := m.geoLocked()
	proxyServer, kernelKind := m.proxyServer, m.kernelKind
	m.mu.Unlock()
	effTZ, _, _ := resolveEffectiveGeo(prof, geoCountry, geoTZ)
	cmd := exec.Command(m.binaryPath, buildLaunchArgsWithTZ(port, prof, profDir, proxyServer, kernelKind, geoCountry, geoTZ, headful, noSandbox)...)
	xdg := filepath.Join(profDir, "xdg")
	cmd.Env = []string{
		"PATH=/usr/local/bin:/usr/bin:/bin",
		"HOME=" + xdg,
		"XDG_CONFIG_HOME=" + xdg,
		"XDG_CACHE_HOME=" + xdg,
		"TMPDIR=" + m.runDir,
	}
	if effTZ != "" {
		cmd.Env = append(cmd.Env, "TZ="+effTZ)
	}
	if headful && m.xvfb != nil {
		cmd.Env = append(cmd.Env, "DISPLAY="+m.xvfb.display)
		if m.xvfb.authFile != "" {
			cmd.Env = append(cmd.Env, "XAUTHORITY="+m.xvfb.authFile)
		}
	}
	child, err := startChild(cmd)
	if err != nil {
		return err
	}
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) && ctx.Err() == nil && !child.exited() {
		targets, err := devtoolsList(ctx, port)
		if err == nil {
			for _, t := range targets {
				if t.Type != "page" || t.WSURL == "" {
					continue
				}
				cdp, err := dialCDP(ctx, t.WSURL)
				if err != nil {
					child.terminate(0)
					return err
				}
				m.mu.Lock()
				m.cmd = child
				m.debugPort = port
				m.mu.Unlock()
				m.attachOp(ctx, cdp, t.ID)
				return nil
			}
		}
		_ = sleepCtx(ctx, 150*time.Millisecond)
	}
	exited := child.exited()
	child.terminate(0)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if exited {
		return errors.New("chrome exited during startup")
	}
	return errors.New("chrome did not open CDP target in time")
}

// stopOp shuts the browser down. The take-over flag is left alone: only the owner ends a take-over.
func (m *Manager) stopOp() {
	m.mu.Lock()
	cdp, child, xv, runDir := m.cdp, m.cmd, m.xvfb, m.runDir
	m.cdp, m.cmd, m.xvfb, m.runDir = nil, nil, nil, ""
	m.debugPort = 0
	m.activeTabID = ""
	m.networkLog = nil
	m.screencastActive = false
	m.filledSecrets, m.filledDocs, m.evaledDocs = nil, nil, nil
	m.state.Running = false
	m.state.ActiveTabID = ""
	m.state.Tabs = nil
	m.state.URL = ""
	m.state.Title = ""
	m.state.TextExcerpt = ""
	m.state.Elements = nil
	m.mu.Unlock()
	if cdp != nil {
		_ = cdp.Close()
	}
	child.terminate(2 * time.Second)
	xv.Close()
	if runDir != "" {
		_ = os.RemoveAll(runDir)
	}
}
