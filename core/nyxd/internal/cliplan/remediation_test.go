package cliplan

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"nyx.sovereign/core/nyxd/internal/llm"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/store"
)

// newTestManager returns a manager whose vendor CLI is the given shell script.
func newTestManager(t *testing.T, vendor, script string) *Manager {
	t.Helper()
	dir := t.TempDir()
	signer, err := pqcrypto.GenerateEphemeralSigner()
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(dir, signer)
	if err != nil {
		t.Fatal(err)
	}
	m, err := New(dir, st, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m.Close)
	setScript(t, m, vendor, script)
	return m
}

func setScript(t *testing.T, m *Manager, vendor, script string) {
	t.Helper()
	bin := filepath.Join(t.TempDir(), vendor)
	if err := os.WriteFile(bin, []byte("#!/bin/sh\n"+script), 0o755); err != nil {
		t.Fatal(err)
	}
	m.mu.Lock()
	m.binOverrides[vendor] = bin
	m.mu.Unlock()
}

func userMessage(text string, images ...llm.ImageBlock) []llm.Message {
	return []llm.Message{{Role: "user", Content: text, Images: images}}
}

// codexServer is a mock app-server. Each thread/start gives thr_<n>. A turn whose text contains SLOW
// never ends by itself. Interrupts are written to $LOG.
const codexServer = `
[ "$1" = app-server ] || exit 2
N=0
while IFS= read -r LINE; do
  ID=$(printf '%%s' "$LINE" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  THR=$(printf '%%s' "$LINE" | sed -n 's/.*"threadId":"\([^"]*\)".*/\1/p')
  case "$LINE" in
    *'"method":"initialize"'*) printf '{"id":%%s,"result":{}}\n' "$ID" ;;
    *'"method":"thread/start"'*) N=$((N+1)); printf '{"id":%%s,"result":{"thread":{"id":"thr_%%s"}}}\n' "$ID" "$N" ;;
    *'"method":"turn/interrupt"'*) echo "$THR" >> %[1]s; printf '{"id":%%s,"result":{}}\n' "$ID" ;;
    *'"method":"turn/start"'*)
      printf '{"id":%%s,"result":{"turn":{"id":"turn_%%s"}}}\n' "$ID" "$THR"
      printf '{"method":"item/agentMessage/delta","params":{"threadId":"%%s","delta":"hello %%s"}}\n' "$THR" "$THR"
      printf '{"method":"error","params":{"threadId":"%%s","turnId":"t","willRetry":true,"error":{"message":"stream reconnect"}}}\n' "$THR"
      case "$LINE" in
        *SLOW*) ;;
        *) printf '{"method":"turn/completed","params":{"threadId":"%%s","turn":{"status":"completed"}}}\n' "$THR" ;;
      esac ;;
  esac
done
`

func TestCodexTurnsRunInParallelAndStopReleasesAtOnce(t *testing.T) {
	log := filepath.Join(t.TempDir(), "interrupts")
	m := newTestManager(t, "codex", fmt.Sprintf(codexServer, log))

	slowCtx, stop := context.WithCancel(context.Background())
	defer stop()
	slowStarted := make(chan struct{})
	slowDone := make(chan error, 1)
	var once sync.Once
	go func() {
		res, err := m.streamVendor(slowCtx, "codex", llm.StreamRequest{Route: "codex-plan/default", Messages: userMessage("SLOW")},
			func(ev llm.StreamEvent) {
				if ev.Type == "text-delta" {
					once.Do(func() { close(slowStarted) })
				}
			})
		if res.Text != "hello thr_1" {
			err = errors.Join(err, fmt.Errorf("partial text = %q", res.Text))
		}
		slowDone <- err
	}()
	select {
	case <-slowStarted:
	case <-time.After(10 * time.Second):
		t.Fatal("slow turn did not start")
	}

	// Several other sessions finish while the slow turn is still running.
	var wg sync.WaitGroup
	for range 4 {
		wg.Go(func() {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			res, err := m.streamVendor(ctx, "codex", llm.StreamRequest{Route: "codex-plan/default", Messages: userMessage("quick")}, nil)
			if err != nil || !strings.HasPrefix(res.Text, "hello thr_") || res.Text == "hello thr_1" {
				t.Errorf("parallel turn: text=%q err=%v", res.Text, err)
			}
		})
	}
	wg.Wait()

	stop()
	begin := time.Now()
	select {
	case err := <-slowDone:
		if !errors.Is(err, context.Canceled) || strings.Contains(err.Error(), "partial text") {
			t.Errorf("stopped turn: %v", err)
		}
		if d := time.Since(begin); d > time.Second {
			t.Errorf("Stop took %v", d)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Stop did not release the turn")
	}
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		if raw, _ := os.ReadFile(log); strings.TrimSpace(string(raw)) == "thr_1" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("turn/interrupt was not sent for the stopped thread")
		}
	}
}

func TestCodexCancelDuringSetupIsNotCachedAsUnsupported(t *testing.T) {
	// Answers initialize only after a while, as on a cold start.
	m := newTestManager(t, "codex", `
[ "$1" = app-server ] || { echo '{"type":"item.completed","item":{"type":"agent_message","text":"EXEC"}}'; exit 0; }
sleep 0.5
`+strings.SplitN(fmt.Sprintf(codexServer, "/dev/null"), "\n", 3)[2])
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	req := llm.StreamRequest{Route: "codex-plan/default", Messages: userMessage("quick")}
	if _, err := m.streamVendor(ctx, "codex", req, nil); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("cancelled start: %v", err)
	}
	res, err := m.streamVendor(context.Background(), "codex", req, nil)
	if err != nil || !strings.HasPrefix(res.Text, "hello thr_") {
		t.Fatalf("app-server was given up after a cancelled start: text=%q err=%v", res.Text, err)
	}
}

func TestImagesReachTheCLIOrFailClearly(t *testing.T) {
	png := llm.ImageBlock{MimeType: "image/png", DataB64: base64.StdEncoding.EncodeToString([]byte("PNGDATA")), Name: "a.png"}
	ok := `printf '{"type":"result","result":"ok"}\n'`

	t.Run("claude", func(t *testing.T) {
		out := filepath.Join(t.TempDir(), "stdin")
		m := newTestManager(t, "cc", "cat > "+out+"\n"+ok)
		if _, err := m.streamVendor(context.Background(), "cc", llm.StreamRequest{Route: "cc-plan/default", Messages: userMessage("look", png)}, nil); err != nil {
			t.Fatal(err)
		}
		raw, _ := os.ReadFile(out)
		var sent struct {
			Message struct {
				Content []struct {
					Type   string
					Text   string
					Source struct {
						Type, Data string
						MediaType  string `json:"media_type"`
					}
				}
			}
		}
		if err := json.Unmarshal(raw, &sent); err != nil {
			t.Fatalf("%v: %s", err, raw)
		}
		c := sent.Message.Content
		if len(c) != 2 || c[0].Type != "image" || c[0].Source.Data != png.DataB64 || c[0].Source.MediaType != "image/png" || !strings.Contains(c[1].Text, "look") {
			t.Fatalf("content = %+v", c)
		}
	})

	t.Run("codex exec", func(t *testing.T) {
		out := filepath.Join(t.TempDir(), "image")
		m := newTestManager(t, "codex", `
[ "$1" = exec ] || exit 2
for A in "$@"; do case "$A" in --image=*) cp "${A#--image=}" `+out+` ;; esac; done
cat >/dev/null
echo '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}'`)
		if _, err := m.streamVendor(context.Background(), "codex", llm.StreamRequest{Route: "codex-plan/default", Messages: userMessage("look", png)}, nil); err != nil {
			t.Fatal(err)
		}
		if raw, _ := os.ReadFile(out); string(raw) != "PNGDATA" {
			t.Fatalf("image file = %q", raw)
		}
		if left, _ := filepath.Glob(filepath.Join(m.plansDir, ".nyx-image-*")); len(left) != 0 {
			t.Fatalf("image files left behind: %v", left)
		}
	})

	for _, vendor := range []string{"grokbuild", "antigravity"} {
		t.Run(vendor, func(t *testing.T) {
			out := filepath.Join(t.TempDir(), "prompt")
			m := newTestManager(t, vendor, `
F=""; while [ $# -gt 0 ]; do [ "$1" = --prompt-file ] && F="$2"; shift; done
cat $F > `+out+"\n"+ok)
			route := vendorSpecs[vendor].RouteProvider + "/default"
			_, err := m.streamVendor(context.Background(), vendor, llm.StreamRequest{Route: route, Messages: userMessage("look", png)}, nil)
			if err == nil || !strings.Contains(err.Error(), "cannot receive images") {
				t.Fatalf("image dropped silently: %v", err)
			}
			if _, err := os.Stat(out); err == nil {
				t.Fatal("the CLI was started although the image cannot be sent")
			}
			// A screenshot from a tool must not end the run, but the model has to know about it.
			msgs := append(userMessage("look"),
				llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{{ID: "1", Name: "browser", Arguments: json.RawMessage(`{}`)}}},
				llm.Message{Role: "tool", ToolCallID: "1", ToolName: "browser", Content: "page", Images: []llm.ImageBlock{png}})
			if _, err := m.streamVendor(context.Background(), vendor, llm.StreamRequest{Route: route, Messages: msgs}, nil); err != nil {
				t.Fatal(err)
			}
			if raw, _ := os.ReadFile(out); !strings.Contains(string(raw), "1 image(s) not included") {
				t.Fatalf("prompt does not mention the missing image: %s", raw)
			}
		})
	}
}

func TestDiscoveryReportsItsSource(t *testing.T) {
	m := newTestManager(t, "grokbuild", `[ "$1" = models ] && echo grok-5`)
	discover := func() (PlanStatus, Discovery) {
		t.Helper()
		st, err := m.DiscoverModels(context.Background(), "grokbuild")
		if err != nil || st.Discovery == nil {
			t.Fatalf("st=%+v err=%v", st, err)
		}
		return st, *st.Discovery
	}
	st, d := discover()
	if d.Source != "live" || d.Error != "" || len(st.Models) != 2 {
		t.Fatalf("live query: %+v %v", d, st.Models)
	}
	at := st.DiscoveredAt

	setScript(t, m, "grokbuild", `echo "error: see auth.json"; exit 1`)
	st, d = discover()
	if d.Source != "cached" || !strings.Contains(d.Error, "models failed") || st.DiscoveredAt != at {
		t.Fatalf("failed query with known models: %+v at=%d want %d", d, st.DiscoveredAt, at)
	}
	if got := strings.Join(st.Models, ","); got != "default,grok-5" {
		t.Fatalf("models after a failed query = %s", got)
	}

	m.mu.Lock()
	delete(m.persisted, "grokbuild")
	m.mu.Unlock()
	if _, d = discover(); d.Source != "failed" || d.Error == "" {
		t.Fatalf("failed query without known models: %+v", d)
	}
}

func TestInstallAndUpdateReportFailures(t *testing.T) {
	m := newTestManager(t, "grokbuild", `[ "$1" = models ] && echo grok-5`)
	bin, calls := t.TempDir(), filepath.Join(t.TempDir(), "npm-args")
	npm := filepath.Join(bin, "npm")
	if err := os.WriteFile(npm, []byte("#!/bin/sh\necho \"$@\" >> "+calls+"\necho EINTEGRITY >&2\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	for name, run := range map[string]func(context.Context, string) (PlanStatus, error){"install": m.Install, "update": m.UpdateCLI} {
		if _, err := run(context.Background(), "grokbuild"); err == nil || !strings.Contains(err.Error(), "EINTEGRITY") {
			t.Errorf("%s hid the failure: %v", name, err)
		}
	}
	// Grok comes from the npm registry with its digest check, never from a downloaded shell script.
	raw, _ := os.ReadFile(calls)
	if !strings.Contains(string(raw), "--registry https://registry.npmjs.org/") || !strings.Contains(string(raw), "@xai-official/grok") {
		t.Errorf("npm arguments: %s", raw)
	}
}

func TestTimeoutKillsTheWholeProcessGroup(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "pid")
	// The launcher starts the real program, which keeps the output pipe open.
	script := "sleep 300 &\necho $! > " + pidFile + "\nwait\n"

	assertGone := func(t *testing.T) {
		t.Helper()
		raw, err := os.ReadFile(pidFile)
		if err != nil {
			t.Fatal(err)
		}
		pid, _ := strconv.Atoi(strings.TrimSpace(string(raw)))
		for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
			stat, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
			if err != nil || strings.Contains(string(stat), ") Z ") {
				return
			}
			if time.Now().After(deadline) {
				_ = syscall.Kill(pid, syscall.SIGKILL)
				t.Fatal("child of the CLI is still running")
			}
		}
	}

	t.Run("query", func(t *testing.T) {
		m := newTestManager(t, "grokbuild", script)
		env, err := m.buildEnv("grokbuild")
		if err != nil {
			t.Fatal(err)
		}
		begin := time.Now()
		_, err = m.runQuick(context.Background(), 300*time.Millisecond, "grokbuild", m.findBinary("grokbuild"), env, "models")
		if err == nil || time.Since(begin) > 4*time.Second {
			t.Errorf("err=%v after %v", err, time.Since(begin))
		}
		assertGone(t)
	})
	t.Run("turn", func(t *testing.T) {
		m := newTestManager(t, "cc", script)
		ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
		defer cancel()
		begin := time.Now()
		_, err := m.streamVendor(ctx, "cc", llm.StreamRequest{Route: "cc-plan/default", Messages: userMessage("x")}, nil)
		if !errors.Is(err, context.DeadlineExceeded) || time.Since(begin) > 4*time.Second {
			t.Errorf("err=%v after %v", err, time.Since(begin))
		}
		assertGone(t)
	})
}
