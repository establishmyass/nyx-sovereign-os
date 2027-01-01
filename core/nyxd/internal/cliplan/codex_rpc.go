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
	"time"

	"nyx.sovereign/core/nyxd/internal/llm"
)

var errFallbackToExec = errors.New("cliplan: codex app-server unsupported, fallback to exec")

const (
	codexSetupTimeout = 5 * time.Second
	// A CLI without a usable app-server is asked again after this time, because an update can add it.
	codexUnsupportedFor = 10 * time.Minute
)

type rpcEnvelope struct {
	ID     json.RawMessage `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *rpcError       `json:"error,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (e *rpcError) Error() string { return fmt.Sprintf("codex rpc error (%d): %s", e.Code, e.Message) }

// codexRPCClient keeps one warm `codex app-server` process (JSON-RPC over stdio) for all sessions.
// Turns of different sessions run at the same time: each has its own thread, and notifications are
// sorted by thread ID. The process runs in an empty directory, never in the vendor home.
type codexRPCClient struct {
	mu               sync.Mutex
	conn             *codexConn
	unsupportedBin   string
	unsupportedUntil time.Time
}

func newCodexRPCClient() *codexRPCClient { return &codexRPCClient{} }

// Close stops the process and ends every running turn.
func (c *codexRPCClient) Close() {
	c.mu.Lock()
	conn := c.conn
	c.conn = nil
	c.unsupportedBin = ""
	c.mu.Unlock()
	if conn != nil {
		conn.stop()
	}
}

func (c *codexRPCClient) markUnsupported(bin string) {
	c.mu.Lock()
	c.unsupportedBin = bin
	c.unsupportedUntil = time.Now().Add(codexUnsupportedFor)
	c.mu.Unlock()
}

// connect returns a ready connection and starts the process when needed. Concurrent callers share
// one start, and a caller that gives up does not stop it for the others.
func (c *codexRPCClient) connect(ctx context.Context, bin string, env []string, execDir string) (*codexConn, error) {
	sig := bin + "|" + strings.Join(env, "\x00")
	c.mu.Lock()
	if c.unsupportedBin == bin && time.Now().Before(c.unsupportedUntil) {
		c.mu.Unlock()
		return nil, errFallbackToExec
	}
	conn := c.conn
	if conn == nil || conn.sig != sig || conn.isClosed() {
		if conn != nil {
			conn.stop()
		}
		var err error
		if conn, err = startCodexConn(bin, sig, env, execDir); err != nil {
			c.conn = nil
			c.mu.Unlock()
			return nil, errFallbackToExec
		}
		c.conn = conn
	}
	c.mu.Unlock()

	select {
	case <-conn.ready:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	if conn.initErr != nil {
		c.drop(conn)
		if !errors.Is(conn.initErr, context.DeadlineExceeded) {
			c.markUnsupported(bin)
		}
		return nil, errFallbackToExec
	}
	return conn, nil
}

// drop stops conn and forgets it, unless another one has already replaced it.
func (c *codexRPCClient) drop(conn *codexConn) {
	c.mu.Lock()
	if c.conn == conn {
		c.conn = nil
	}
	c.mu.Unlock()
	conn.stop()
}

// codexConn is one running app-server process.
type codexConn struct {
	sig     string
	cmd     *exec.Cmd
	stdin   io.WriteCloser
	writeMu sync.Mutex

	ready   chan struct{} // closed after the initialize handshake
	initErr error         // valid once ready is closed
	closed  chan struct{} // closed when the process ended its output

	mu      sync.Mutex
	nextID  int64
	pending map[int64]chan rpcEnvelope
	turns   map[string]*codexTurn
}

// codexTurn queues the notifications of one thread. The goroutine that runs the turn handles them,
// so a slow session holds up neither the reader nor another session, and nothing touches the result
// of a turn after Stop.
type codexTurn struct {
	mu    sync.Mutex
	queue []rpcEnvelope
	wake  chan struct{}
}

func (t *codexTurn) push(env rpcEnvelope) {
	t.mu.Lock()
	t.queue = append(t.queue, env)
	t.mu.Unlock()
	select {
	case t.wake <- struct{}{}:
	default:
	}
}

func (t *codexTurn) take() []rpcEnvelope {
	t.mu.Lock()
	defer t.mu.Unlock()
	q := t.queue
	t.queue = nil
	return q
}

func startCodexConn(bin, sig string, env []string, execDir string) (*codexConn, error) {
	cmd := groupCommand(context.Background(), bin, "app-server")
	cmd.Env = env
	cmd.Dir = execDir
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	c := &codexConn{
		sig:     sig,
		cmd:     cmd,
		stdin:   stdin,
		ready:   make(chan struct{}),
		closed:  make(chan struct{}),
		pending: make(map[int64]chan rpcEnvelope),
		turns:   make(map[string]*codexTurn),
	}
	go func() {
		c.readLoop(stdout)
		_ = killGroup(cmd)
		_ = cmd.Wait()
	}()
	go func() {
		defer close(c.ready)
		ctx, cancel := context.WithTimeout(context.Background(), codexSetupTimeout)
		defer cancel()
		if _, c.initErr = c.call(ctx, "initialize", map[string]any{
			"clientInfo": map[string]any{"name": "nyx", "version": "8.0.0"},
		}); c.initErr == nil {
			c.initErr = c.send(map[string]any{"jsonrpc": "2.0", "method": "initialized", "params": map[string]any{}})
		}
	}()
	return c, nil
}

func (c *codexConn) stop() {
	_ = c.stdin.Close()
	if !c.isClosed() {
		_ = killGroup(c.cmd)
	}
}

func (c *codexConn) isClosed() bool {
	select {
	case <-c.closed:
		return true
	default:
		return false
	}
}

func (c *codexConn) send(payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_, err = c.stdin.Write(append(raw, '\n'))
	return err
}

func (c *codexConn) call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	ch := make(chan rpcEnvelope, 1)
	c.mu.Lock()
	c.nextID++
	id := c.nextID
	c.pending[id] = ch
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
	}()

	// Writing can block while the process does not read, and must not hold up the caller then.
	sendErr := make(chan error, 1)
	go func() {
		sendErr <- c.send(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
	}()
	for {
		select {
		case err := <-sendErr:
			if err != nil {
				return nil, err
			}
			sendErr = nil
		case resp := <-ch:
			if resp.Error != nil {
				return nil, fmt.Errorf("%s: %w", method, resp.Error)
			}
			return resp.Result, nil
		case <-c.closed:
			return nil, errors.New("codex app-server closed")
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func (c *codexConn) readLoop(stdout io.Reader) {
	defer close(c.closed)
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
		switch {
		case len(env.ID) > 0 && env.Method != "":
			// A request of the server, such as an approval for a command on the host: always declined.
			go c.decline(env)
		case len(env.ID) > 0:
			var id int64
			if json.Unmarshal(env.ID, &id) != nil {
				continue
			}
			c.mu.Lock()
			ch := c.pending[id]
			c.mu.Unlock()
			if ch != nil {
				select {
				case ch <- env:
				default:
				}
			}
		case env.Method != "":
			c.route(env)
		}
	}
}

func (c *codexConn) decline(env rpcEnvelope) {
	result := map[string]any{"decision": "decline"}
	if strings.Contains(strings.ToLower(env.Method), "dynamictool") {
		result = map[string]any{"success": false, "errorMessage": "disabled by Nyx sovereign sandbox"}
	}
	_ = c.send(map[string]any{"jsonrpc": "2.0", "id": env.ID, "result": result})
}

// route hands a notification to the turn of its thread. Without a thread ID it can only be assigned
// while a single turn runs.
func (c *codexConn) route(env rpcEnvelope) {
	var p struct {
		ThreadID string `json:"threadId"`
	}
	_ = json.Unmarshal(env.Params, &p)
	c.mu.Lock()
	turn := c.turns[p.ThreadID]
	if p.ThreadID == "" && len(c.turns) == 1 {
		for _, only := range c.turns {
			turn = only
		}
	}
	c.mu.Unlock()
	if turn != nil {
		turn.push(env)
	}
}

func (c *codexConn) addTurn(threadID string) *codexTurn {
	t := &codexTurn{wake: make(chan struct{}, 1)}
	c.mu.Lock()
	c.turns[threadID] = t
	c.mu.Unlock()
	return t
}

func (c *codexConn) removeTurn(threadID string) {
	c.mu.Lock()
	delete(c.turns, threadID)
	c.mu.Unlock()
}

// codexTurnState collects the output of one turn.
type codexTurnState struct {
	saw     streamDeltaFlags
	res     *llm.CompleteResult
	parser  *ToolCallStreamParser
	onEvent func(llm.StreamEvent)
}

func (s *codexTurnState) addThinking(text string) {
	s.saw.thinking = true
	s.res.Thinking += text
	s.onEvent(llm.StreamEvent{Type: "thinking-delta", Delta: text})
}

// handle processes one notification and reports whether the turn has ended.
func (s *codexTurnState) handle(env rpcEnvelope) (done bool, err error) {
	switch env.Method {
	case "item/agentMessage/delta", "item/reasoning/summaryTextDelta", "item/reasoning/textDelta":
		var p struct {
			Delta string `json:"delta"`
		}
		if json.Unmarshal(env.Params, &p) != nil || p.Delta == "" {
			return false, nil
		}
		if env.Method == "item/agentMessage/delta" {
			s.saw.text = true
			s.parser.Feed(p.Delta)
		} else {
			s.addThinking(p.Delta)
		}
	case "item/completed":
		var p struct {
			Item struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"item"`
		}
		if json.Unmarshal(env.Params, &p) != nil || p.Item.Text == "" {
			return false, nil
		}
		switch p.Item.Type {
		case "agentMessage", "agent_message", "message":
			if !s.saw.text {
				s.saw.text = true
				s.parser.Feed(p.Item.Text)
			}
		case "reasoning":
			if !s.saw.thinking {
				s.addThinking(p.Item.Text)
			}
		}
	case "thread/tokenUsage/updated":
		type usage struct {
			InputTokens       int `json:"inputTokens"`
			OutputTokens      int `json:"outputTokens"`
			CachedInputTokens int `json:"cachedInputTokens"`
		}
		var p struct {
			TokenUsage struct {
				Last  *usage `json:"last"`
				Total *usage `json:"total"`
			} `json:"tokenUsage"`
		}
		if json.Unmarshal(env.Params, &p) != nil {
			return false, nil
		}
		u := p.TokenUsage.Last
		if u == nil {
			u = p.TokenUsage.Total
		}
		if u != nil {
			s.res.Usage.InputTokens = u.InputTokens
			s.res.Usage.OutputTokens = u.OutputTokens
			s.res.Usage.CacheReadTokens = u.CachedInputTokens
		}
	case "turn/completed":
		var p struct {
			Turn struct {
				Status string `json:"status"`
				Error  *struct {
					Message string `json:"message"`
				} `json:"error"`
			} `json:"turn"`
		}
		_ = json.Unmarshal(env.Params, &p)
		switch {
		case p.Turn.Error != nil && p.Turn.Error.Message != "":
			return true, errors.New(p.Turn.Error.Message)
		case p.Turn.Status == "failed" || p.Turn.Error != nil:
			return true, errors.New("codex turn failed")
		case p.Turn.Status == "interrupted":
			return true, errors.New("codex turn was interrupted")
		}
		return true, nil
	case "error":
		var p struct {
			Message   string `json:"message"`
			WillRetry bool   `json:"willRetry"`
			Error     struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		if json.Unmarshal(env.Params, &p) != nil || p.WillRetry {
			return false, nil
		}
		if p.Message == "" {
			p.Message = p.Error.Message
		}
		if p.Message != "" {
			return true, errors.New(p.Message)
		}
	}
	return false, nil
}

// objectID reads {"<key>":{"id":...}} or {"<key>Id":...}.
func objectID(raw json.RawMessage, key string) string {
	var m map[string]json.RawMessage
	if json.Unmarshal(raw, &m) != nil {
		return ""
	}
	var obj struct {
		ID string `json:"id"`
	}
	if json.Unmarshal(m[key], &obj) == nil && obj.ID != "" {
		return obj.ID
	}
	var id string
	_ = json.Unmarshal(m[key+"Id"], &id)
	return id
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
	routeModel := "default"
	if explicitModel {
		routeModel = model
	}
	res := llm.CompleteResult{RouteUsed: "codex-plan/" + routeModel}

	conn, err := m.codexRPC.connect(ctx, bin, env, execDir)
	if err != nil {
		return res, err
	}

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
	tsCtx, tsCancel := context.WithTimeout(ctx, codexSetupTimeout)
	tsRaw, err := conn.call(tsCtx, "thread/start", threadParams)
	tsCancel()
	if err != nil {
		if ctx.Err() != nil {
			return res, ctx.Err()
		}
		// Only a clear answer proves that this CLI cannot do it. A timeout can be a busy server.
		var refused *rpcError
		if errors.As(err, &refused) {
			m.codexRPC.markUnsupported(bin)
		}
		return res, errFallbackToExec
	}
	threadID := objectID(tsRaw, "thread")
	if threadID == "" {
		return res, errFallbackToExec
	}

	inputs := []map[string]any{
		{"type": "text", "text": formatTranscript("", req.Messages, nonce, firstForwardedImage(req.Messages))},
	}
	for _, img := range forwardedImages(req.Messages) {
		inputs = append(inputs, map[string]any{
			"type": "image",
			"url":  "data:" + img.MimeType + ";base64," + img.DataB64,
		})
	}
	turnParams := map[string]any{
		"threadId": threadID,
		"input":    inputs,
		"summary":  "auto",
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
		}
	}

	state := &codexTurnState{res: &res, onEvent: onEvent}
	state.parser = NewToolCallStreamParserWithNonce(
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
	turn := conn.addTurn(threadID)
	defer conn.removeTurn(threadID)

	type startReply struct {
		turnID string
		err    error
	}
	// The start runs apart from ctx: after Stop its answer still names the turn to interrupt.
	started := make(chan startReply, 1)
	go func() {
		sctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		raw, err := conn.call(sctx, "turn/start", turnParams)
		started <- startReply{objectID(raw, "turn"), err}
	}()
	turnID := ""
	startPending := started

	var turnErr error
	for finished := false; !finished; {
		for _, n := range turn.take() {
			if finished, turnErr = state.handle(n); finished {
				break
			}
		}
		if finished {
			break
		}
		select {
		case <-turn.wake:
		case reply := <-startPending:
			startPending = nil
			turnID = reply.turnID
			if reply.err != nil {
				finished, turnErr = true, reply.err
			}
		case <-conn.closed:
			// Notifications that arrived before the end still count.
			for _, n := range turn.take() {
				if finished, turnErr = state.handle(n); finished {
					break
				}
			}
			if !finished {
				finished, turnErr = true, errors.New("codex app-server closed")
			}
		case <-ctx.Done():
			finished, turnErr = true, ctx.Err()
			go func(turnID string, pending <-chan startReply) {
				if pending != nil {
					turnID = (<-pending).turnID
				}
				if turnID == "" {
					return
				}
				ictx, cancel := context.WithTimeout(context.Background(), codexSetupTimeout)
				defer cancel()
				_, _ = conn.call(ictx, "turn/interrupt", map[string]any{"threadId": threadID, "turnId": turnID})
			}(turnID, startPending)
		}
	}
	state.parser.Flush()
	if turnErr != nil {
		return res, fmt.Errorf("OpenAI Codex plan error: %w", turnErr)
	}
	if len(res.ToolCalls) > 0 {
		res.StopReason = "tool_use"
	} else {
		res.StopReason = "end_turn"
	}
	onEvent(llm.StreamEvent{Type: "usage", Usage: &res.Usage})
	onEvent(llm.StreamEvent{Type: "done", StopReason: res.StopReason, RouteUsed: res.RouteUsed})
	return res, nil
}
