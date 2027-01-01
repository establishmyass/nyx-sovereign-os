package cliplan

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"

	"nyx.sovereign/core/nyxd/internal/llm"
)

var errFallbackToExec = errors.New("cliplan: codex app-server unsupported, fallback to exec")

type rpcEnvelope struct {
	ID     json.RawMessage `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"error,omitempty"`
}

// codexRPCClient maintains a single warm `codex app-server` JSON-RPC 2.0 stdio daemon across turns,
// eliminating multi-second cold spawns, supporting native multimodal images + reasoning efforts,
// running in an isolated empty cwd (never vendorHome), and auto-declining unsolicited host commands.
type codexRPCClient struct {
	mu          sync.Mutex
	execMu      sync.Mutex // serializes active inference turns on the warm daemon
	bin         string
	envSig      string
	cmd         *exec.Cmd
	stdin       io.WriteCloser
	writeMu     sync.Mutex
	nextID      int64
	pending     map[int64]chan rpcEnvelope
	turnMu      sync.Mutex // short-held lock guarding activeTurn pointer only
	activeTurn  *codexTurnHandler
	closed      bool
	closedCh    chan struct{}
	unsupported bool // cached if binary is a minimal exec-only mock
}

type codexTurnHandler struct {
	threadID string
	turnID   string
	saw      *streamDeltaFlags
	res      *llm.CompleteResult
	parser   *ToolCallStreamParser
	onEvent  func(llm.StreamEvent)
	doneCh   chan error
}

func newCodexRPCClient() *codexRPCClient {
	return &codexRPCClient{
		pending: make(map[int64]chan rpcEnvelope),
	}
}

func (c *codexRPCClient) Close() {
	c.mu.Lock()
	c.stopLocked()
	c.unsupported = false
	c.mu.Unlock()
}

func (c *codexRPCClient) stopLocked() {
	c.closed = true
	if c.stdin != nil {
		_ = c.stdin.Close()
		c.stdin = nil
	}
	if c.cmd != nil && c.cmd.Process != nil {
		_ = syscall.Kill(-c.cmd.Process.Pid, syscall.SIGKILL)
		_ = c.cmd.Wait()
	}
	c.cmd = nil
	for id, ch := range c.pending {
		close(ch)
		delete(c.pending, id)
	}
	c.turnMu.Lock()
	if c.activeTurn != nil {
		select {
		case c.activeTurn.doneCh <- errors.New("codex app-server closed"):
		default:
		}
		c.activeTurn = nil
	}
	c.turnMu.Unlock()
}

func (c *codexRPCClient) ensureStarted(ctx context.Context, bin string, env []string, execDir string) error {
	envSig := bin + "|" + strings.Join(env, "\x00")
	c.mu.Lock()
	if c.unsupported && c.bin == bin {
		c.mu.Unlock()
		return errFallbackToExec
	}
	if c.cmd != nil && !c.closed && c.envSig == envSig {
		select {
		case <-c.closedCh:
			// daemon died; restart cleanly below
			c.stopLocked()
		default:
			c.mu.Unlock()
			return nil
		}
	} else if c.cmd != nil {
		c.stopLocked()
	}

	cmd := exec.Command(bin, "app-server")
	cmd.Env = env
	cmd.Dir = execDir
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		c.mu.Unlock()
		return errFallbackToExec
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		c.mu.Unlock()
		return errFallbackToExec
	}
	cmd.Stderr = io.Discard

	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		c.mu.Unlock()
		return errFallbackToExec
	}

	c.bin = bin
	c.envSig = envSig
	c.cmd = cmd
	c.stdin = stdin
	c.closed = false
	c.closedCh = make(chan struct{})
	c.pending = make(map[int64]chan rpcEnvelope)
	doneCh := c.closedCh
	c.mu.Unlock()

	go c.readLoop(stdout, doneCh)

	initCtx, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
	defer cancel()
	if _, err := c.call(initCtx, "initialize", map[string]any{
		"clientInfo": map[string]any{"name": "nyx", "version": "8.0.0"},
	}); err != nil {
		c.mu.Lock()
		c.stopLocked()
		c.unsupported = true
		c.mu.Unlock()
		return errFallbackToExec
	}
	_ = c.notify("initialized", map[string]any{})
	return nil
}

func (c *codexRPCClient) sendLine(payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.stdin == nil {
		return errors.New("codex rpc stdin closed")
	}
	_, err = c.stdin.Write(append(raw, '\n'))
	return err
}

func (c *codexRPCClient) notify(method string, params any) error {
	return c.sendLine(map[string]any{
		"jsonrpc": "2.0",
		"method":  method,
		"params":  params,
	})
}

func (c *codexRPCClient) call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	c.mu.Lock()
	if c.closed || c.stdin == nil {
		c.mu.Unlock()
		return nil, errors.New("codex rpc not running")
	}
	c.nextID++
	id := c.nextID
	ch := make(chan rpcEnvelope, 1)
	c.pending[id] = ch
	c.mu.Unlock()

	defer func() {
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
	}()

	if err := c.sendLine(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  method,
		"params":  params,
	}); err != nil {
		return nil, err
	}

	select {
	case resp, ok := <-ch:
		if !ok {
			return nil, errors.New("codex rpc connection closed")
		}
		if resp.Error != nil {
			return nil, fmt.Errorf("codex rpc %s error (%d): %s", method, resp.Error.Code, resp.Error.Message)
		}
		return resp.Result, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (c *codexRPCClient) readLoop(stdout io.Reader, closedCh chan struct{}) {
	defer func() {
		close(closedCh)
		c.mu.Lock()
		for id, ch := range c.pending {
			close(ch)
			delete(c.pending, id)
		}
		c.mu.Unlock()
		c.turnMu.Lock()
		if c.activeTurn != nil {
			select {
			case c.activeTurn.doneCh <- errors.New("codex app-server exited unexpectedly"):
			default:
			}
		}
		c.turnMu.Unlock()
	}()

	sc := bufio.NewScanner(stdout)
	sc.Buffer(make([]byte, 0, 64*1024), 8*1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if !strings.HasPrefix(line, "{") {
			continue
		}
		var env rpcEnvelope
		if json.Unmarshal([]byte(line), &env) != nil {
			continue
		}
		// 1. Incoming ServerRequest (both id and method present): strictly decline unsolicited host execution!
		if len(env.ID) > 0 && env.Method != "" {
			var parsedID any
			_ = json.Unmarshal(env.ID, &parsedID)
			go func(reqID any, method string) {
				result := map[string]any{"decision": "decline"}
				if strings.Contains(strings.ToLower(method), "dynamictool") {
					result = map[string]any{"success": false, "errorMessage": "disabled by Nyx sovereign sandbox"}
				}
				_ = c.sendLine(map[string]any{
					"jsonrpc": "2.0",
					"id":      reqID,
					"result":  result,
				})
			}(parsedID, env.Method)
			continue
		}
		// 2. Response to a client request
		if len(env.ID) > 0 && env.Method == "" {
			var id int64
			if json.Unmarshal(env.ID, &id) == nil {
				c.mu.Lock()
				ch := c.pending[id]
				c.mu.Unlock()
				if ch != nil {
					select {
					case ch <- env:
					default:
					}
				}
			}
			continue
		}
		// 3. Server notification
		if env.Method != "" {
			c.handleNotification(env.Method, env.Params)
		}
	}
}

func (c *codexRPCClient) handleNotification(method string, params json.RawMessage) {
	c.turnMu.Lock()
	th := c.activeTurn
	c.turnMu.Unlock()
	if th == nil {
		return
	}

	switch method {
	case "item/agentMessage/delta":
		var p struct {
			ThreadID string `json:"threadId"`
			Delta    string `json:"delta"`
		}
		if json.Unmarshal(params, &p) == nil && (p.ThreadID == "" || p.ThreadID == th.threadID) && p.Delta != "" {
			th.saw.text = true
			th.parser.Feed(p.Delta)
		}
	case "item/reasoning/summaryTextDelta", "item/reasoning/textDelta":
		var p struct {
			ThreadID string `json:"threadId"`
			Delta    string `json:"delta"`
		}
		if json.Unmarshal(params, &p) == nil && (p.ThreadID == "" || p.ThreadID == th.threadID) && p.Delta != "" {
			th.saw.thinking = true
			th.res.Thinking += p.Delta
			th.onEvent(llm.StreamEvent{Type: "thinking-delta", Delta: p.Delta})
		}
	case "item/completed":
		var p struct {
			ThreadID string `json:"threadId"`
			Item     *struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"item"`
		}
		if json.Unmarshal(params, &p) == nil && (p.ThreadID == "" || p.ThreadID == th.threadID) && p.Item != nil {
			switch p.Item.Type {
			case "agentMessage", "agent_message", "message":
				if !th.saw.text && p.Item.Text != "" {
					th.saw.text = true
					th.parser.Feed(p.Item.Text)
				}
			case "reasoning":
				if !th.saw.thinking && p.Item.Text != "" {
					th.saw.thinking = true
					th.res.Thinking += p.Item.Text
					th.onEvent(llm.StreamEvent{Type: "thinking-delta", Delta: p.Item.Text})
				}
			}
		}
	case "thread/tokenUsage/updated":
		var p struct {
			ThreadID   string `json:"threadId"`
			TokenUsage *struct {
				Last *struct {
					InputTokens       int `json:"inputTokens"`
					OutputTokens      int `json:"outputTokens"`
					CachedInputTokens int `json:"cachedInputTokens"`
				} `json:"last"`
				Total *struct {
					InputTokens       int `json:"inputTokens"`
					OutputTokens      int `json:"outputTokens"`
					CachedInputTokens int `json:"cachedInputTokens"`
				} `json:"total"`
			} `json:"tokenUsage"`
		}
		if json.Unmarshal(params, &p) == nil && (p.ThreadID == "" || p.ThreadID == th.threadID) && p.TokenUsage != nil {
			u := p.TokenUsage.Last
			if u == nil {
				u = p.TokenUsage.Total
			}
			if u != nil {
				th.res.Usage.InputTokens = u.InputTokens
				th.res.Usage.OutputTokens = u.OutputTokens
				th.res.Usage.CacheReadTokens = u.CachedInputTokens
			}
		}
	case "turn/completed":
		var p struct {
			ThreadID string `json:"threadId"`
			Turn     *struct {
				Status string `json:"status"`
				Error  *struct {
					Message string `json:"message"`
				} `json:"error"`
			} `json:"turn"`
		}
		if json.Unmarshal(params, &p) == nil && (p.ThreadID == "" || p.ThreadID == th.threadID) {
			var turnErr error
			if p.Turn != nil && (p.Turn.Status == "failed" || p.Turn.Error != nil) {
				msg := "codex turn failed"
				if p.Turn.Error != nil && p.Turn.Error.Message != "" {
					msg = p.Turn.Error.Message
				}
				turnErr = errors.New(msg)
			}
			select {
			case th.doneCh <- turnErr:
			default:
			}
		}
	case "error":
		var p struct {
			Message string `json:"message"`
			Error   *struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		if json.Unmarshal(params, &p) == nil {
			msg := p.Message
			if msg == "" && p.Error != nil {
				msg = p.Error.Message
			}
			if msg != "" {
				select {
				case th.doneCh <- errors.New(msg):
				default:
				}
			}
		}
	}
}

func (m *Manager) streamViaCodexRPC(
	ctx context.Context,
	bin string,
	env []string,
	model string,
	explicitModel bool,
	sysPrompt string,
	req llm.StreamRequest,
	eff string,
	nonce string,
	onEvent func(llm.StreamEvent),
) (llm.CompleteResult, error) {
	execDir := m.isolatedExecDir()
	if err := m.codexRPC.ensureStarted(ctx, bin, env, execDir); err != nil {
		return llm.CompleteResult{}, err
	}

	routeModel := "default"
	if explicitModel {
		routeModel = model
	}
	res := llm.CompleteResult{RouteUsed: "codex-plan/" + routeModel}
	saw := &streamDeltaFlags{}
	parser := NewToolCallStreamParserWithNonce(
		nonce,
		func(txt string) {
			if txt == "" {
				return
			}
			res.Text += txt
			onEvent(llm.StreamEvent{Type: "text-delta", Delta: txt})
		},
		func(tc llm.ToolCall) {
			res.ToolCalls = append(res.ToolCalls, tc)
			onEvent(llm.StreamEvent{Type: "tool-call", ToolCall: &tc})
		},
	)

	// Serialize turn execution on the single persistent daemon cleanly.
	m.codexRPC.execMu.Lock()
	defer m.codexRPC.execMu.Unlock()

	threadParams := map[string]any{
		"ephemeral":             true,
		"cwd":                   execDir,
		"approvalPolicy":        "untrusted",
		"sandbox":               "read-only",
		"developerInstructions": sysPrompt,
		"config": map[string]any{
			"analytics":  map[string]any{"enabled": false},
			"web_search": "disabled",
		},
	}
	if explicitModel {
		threadParams["model"] = model
	}

	tsCtx, tsCancel := context.WithTimeout(ctx, 2500*time.Millisecond)
	tsRaw, err := m.codexRPC.call(tsCtx, "thread/start", threadParams)
	tsCancel()
	if err != nil {
		if ctx.Err() == nil {
			// Incompatible mock app-server or older CLI without v2 thread/start -> fall back to `codex exec`.
			m.codexRPC.mu.Lock()
			m.codexRPC.stopLocked()
			m.codexRPC.unsupported = true
			m.codexRPC.mu.Unlock()
			return llm.CompleteResult{}, errFallbackToExec
		}
		return res, err
	}

	var tsResp struct {
		Thread struct {
			ID string `json:"id"`
		} `json:"thread"`
		ThreadID string `json:"threadId"`
	}
	_ = json.Unmarshal(tsRaw, &tsResp)
	threadID := tsResp.Thread.ID
	if threadID == "" {
		threadID = tsResp.ThreadID
	}
	if threadID == "" {
		return llm.CompleteResult{}, errFallbackToExec
	}

	// Build multimodal UserInput array (transcript text + any attached images from active turn).
	transcript := FormatMessagesForCliWithNonce("", req.Messages, nonce)
	inputs := []map[string]any{
		{"type": "text", "text": transcript},
	}
	activeStart := llm.ActiveTurnStart(req.Messages)
	imgStart := activeStart - 1
	if imgStart < 0 {
		imgStart = 0
	}
	for i := imgStart; i < len(req.Messages); i++ {
		for _, img := range req.Messages[i].Images {
			if img.DataB64 == "" {
				continue
			}
			mt := img.MimeType
			if mt == "" {
				mt = "image/jpeg"
			}
			inputs = append(inputs, map[string]any{
				"type": "image",
				"url":  "data:" + mt + ";base64," + img.DataB64,
			})
		}
	}

	th := &codexTurnHandler{
		threadID: threadID,
		saw:      saw,
		res:      &res,
		parser:   parser,
		onEvent:  onEvent,
		doneCh:   make(chan error, 1),
	}
	m.codexRPC.turnMu.Lock()
	m.codexRPC.activeTurn = th
	m.codexRPC.turnMu.Unlock()
	defer func() {
		m.codexRPC.turnMu.Lock()
		if m.codexRPC.activeTurn == th {
			m.codexRPC.activeTurn = nil
		}
		m.codexRPC.turnMu.Unlock()
	}()

	turnParams := map[string]any{
		"threadId": threadID,
		"input":    inputs,
		"sandboxPolicy": map[string]any{
			"type":          "readOnly",
			"networkAccess": false,
		},
	}
	if explicitModel {
		turnParams["model"] = model
	}
	if eff != "" {
		codexEff := m.clampVendorEffort("codex", model, eff)
		turnParams["effort"] = codexEff
		if codexEff == "none" {
			turnParams["summary"] = "none"
		} else {
			turnParams["summary"] = "auto"
		}
	} else {
		turnParams["summary"] = "auto"
	}

	turnRaw, err := m.codexRPC.call(ctx, "turn/start", turnParams)
	if err != nil {
		return res, fmt.Errorf("OpenAI Codex RPC turn/start failed: %w", err)
	}
	var turnResp struct {
		Turn struct {
			ID string `json:"id"`
		} `json:"turn"`
		TurnID string `json:"turnId"`
	}
	_ = json.Unmarshal(turnRaw, &turnResp)
	turnID := turnResp.Turn.ID
	if turnID == "" {
		turnID = turnResp.TurnID
	}

	var turnErr error
	select {
	case turnErr = <-th.doneCh:
	case <-ctx.Done():
		turnErr = ctx.Err()
		if turnID != "" {
			ic, icCancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
			_, _ = m.codexRPC.call(ic, "turn/interrupt", map[string]any{
				"threadId": threadID,
				"turnId":   turnID,
			})
			icCancel()
		}
	}
	parser.Flush()
	if turnErr != nil {
		return res, fmt.Errorf("OpenAI Codex plan error: %w", turnErr)
	}
	if res.StopReason == "" {
		if len(res.ToolCalls) > 0 {
			res.StopReason = "tool_use"
		} else {
			res.StopReason = "end_turn"
		}
	}
	onEvent(llm.StreamEvent{Type: "usage", Usage: &res.Usage})
	onEvent(llm.StreamEvent{Type: "done", StopReason: res.StopReason, RouteUsed: res.RouteUsed})
	return res, nil
}
