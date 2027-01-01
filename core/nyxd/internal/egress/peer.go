package egress

import (
	"context"
	"encoding/binary"
	"fmt"
	"net"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"sync"
)

type peerKey struct{}

// peerCheck answers once per connection whether the client runs under the user ID of nyxd.
type peerCheck struct {
	once sync.Once
	conn net.Conn
	err  error
}

func withPeerCheck(ctx context.Context, conn net.Conn) context.Context {
	return context.WithValue(ctx, peerKey{}, &peerCheck{conn: conn})
}

func verifyPeer(ctx context.Context) error {
	pc, _ := ctx.Value(peerKey{}).(*peerCheck)
	if pc == nil {
		return fmt.Errorf("egress: connection has no peer information")
	}
	pc.once.Do(func() {
		uid, err := loopbackPeerUID(pc.conn.RemoteAddr(), pc.conn.LocalAddr(), "/proc/self/net")
		if err == nil && uid != os.Getuid() {
			err = fmt.Errorf("egress: loopback client belongs to user ID %d, not to nyxd", uid)
		}
		pc.err = err
	})
	return pc.err
}

// loopbackPeerUID finds the owner of the client socket of a local TCP connection in the kernel's
// socket table. The kernel fills in the user ID, so a client cannot forge it.
func loopbackPeerUID(client, server net.Addr, procNet string) (int, error) {
	c, err1 := netip.ParseAddrPort(client.String())
	s, err2 := netip.ParseAddrPort(server.String())
	if err1 != nil || err2 != nil {
		return 0, fmt.Errorf("egress: unexpected peer address %s", client)
	}
	// The table can skip an entry while other sockets come and go.
	for range 3 {
		for _, file := range []string{"tcp", "tcp6"} {
			raw, err := os.ReadFile(procNet + "/" + file)
			if err != nil {
				continue
			}
			want4 := procAddr(c, file == "tcp6") + " " + procAddr(s, file == "tcp6")
			for _, line := range strings.Split(string(raw), "\n") {
				f := strings.Fields(line)
				if len(f) > 7 && f[1]+" "+f[2] == want4 {
					return strconv.Atoi(f[7])
				}
			}
		}
	}
	return 0, fmt.Errorf("egress: no socket owner found for %s", client)
}

// procAddr formats an address as /proc/net/tcp does: 32-bit words in host byte order.
func procAddr(ap netip.AddrPort, v6 bool) string {
	addr := ap.Addr().Unmap()
	raw := addr.AsSlice()
	if v6 {
		b := addr.As16()
		raw = b[:]
	}
	var sb strings.Builder
	for i := 0; i+4 <= len(raw); i += 4 {
		fmt.Fprintf(&sb, "%08X", binary.NativeEndian.Uint32(raw[i:]))
	}
	return fmt.Sprintf("%s:%04X", sb.String(), ap.Port())
}
