package mail

import (
	"bytes"
	"compress/gzip"
	_ "embed"
	"encoding/base64"
	"encoding/binary"
	"io"
	"mime/quotedprintable"
	"regexp"
	"strings"
	"sync"
	"unicode/utf8"
)

// Decoding of non-UTF-8 mail. The tables come from gen_charset_tables.py.
// Not supported (shown as U+FFFD or read as the closest supported set): UTF-7, UTF-16, HZ, ISO-2022-KR/CN,
// the HKSCS additions to Big5, and JIS X 0212 in EUC-JP.

//go:embed charset_tables.gz
var charsetTablesGz []byte

var charsetTables = sync.OnceValue(func() map[string][]uint16 {
	zr, err := gzip.NewReader(bytes.NewReader(charsetTablesGz))
	if err != nil {
		panic("mail: embedded charset tables: " + err.Error())
	}
	raw, err := io.ReadAll(zr)
	if err != nil {
		panic("mail: embedded charset tables: " + err.Error())
	}
	out := make(map[string][]uint16)
	for len(raw) > 0 {
		name := string(raw[1 : 1+raw[0]])
		raw = raw[1+len(name):]
		cells := make([]uint16, binary.LittleEndian.Uint16(raw))
		raw = raw[2:]
		prev := uint16(0)
		for i := range cells {
			prev += binary.LittleEndian.Uint16(raw[2*i:])
			cells[i] = prev
		}
		raw = raw[2*len(cells):]
		out[name] = cells
	}
	return out
})

var charsetAliases = map[string]string{
	"": "", "utf8": "utf-8", "unicode-1-1-utf-8": "utf-8",
	"ascii": "us-ascii", "ansi-x3.4-1968": "us-ascii",
	// Like browsers: mail labelled Latin-1 often contains windows-1252 punctuation.
	"us-ascii": "windows-1252", "iso-8859-1": "windows-1252", "latin1": "windows-1252", "l1": "windows-1252",
	"latin2": "iso-8859-2", "latin5": "iso-8859-9", "latin9": "iso-8859-15", "latin-9": "iso-8859-15",
	"iso-8859-8-i": "iso-8859-8", "tis-620": "windows-874",
	"koi8": "koi8-r", "cp866": "ibm866", "mac": "macintosh", "x-mac-roman": "macintosh",
	"gbk": "gb18030", "gb2312": "gb18030", "x-gbk": "gb18030", "cp936": "gb18030", "ms936": "gb18030",
	"windows-936": "gb18030", "gb-2312-80": "gb18030", "euc-cn": "gb18030", "x-euc-cn": "gb18030", "chinese": "gb18030",
	"big5-hkscs": "big5", "cp950": "big5", "ms950": "big5", "windows-950": "big5", "cn-big5": "big5", "x-x-big5": "big5",
	"shift-jis": "shift_jis", "sjis": "shift_jis", "x-sjis": "shift_jis", "ms-kanji": "shift_jis",
	"cp932": "shift_jis", "ms932": "shift_jis", "windows-31j": "shift_jis",
	"euckr": "euc-kr", "ks-c-5601-1987": "euc-kr", "ks-c-5601-1989": "euc-kr", "ksc5601": "euc-kr", "ksc-5601": "euc-kr",
	"korean": "euc-kr", "cp949": "euc-kr", "ms949": "euc-kr", "windows-949": "euc-kr", "uhc": "euc-kr",
	"eucjp": "euc-jp", "x-euc-jp": "euc-jp", "iso-2022-jp-ms": "iso-2022-jp", "cp50220": "iso-2022-jp",
}

func canonicalCharset(label string) string {
	l := strings.ToLower(strings.Trim(strings.TrimSpace(label), `"'`))
	l, _, _ = strings.Cut(l, "*") // RFC 2231 language suffix
	l = strings.ReplaceAll(l, "_", "-")
	if n, ok := strings.CutPrefix(l, "iso8859-"); ok {
		l = "iso-8859-" + n
	}
	if n, ok := strings.CutPrefix(l, "cp125"); ok {
		l = "windows-125" + n
	}
	for i := 0; i < 2; i++ {
		if a, ok := charsetAliases[l]; ok {
			l = a
		}
	}
	return l
}

// decodeCharset converts raw to UTF-8. Undefined codes become U+FFFD; clean reports that there were none.
// An empty or unknown label is guessed: valid UTF-8 first, then GB18030, then windows-1252.
func decodeCharset(label string, raw []byte) (text string, clean bool) {
	cs := canonicalCharset(label)
	switch cs {
	case "utf-8":
		return strings.ToValidUTF8(string(raw), "\uFFFD"), utf8.Valid(raw)
	case "gb18030", "big5", "shift_jis", "euc-kr", "euc-jp", "iso-2022-jp":
		return decodeMultiByte(cs, raw)
	}
	if t := charsetTables()[cs]; len(t) == 128 {
		return decodeSingleByte(t, raw)
	}
	if utf8.Valid(raw) {
		return string(raw), true
	}
	if s, ok := decodeMultiByte("gb18030", raw); ok {
		return s, true
	}
	return decodeSingleByte(charsetTables()["windows-1252"], raw)
}

func decodeSingleByte(table []uint16, raw []byte) (string, bool) {
	var sb strings.Builder
	sb.Grow(len(raw) + len(raw)/2)
	clean := true
	for _, b := range raw {
		r := rune(b)
		if b >= 0x80 {
			if r = rune(table[b-0x80]); r == 0 {
				r, clean = utf8.RuneError, false
			}
		}
		sb.WriteRune(r)
	}
	return sb.String(), clean
}

// pair looks up a two-byte code in a table of lead 0x81..0xFE by trail 0x40..0xFE.
func pair(table []uint16, a, b byte) rune {
	if a < 0x81 || a > 0xFE || b < 0x40 || b > 0xFE {
		return 0
	}
	return rune(table[int(a-0x81)*191+int(b-0x40)])
}

// jisPair looks up a JIS X 0208 code (both bytes 0x21..0x7E) through the Shift_JIS table.
func jisPair(table []uint16, a, b byte) rune {
	if a < 0x21 || a > 0x7E || b < 0x21 || b > 0x7E {
		return 0
	}
	lead := (a-0x21)/2 + 0x81
	if lead > 0x9F {
		lead += 0x40
	}
	trail := b + 0x7E
	if a%2 == 1 {
		if trail = b + 0x1F; trail >= 0x7F {
			trail++
		}
	}
	return pair(table, lead, trail)
}

func decodeMultiByte(cs string, raw []byte) (string, bool) {
	tables := charsetTables()
	table := tables[cs]
	if cs == "euc-jp" || cs == "iso-2022-jp" {
		table = tables["shift_jis"]
	}
	var sb strings.Builder
	sb.Grow(len(raw) + len(raw)/2)
	clean := true
	mode := byte('B') // ISO-2022-JP: 'B' ASCII, 'I' katakana, '$' two-byte
	for i := 0; i < len(raw); {
		b := raw[i]
		next := byte(0)
		if i+1 < len(raw) {
			next = raw[i+1]
		}
		if cs == "iso-2022-jp" {
			if b == 0x1B && i+2 < len(raw) {
				if next == '$' && (raw[i+2] == '@' || raw[i+2] == 'B') {
					mode, i = '$', i+3
					continue
				}
				if next == '(' && strings.IndexByte("BJI", raw[i+2]) >= 0 {
					if mode = 'B'; raw[i+2] == 'I' {
						mode = 'I'
					}
					i += 3
					continue
				}
			}
			switch {
			case b == '\r' || b == '\n':
				mode = 'B' // every line starts in ASCII
			case mode == '$' && b > 0x20 && b < 0x7F:
				if r := jisPair(table, b, next); r != 0 {
					sb.WriteRune(r)
					i += 2
					continue
				}
				b = 0xFF
			case mode == 'I' && b > 0x20 && b < 0x60:
				sb.WriteRune(0xFF61 + rune(b-0x21))
				i++
				continue
			}
		}
		if b < 0x80 {
			sb.WriteByte(b)
			i++
			continue
		}
		r, size := rune(0), 1
		switch cs {
		case "euc-jp":
			if b == 0x8E && next >= 0xA1 && next <= 0xDF {
				r, size = 0xFF61+rune(next-0xA1), 2
			} else if b >= 0xA1 && next >= 0xA1 {
				r, size = jisPair(table, b-0x80, next-0x80), 2
			} else if b == 0x8F && i+2 < len(raw) && next >= 0xA1 && raw[i+2] >= 0xA1 {
				size = 3 // JIS X 0212, no table
			}
		case "shift_jis":
			if b >= 0xA1 && b <= 0xDF {
				r = 0xFF61 + rune(b-0xA1)
			} else if r = pair(table, b, next); r != 0 {
				size = 2
			}
		case "gb18030":
			if next >= 0x30 && next <= 0x39 {
				r, size = gb4(tables["gb18030-ranges"], raw[i:])
			} else if b == 0x80 {
				r = '€' // GBK as written by Windows
			} else if r = pair(table, b, next); r != 0 {
				size = 2
			}
		case "big5", "euc-kr":
			if r = pair(table, b, next); r != 0 {
				size = 2
			}
		}
		if r == 0 {
			r, clean = utf8.RuneError, false
			// An unassigned pair is one bad character, but an ASCII trail byte must survive.
			if size == 1 && next >= 0x80 && cs != "iso-2022-jp" {
				size = 2
			}
		}
		sb.WriteRune(r)
		i += size
	}
	return sb.String(), clean
}

// gb4 decodes a four-byte GB18030 code; size is 1 if it is not one.
func gb4(ranges []uint16, p []byte) (rune, int) {
	if len(p) < 4 || p[0] < 0x81 || p[0] > 0xFE || p[2] < 0x81 || p[2] > 0xFE || p[3] < 0x30 || p[3] > 0x39 {
		return 0, 1
	}
	lin := ((int(p[0]-0x81)*10+int(p[1]-0x30))*126+int(p[2]-0x81))*10 + int(p[3]-0x30)
	if lin >= 189000 {
		if r := rune(0x10000 + lin - 189000); r <= utf8.MaxRune {
			return r, 4
		}
		return 0, 4
	}
	r := rune(0)
	for i := 0; i+1 < len(ranges) && int(ranges[i]) <= lin; i += 2 {
		if r = rune(ranges[i+1]); r != 0 {
			r += rune(lin - int(ranges[i]))
		}
	}
	if lin >= 39420 {
		r = 0
	}
	return r, 4
}

var encodedWordRe = regexp.MustCompile(`=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=`)

// decodeHeader decodes RFC 2047 words in any supported charset. Neighbouring words of the same charset are joined
// before conversion, because many mailers split multi-byte characters across words. Raw 8-bit headers are read as fallback.
func decodeHeader(h, fallback string) string {
	if !utf8.ValidString(h) {
		h, _ = decodeCharset(fallback, []byte(h))
	}
	words := encodedWordRe.FindAllStringSubmatchIndex(h, -1)
	if words == nil {
		return h
	}
	var out strings.Builder
	var pending []byte
	pendingCS := ""
	flush := func() {
		if len(pending) > 0 {
			s, _ := decodeCharset(pendingCS, pending)
			out.WriteString(s)
			pending = nil
		}
	}
	end, prevWord := 0, false
	for _, m := range words {
		between := h[end:m[0]]
		raw, ok := decodeWord(h[m[4]:m[5]], h[m[6]:m[7]])
		if !ok {
			flush()
			out.WriteString(h[end:m[1]])
			end, prevWord = m[1], false
			continue
		}
		if !prevWord || strings.TrimSpace(between) != "" {
			flush()
			out.WriteString(between)
		}
		if cs := canonicalCharset(h[m[2]:m[3]]); cs != pendingCS {
			flush()
			pendingCS = cs
		}
		pending = append(pending, raw...)
		end, prevWord = m[1], true
	}
	flush()
	out.WriteString(h[end:])
	return out.String()
}

func decodeWord(enc, text string) ([]byte, bool) {
	if strings.EqualFold(enc, "b") {
		raw, err := base64.RawStdEncoding.DecodeString(strings.TrimRight(text, "="))
		return raw, err == nil
	}
	raw, err := io.ReadAll(quotedprintable.NewReader(strings.NewReader(strings.ReplaceAll(text, "_", "=20"))))
	return raw, err == nil
}

var metaCharsetRe = regexp.MustCompile(`(?i)<meta[^>]+charset\s*=\s*["']?\s*([a-z0-9_:.-]+)`)

// decodeBody converts a text part to UTF-8, looking at an HTML <meta> charset if the header names none.
func decodeBody(raw []byte, charset string, isHTML bool) string {
	if strings.TrimSpace(charset) == "" && isHTML {
		if m := metaCharsetRe.FindSubmatch(raw[:min(len(raw), 4096)]); m != nil {
			charset = string(m[1])
		}
	}
	s, _ := decodeCharset(charset, raw)
	return s
}
