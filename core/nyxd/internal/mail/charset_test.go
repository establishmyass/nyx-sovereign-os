package mail

import (
	"crypto/sha3"
	"encoding/hex"
	"strings"
	"testing"
	"unicode/utf8"
)

// Every code of every table must decode exactly as in Python's codecs (see gen_charset_tables.py).
func TestCharsetTablesMatchReference(t *testing.T) {
	for name, want := range charsetDigests {
		var codes [][]byte
		label := name
		switch name {
		case "gb18030", "big5", "shift_jis", "euc-kr":
			for a := 0x81; a <= 0xFE; a++ {
				for b := 0x40; b <= 0xFE; b++ {
					if name == "shift_jis" && a >= 0xA1 && a <= 0xDF {
						continue // single-byte katakana
					}
					codes = append(codes, []byte{byte(a), byte(b)})
				}
			}
		case "gb18030-4byte":
			label = "gb18030"
			for l := 0; l < 39420; l++ {
				codes = append(codes, []byte{byte(0x81 + l/12600), byte(0x30 + l/1260%10), byte(0x81 + l/10%126), byte(0x30 + l%10)})
			}
		default:
			for b := 0x80; b <= 0xFF; b++ {
				codes = append(codes, []byte{byte(b)})
			}
		}
		h := sha3.New256()
		for _, c := range codes {
			if s, ok := decodeCharset(label, c); ok && utf8.RuneCountInString(s) == 1 {
				h.Write(c)
				h.Write([]byte(s))
			}
		}
		if got := hex.EncodeToString(h.Sum(nil)); got != want {
			t.Errorf("%s: table differs from the reference", name)
		}
	}
}

func TestDecodeCharset(t *testing.T) {
	for _, tc := range []struct{ label, hex, want string }{
		{"GBK", "c4e3bac3a3accac0bde7", "你好，世界"},
		{"gb2312", "bbe1d2e9bccdd2aa", "会议纪要"},
		{"x-gbk", "d6d0cec4", "中文"},
		{"GB18030", "9534b235d2b0bcd2208135f4372081308a31", "𠮷野家 ḿ ä"},
		{"big5", "c163c5e9a4a4a4e5a141b35ca55cbb5c", "繁體中文，許功蓋"},
		{"Shift_JIS", "93fa967b8ceab6c5955c8ea6835c", "日本語ｶﾅ表示ソ"},
		{"EUC-JP", "c6fccbdcb8ec8eb68ec5c9bdbca8", "日本語ｶﾅ表示"},
		{"ISO-2022-JP", "1b2442467c4b5c386c1b28422074657374201b2442493d3c281b28420a1b24423c211b2842", "日本語 test 表示\n次"},
		{"ks_c_5601-1987", "c7d1b1b9beee20b8dec0cf", "한국어 메일"},
		{"cp949", "8c63b9e6b0a2c7cf", "똠방각하"},
		{"iso-8859-1", "4772fcdf652c205365f16f72", "Grüße, Señor"},
		{"latin1", "9371756f74656494209620352080", "“quoted” – 5 €"},
		{"ISO-8859-15", "3520a420bd75767265", "5 € œuvre"},
		{"windows-1251", "cff0e8e2e5f2", "Привет"},
		{"KOI8-R", "f0d2c9d7c5d4", "Привет"},
		{"iso8859-2", "5a61bff3b3e62067eab66cb1", "Zażółć gęślą"},
		{"cp1253", "c5ebebe7ede9eadc", "Ελληνικά"},
		{"windows-1254", "dd7374616e62756c20f0", "İstanbul ğ"},
		{"UTF-8", "6e61c3af766520e4bda0e5a5bd", "naïve 你好"},
		{"", "6e61c3af766520e4bda0e5a5bd", "naïve 你好"},
		{"x-unknown", "c4e3bac3cac0bde7", "你好世界"},
		{"", "636166e9206372e86d65", "café crème"},
	} {
		raw, err := hex.DecodeString(tc.hex)
		if err != nil {
			t.Fatal(err)
		}
		if got, ok := decodeCharset(tc.label, raw); got != tc.want || !ok {
			t.Errorf("%q: got %q (clean %v), want %q", tc.label, got, ok, tc.want)
		}
	}
	for label := range charsetAliases {
		for _, raw := range []string{"", "\x81", "\xff\xff\xff", "\x81\x30\x81", "\x1b$B\x21", "\xe3\x32\x9a\x36", "\xfe\x39\xfe\x39"} {
			if s, _ := decodeCharset(label, []byte(raw)); !utf8.ValidString(s) {
				t.Errorf("%q %x: invalid UTF-8 %q", label, raw, s)
			}
		}
	}
	if s, ok := decodeCharset("gbk", []byte("\xc4\xe3\xffA")); s != "你\uFFFDA" || ok {
		t.Errorf("broken byte must not swallow text: %q", s)
	}
}

func TestDecodeHeaderCharsets(t *testing.T) {
	for in, want := range map[string]string{
		"=?GBK?B?xOO6ww==?=":                      "你好",
		"=?gb2312?Q?=C4=E3=BA=C3_x?= <a@b.c>":     "你好 x <a@b.c>",
		"=?GBK?B?xOO6?= =?GBK?B?ww==?=":           "你好", // character split across words
		"=?UTF-8?B?5a6J?= \r\n =?UTF-8?B?5YWo?=":  "安全",
		"Re: =?ISO-8859-1?Q?Gr=FC=DFe?= und mehr": "Re: Grüße und mehr",
		"=?GBK?B?xOM=?= =?windows-1252?Q?=E9?=":   "你é",
		"=?UTF-8?B?!!!?= plain":                   "=?UTF-8?B?!!!?= plain",
		"\xc4\xe3\xba\xc3":                        "你好",
		"=?utf-8*en?Q?hi?=":                       "hi",
	} {
		if got := decodeHeader(in, ""); got != want {
			t.Errorf("%q: got %q, want %q", in, got, want)
		}
	}
}

func TestParseMessageCharsets(t *testing.T) {
	gbk := "\xc4\xe3\xba\xc3"
	for name, tc := range map[string]struct{ raw, want string }{
		"header charset": {"Content-Type: text/plain; charset=GBK\r\n\r\n" + gbk, "你好"},
		"base64":         {"Content-Type: text/plain; charset=\"gb2312\"\r\nContent-Transfer-Encoding: base64\r\n\r\nxOO6ww==\r\n", "你好"},
		"quoted":         {"Content-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nGr=FC=DFe", "Grüße"},
		"html meta":      {"Content-Type: text/html\r\n\r\n<html><head><meta charset=\"gbk\"></head><p>" + gbk + "</p>", "你好"},
		"nested": {"Content-Type: multipart/mixed; boundary=o\r\n\r\n--o\r\nContent-Type: multipart/alternative; boundary=i\r\n\r\n" +
			"--i\r\nContent-Type: text/plain; charset=gbk\r\n\r\n" + gbk + "\r\n--i--\r\n--o--\r\n", "你好"},
	} {
		_, _, subj, _, _, body := parseRFC5322("Subject: =?GBK?B?xOO6ww==?=\r\n" + tc.raw)
		if subj != "你好" || strings.TrimSpace(body) != tc.want {
			t.Errorf("%s: subject %q body %q, want %q", name, subj, body, tc.want)
		}
	}
}
