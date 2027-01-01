package browser

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1" // RFC 6455 WebSocket framing handshake only (not used for security/hashing)
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

// cdpClient is a minimal, zero-dependency RFC 6455 WebSocket JSON-RPC client for Chrome DevTools Protocol.
type cdpClient struct {
	conn    net.Conn
	br      *bufio.Reader
	writeMu sync.Mutex
	pendMu  sync.Mutex
	pending map[int64]chan cdpResponse
	evMu    sync.RWMutex
	onEvent func(method string, params json.RawMessage)
	nextID  atomic.Int64
	closed  atomic.Bool
	done    chan struct{}
}

func (c *cdpClient) SetEventHandler(fn func(method string, params json.RawMessage)) {
	c.evMu.Lock()
	c.onEvent = fn
	c.evMu.Unlock()
}

type cdpRequest struct {
	ID     int64  `json:"id"`
	Method string `json:"method"`
	Params any    `json:"params,omitempty"`
}

type cdpResponse struct {
	ID     int64           `json:"id"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"error,omitempty"`
}

func dialCDP(ctx context.Context, wsURL string) (*cdpClient, error) {
	u, err := url.Parse(wsURL)
	if err != nil {
		return nil, err
	}
	if u.Scheme != "ws" {
		return nil, fmt.Errorf("cdp: expected ws:// local debugging URL, got %q", u.Scheme)
	}
	host := u.Host
	if !strings.Contains(host, ":") {
		host += ":80"
	}
	var d net.Dialer
	conn, err := d.DialContext(ctx, "tcp", host)
	if err != nil {
		return nil, err
	}

	var keyRaw [16]byte
	if _, err := rand.Read(keyRaw[:]); err != nil {
		_ = conn.Close()
		return nil, err
	}
	secKey := base64.StdEncoding.EncodeToString(keyRaw[:])
	reqPath := u.RequestURI()
	if reqPath == "" {
		reqPath = "/"
	}
	handshake := fmt.Sprintf(
		"GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n",
		reqPath, u.Host, secKey,
	)
	_ = conn.SetDeadline(time.Now().Add(8 * time.Second))
	if _, err := io.WriteString(conn, handshake); err != nil {
		_ = conn.Close()
		return nil, err
	}
	br := bufio.NewReaderSize(conn, 64*1024)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodGet})
	if err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("cdp: websocket handshake read failed: %w", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusSwitchingProtocols {
		_ = conn.Close()
		return nil, fmt.Errorf("cdp: websocket upgrade failed with HTTP %d", resp.StatusCode)
	}
	h := sha1.Sum([]byte(secKey + wsGUID))
	wantAccept := base64.StdEncoding.EncodeToString(h[:])
	if strings.TrimSpace(resp.Header.Get("Sec-WebSocket-Accept")) != wantAccept {
		_ = conn.Close()
		return nil, errors.New("cdp: invalid Sec-WebSocket-Accept")
	}
	_ = conn.SetDeadline(time.Time{})

	c := &cdpClient{
		conn:    conn,
		br:      br,
		pending: make(map[int64]chan cdpResponse),
		done:    make(chan struct{}),
	}
	go c.readLoop()
	return c, nil
}

func (c *cdpClient) Close() error {
	if c.closed.Swap(true) {
		return nil
	}
	_ = c.conn.SetWriteDeadline(time.Now().Add(500 * time.Millisecond))
	_ = c.writeFrame(0x8, nil)
	err := c.conn.Close()
	<-c.done
	return err
}

func (c *cdpClient) Call(ctx context.Context, method string, params any, out any) error {
	if c.closed.Load() {
		return errors.New("cdp: connection closed")
	}
	// A cancelled operation (Owner Take-Over) must not reach the browser any more.
	if err := ctx.Err(); err != nil {
		return err
	}
	id := c.nextID.Add(1)
	ch := make(chan cdpResponse, 1)
	c.pendMu.Lock()
	c.pending[id] = ch
	c.pendMu.Unlock()
	defer func() {
		c.pendMu.Lock()
		delete(c.pending, id)
		c.pendMu.Unlock()
	}()

	payload, err := json.Marshal(cdpRequest{ID: id, Method: method, Params: params})
	if err != nil {
		return err
	}
	if err := c.writeFrame(0x1, payload); err != nil {
		return err
	}

	select {
	case resp, ok := <-ch:
		if !ok {
			return errors.New("cdp: connection closed while awaiting response")
		}
		if resp.Error != nil {
			return fmt.Errorf("cdp %s error (%d): %s", method, resp.Error.Code, resp.Error.Message)
		}
		if out != nil && len(resp.Result) > 0 {
			return json.Unmarshal(resp.Result, out)
		}
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (c *cdpClient) writeFrame(opcode byte, payload []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()

	var mask [4]byte
	if _, err := rand.Read(mask[:]); err != nil {
		return err
	}
	n := len(payload)
	hdr := make([]byte, 0, 14)
	hdr = append(hdr, 0x80|(opcode&0x0F))
	switch {
	case n < 126:
		hdr = append(hdr, 0x80|byte(n))
	case n <= 65535:
		hdr = append(hdr, 0x80|126, byte(n>>8), byte(n))
	default:
		var ext [8]byte
		binary.BigEndian.PutUint64(ext[:], uint64(n))
		hdr = append(hdr, 0x80|127)
		hdr = append(hdr, ext[:]...)
	}
	hdr = append(hdr, mask[:]...)
	frame := make([]byte, len(hdr)+n)
	copy(frame, hdr)
	for i := 0; i < n; i++ {
		frame[len(hdr)+i] = payload[i] ^ mask[i&3]
	}
	_, err := c.conn.Write(frame)
	return err
}

func (c *cdpClient) readFrame() (fin bool, opcode byte, payload []byte, err error) {
	var h [2]byte
	if _, err = io.ReadFull(c.br, h[:]); err != nil {
		return false, 0, nil, err
	}
	fin = (h[0] & 0x80) != 0
	opcode = h[0] & 0x0F
	masked := (h[1] & 0x80) != 0
	ln := uint64(h[1] & 0x7F)
	switch ln {
	case 126:
		var ext [2]byte
		if _, err = io.ReadFull(c.br, ext[:]); err != nil {
			return false, 0, nil, err
		}
		ln = uint64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err = io.ReadFull(c.br, ext[:]); err != nil {
			return false, 0, nil, err
		}
		ln = binary.BigEndian.Uint64(ext[:])
	}
	if ln > 32*1024*1024 {
		return false, 0, nil, errors.New("cdp: websocket frame exceeds 32 MiB limit")
	}
	var mask [4]byte
	if masked {
		if _, err = io.ReadFull(c.br, mask[:]); err != nil {
			return false, 0, nil, err
		}
	}
	payload = make([]byte, ln)
	if _, err = io.ReadFull(c.br, payload); err != nil {
		return false, 0, nil, err
	}
	if masked {
		for i := range payload {
			payload[i] ^= mask[i&3]
		}
	}
	return fin, opcode, payload, nil
}

func (c *cdpClient) readLoop() {
	defer func() {
		c.closed.Store(true)
		c.pendMu.Lock()
		for id, ch := range c.pending {
			close(ch)
			delete(c.pending, id)
		}
		c.pendMu.Unlock()
		close(c.done)
	}()

	var frag []byte
	for {
		fin, op, payload, err := c.readFrame()
		if err != nil {
			return
		}
		switch op {
		case 0x9: // Ping
			_ = c.writeFrame(0xA, payload)
			continue
		case 0xA: // Pong
			continue
		case 0x8: // Close
			return
		case 0x0: // Continuation
			frag = append(frag, payload...)
			if !fin {
				continue
			}
			payload = frag
			frag = nil
		case 0x1, 0x2:
			if !fin {
				frag = append(frag[:0], payload...)
				continue
			}
		default:
			continue
		}
		var envelope struct {
			ID     int64           `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params,omitempty"`
			Result json.RawMessage `json:"result,omitempty"`
			Error  *struct {
				Code    int    `json:"code"`
				Message string `json:"message"`
			} `json:"error,omitempty"`
		}
		if json.Unmarshal(payload, &envelope) == nil {
			if envelope.ID != 0 {
				c.pendMu.Lock()
				ch := c.pending[envelope.ID]
				c.pendMu.Unlock()
				if ch != nil {
					select {
					case ch <- cdpResponse{ID: envelope.ID, Result: envelope.Result, Error: envelope.Error}:
					default:
					}
				}
			} else if envelope.Method != "" {
				c.evMu.RLock()
				fn := c.onEvent
				c.evMu.RUnlock()
				if fn != nil {
					go fn(envelope.Method, envelope.Params)
				}
			}
		}
	}
}
