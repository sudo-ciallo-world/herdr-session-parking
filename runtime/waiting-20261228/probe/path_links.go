package main

import (
	"bytes"
	"fmt"
	"strings"
	"unicode"
)

type pathLinkState uint8

const (
	plIdle pathLinkState = iota
	plDrive
	plColon
	plSlash
	plPath
)

type pathRune struct {
	rn  rune
	raw []byte
}

type pathLinker struct {
	state    pathLinkState
	prevRune rune
	quote    rune // '"' or '\'' if path started right after a quote, else 0
	buf      []pathRune
}

func isASCIILetter(rn rune) bool {
	return (rn >= 'A' && rn <= 'Z') || (rn >= 'a' && rn <= 'z')
}

func isPathStartBoundary(prev rune) bool {
	if prev == 0 {
		return true
	}
	if isASCIILetter(prev) || (prev >= '0' && prev <= '9') || prev == '_' || prev == ':' {
		return false
	}
	return true
}

func isStopPunct(rn rune) bool {
	switch rn {
	case '<', '>', '|', '"', '\'', '`', '(', ')', '[', ']', '{', '}',
		'，', '。', '；', '：', '！', '？', '、', '“', '”', '‘', '’',
		'（', '）', '【', '】', '《', '》':
		return true
	}
	return false
}

func isWinPathChar(rn rune, allowSpace bool, quote rune) bool {
	if rn < 0x20 || rn == 0x7f {
		return false
	}
	if quote != 0 && rn == quote {
		return false
	}
	if rn == ' ' {
		return allowSpace
	}
	if unicode.IsSpace(rn) {
		return false
	}
	return !isStopPunct(rn)
}

func isTrailingTrimPunct(rn rune) bool {
	switch rn {
	case '.', ',', ';', ':', '!', '?':
		return true
	}
	return false
}

// stripLineLocation removes trailing :line, :line:col, or #L10-L20 from a path
// for building a Windows file:/// URI (ShellExecute rejects :line suffixes).
func stripLineLocation(p string) string {
	// Handle #L10 or #L10-L20
	if idx := strings.LastIndexByte(p, '#'); idx > 2 {
		frag := p[idx+1:]
		if isLineFragment(frag) {
			p = p[:idx]
		}
	}
	// Handle :line or :line:col (keep drive colon at index 1)
	if idx := strings.LastIndexByte(p, ':'); idx > 2 {
		tail := p[idx+1:]
		if isAllDigits(tail) {
			before := p[:idx]
			if idx2 := strings.LastIndexByte(before, ':'); idx2 > 2 && isAllDigits(before[idx2+1:]) {
				return before[:idx2]
			}
			return before
		}
	}
	return p
}

func isAllDigits(s string) bool {
	if len(s) == 0 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func isLineFragment(s string) bool {
	if len(s) < 2 || (s[0] != 'L' && s[0] != 'l') {
		return false
	}
	rest := s[1:]
	if dash := strings.IndexByte(rest, '-'); dash >= 0 {
		left := rest[:dash]
		right := rest[dash+1:]
		if len(right) > 0 && (right[0] == 'L' || right[0] == 'l') {
			right = right[1:]
		}
		return isAllDigits(left) && isAllDigits(right)
	}
	return isAllDigits(rest)
}

// winPathToFileURL converts a Windows absolute path (file or folder) to a file:/// URI
// compatible with Win32 ShellExecuteW / PathCreateFromUrlW: non-ASCII UTF-8 (e.g. Chinese
// folder/file names) is preserved unencoded, while ASCII unsafe chars are percent-encoded.
func winPathToFileURL(rawPath string) string {
	cleaned := stripLineLocation(strings.TrimSpace(rawPath))
	if len(cleaned) <= 3 || !isASCIILetter(rune(cleaned[0])) || cleaned[1] != ':' || (cleaned[2] != '\\' && cleaned[2] != '/') {
		return ""
	}
	if strings.HasSuffix(cleaned, "...") || strings.HasSuffix(cleaned, "…") {
		return ""
	}
	var b strings.Builder
	b.Grow(len(cleaned) + 16)
	b.WriteString("file:///")
	b.WriteByte(cleaned[0])
	b.WriteByte(':')
	for i := 2; i < len(cleaned); i++ {
		c := cleaned[i]
		if c == '\\' {
			b.WriteByte('/')
			continue
		}
		if c >= 0x80 {
			// Keep UTF-8 bytes of non-ASCII chars unencoded for Win32 PathCreateFromUrlW.
			b.WriteByte(c)
			continue
		}
		if c <= 0x20 || c == '%' || c == '#' || c == '?' || c == '"' ||
			c == '<' || c == '>' || c == '|' || c == '{' || c == '}' ||
			c == '[' || c == ']' || c == '^' || c == '`' {
			fmt.Fprintf(&b, "%%%02X", c)
			continue
		}
		b.WriteByte(c)
	}
	return b.String()
}

func looksLikeQuotedCommand(s string) bool {
	if !strings.ContainsRune(s, ' ') {
		return false
	}
	lower := strings.ToLower(s)
	for _, marker := range []string{" --", " -", " | ", " && ", "; ", ".exe ", ".cmd ", ".bat ", ".ps1 ", ".py ", ".js ", ".mjs "} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

func (pl *pathLinker) resetBoundary() {
	pl.prevRune = 0
	pl.quote = 0
}

func (pl *pathLinker) emitRaw(out *bytes.Buffer) {
	for _, pr := range pl.buf {
		out.Write(pr.raw)
		pl.prevRune = pr.rn
	}
	pl.buf = pl.buf[:0]
	pl.state = plIdle
	pl.quote = 0
}

func (pl *pathLinker) flush(out *bytes.Buffer) {
	if len(pl.buf) == 0 {
		pl.state = plIdle
		pl.quote = 0
		return
	}
	if pl.state != plPath {
		pl.emitRaw(out)
		return
	}

	var rawBuilder strings.Builder
	for _, pr := range pl.buf {
		rawBuilder.WriteRune(pr.rn)
	}
	raw := rawBuilder.String()

	// Reject truncated paths like F:\wor... or F:\wor…
	if strings.HasSuffix(raw, "...") || strings.HasSuffix(raw, "…") || looksLikeQuotedCommand(raw) {
		pl.emitRaw(out)
		return
	}

	// Trim trailing sentence punctuation (keep them outside the OSC 8 span)
	end := len(pl.buf)
	for end > 3 && isTrailingTrimPunct(pl.buf[end-1].rn) {
		end--
	}
	// Also trim trailing spaces if we were inside quotes
	for end > 3 && pl.buf[end-1].rn == ' ' {
		end--
	}
	if end <= 3 {
		pl.emitRaw(out)
		return
	}

	var pathBuilder strings.Builder
	for i := 0; i < end; i++ {
		pathBuilder.WriteRune(pl.buf[i].rn)
	}
	pathStr := pathBuilder.String()
	uri := winPathToFileURL(pathStr)
	if uri == "" {
		pl.emitRaw(out)
		return
	}

	out.WriteString("\x1b]8;;")
	out.WriteString(uri)
	out.WriteString("\x1b\\")
	for i := 0; i < end; i++ {
		out.Write(pl.buf[i].raw)
		pl.prevRune = pl.buf[i].rn
	}
	out.WriteString("\x1b]8;;\x1b\\")
	for i := end; i < len(pl.buf); i++ {
		out.Write(pl.buf[i].raw)
		pl.prevRune = pl.buf[i].rn
	}
	pl.buf = pl.buf[:0]
	pl.state = plIdle
	pl.quote = 0
}

// feed buffers or writes one visible rune. Caller must flush SGR before calling feed
// and must update screenTracker independently.
func (pl *pathLinker) feed(out *bytes.Buffer, rn rune, raw []byte, inOSC8 bool) {
	if inOSC8 {
		if len(pl.buf) > 0 {
			pl.emitRaw(out)
		}
		out.Write(raw)
		pl.prevRune = rn
		return
	}

	// Clone raw bytes since caller's utf8Buf slice will be reused.
	copyRaw := func(b []byte) []byte {
		cp := make([]byte, len(b))
		copy(cp, b)
		return cp
	}

	switch pl.state {
	case plIdle:
		if isASCIILetter(rn) && isPathStartBoundary(pl.prevRune) {
			pl.state = plDrive
			if pl.prevRune == '"' || pl.prevRune == '\'' {
				pl.quote = pl.prevRune
			} else {
				pl.quote = 0
			}
			pl.buf = append(pl.buf[:0], pathRune{rn: rn, raw: copyRaw(raw)})
			return
		}
		out.Write(raw)
		pl.prevRune = rn
		return

	case plDrive:
		if rn == ':' {
			pl.state = plColon
			pl.buf = append(pl.buf, pathRune{rn: rn, raw: copyRaw(raw)})
			return
		}
		pl.emitRaw(out)
		pl.feed(out, rn, raw, inOSC8)
		return

	case plColon:
		if rn == '\\' || rn == '/' {
			pl.state = plSlash
			pl.buf = append(pl.buf, pathRune{rn: rn, raw: copyRaw(raw)})
			return
		}
		pl.emitRaw(out)
		pl.feed(out, rn, raw, inOSC8)
		return

	case plSlash:
		// Reject URL schemes like http:// or file:// (prev was '/', next is '/')
		if rn == '/' {
			pl.emitRaw(out)
			out.Write(raw)
			pl.prevRune = rn
			return
		}
		if isWinPathChar(rn, false, pl.quote) {
			pl.state = plPath
			pl.buf = append(pl.buf, pathRune{rn: rn, raw: copyRaw(raw)})
			return
		}
		pl.emitRaw(out)
		pl.feed(out, rn, raw, inOSC8)
		return

	case plPath:
		if len(pl.buf) < 512 && isWinPathChar(rn, pl.quote != 0, pl.quote) {
			pl.buf = append(pl.buf, pathRune{rn: rn, raw: copyRaw(raw)})
			return
		}
		pl.flush(out)
		pl.feed(out, rn, raw, inOSC8)
		return
	}
}

func updateOSC8State(escBuf []byte, cur bool) bool {
	if !bytes.HasPrefix(escBuf, []byte("\x1b]8;")) {
		return cur
	}
	rest := escBuf[4:]
	// Strip BEL or ST terminator
	if len(rest) > 0 && rest[len(rest)-1] == 0x07 {
		rest = rest[:len(rest)-1]
	} else if len(rest) >= 2 && rest[len(rest)-2] == 0x1b && rest[len(rest)-1] == '\\' {
		rest = rest[:len(rest)-2]
	}
	sep := bytes.IndexByte(rest, ';')
	if sep < 0 {
		return cur
	}
	uri := rest[sep+1:]
	return len(uri) > 0
}
