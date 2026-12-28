package main

import (
	"strings"
	"testing"
)

func TestSeparateProxyFields(t *testing.T) {
	got, err := readProxyFields(strings.NewReader("socks5\n[2001:db8::1]\n1080\nowner@domain\n  a:@%#/  \n"))
	if err != nil || got.Host != "2001:db8::1" || got.Port != 1080 || got.Kind != "socks5" || *got.User != "owner@domain" || *got.Password != "  a:@%#/  " {
		t.Fatal("Bad proxy field round trip")
	}
	for _, bad := range []string{"http\nexample.com\n80\nu\n\xff\n", "https\nexample.com\n443\nu:v\nsecret\n", "bad\nexample.com\n443\nu\nsecret\n", "http\nexample.com\n443\nsecret", "http\nexample.com\n0\nu\nsecret\n", "http\nuser:secret@example.com\n80\n\n\n", "http\nexample.com\n80\n\nsecret\n", "http\nexample.com\n443\nu\nsecret\nextra\n"} {
		if _, err := readProxyFields(strings.NewReader(bad)); err == nil || strings.Contains(err.Error(), "secret") {
			t.Fatal("Malformed input accepted or leaked")
		}
	}
}
