package main

import (
	"os"
	"strings"
	"testing"
)

func TestNestedHerdrDoesNotEchoGraphemeProbe(t *testing.T) {
	const probe = "\x1b[?2027$p"
	const other = "\x1b[?2026$p\x1b[?2027h[?2027;1$y"
	for _, pane := range []string{"", "w8:test"} {
		t.Setenv("HERDR_PANE_ID", pane)
		for i := 0; i <= len(probe); i++ {
			rw := NewRewriter(defaultPalette())
			got := string(rw.Write([]byte("前"+probe[:i]))) + string(rw.Write([]byte(probe[i:]+other+"后")))
			want := "前" + other + "后"
			if pane == "" {
				want = "前" + probe + other + "后"
			}
			if got != want {
				t.Fatalf("pane=%q split=%d got %q want %q", pane, i, got, want)
			}
		}
	}
}

func TestRewriterCodexExactPalette(t *testing.T) {
	rw := NewRewriter(defaultPalette())

	// Heading: bold + 38;5;39 -> bold #a6e3a1 (166,227,161)
	got := string(rw.Write([]byte("  \x1b[0m\x1b[1m\x1b[38;5;39m原因\x1b[0m")))
	if !strings.Contains(got, "\x1b[0;1;38;2;166;227;161m原因\x1b[0m") {
		t.Fatalf("heading mismatch: %q", got)
	}

	// Bold: bold + #e8eaed -> bold #f38ba8 (243,139,168) exact Codex coral pink
	got = string(rw.Write([]byte("\x1b[0m\x1b[1m\x1b[38;2;232;234;237m908 次\x1b[0m")))
	if !strings.Contains(got, "\x1b[0;1;38;2;243;139;168m908 次\x1b[0m") {
		t.Fatalf("bold mismatch: %q", got)
	}

	// Inline code: #8ab4f8 + bg 236 -> #a6e3a1 (166,227,161) exact Codex mint green, no pill bg
	got = string(rw.Write([]byte("\x1b[0m\x1b[38;2;138;180;248m\x1b[48;5;236moutput.log\x1b[0m")))
	if !strings.Contains(got, "\x1b[0;38;2;166;227;161moutput.log\x1b[0m") {
		t.Fatalf("inline code mismatch: %q", got)
	}

	// Link: underline + #8ab4f8 -> Codex blue #63a8f8 (99,168,248), auto-wrapped in OSC 8 file:///
	got = string(rw.Write([]byte("\x1b[0m\x1b[4m\x1b[38;2;138;180;248mF:/gal/test.exe\x1b[0m")))
	if !strings.Contains(got, "\x1b[0;4;38;2;99;168;248m\x1b]8;;file:///F:/gal/test.exe\x1b\\F:/gal/test.exe\x1b]8;;\x1b\\\x1b[0m") {
		t.Fatalf("link mismatch: %q", got)
	}

	// Tool verb: bold yellow #fdd663 -> Codex tool accent blue #63a8f8
	got = string(rw.Write([]byte("\x1b[0m\x1b[1m\x1b[38;2;253;214;99mExplored\x1b[0m")))
	if !strings.Contains(got, "\x1b[0;1;38;2;99;168;248mExplored\x1b[0m") {
		t.Fatalf("tool verb mismatch: %q", got)
	}

	// User prompt echo: bold #8ab4f8 -> off-white #cdd6f4 (not wall-of-blue)
	got = string(rw.Write([]byte("\x1b[0m\x1b[1m\x1b[38;2;138;180;248m> 用户输入\x1b[0m")))
	if !strings.Contains(got, "\x1b[0;1;38;2;205;214;244m> 用户输入\x1b[0m") {
		t.Fatalf("user prompt mismatch: %q", got)
	}

	// Split escape sequence across two chunks
	rw2 := NewRewriter(defaultPalette())
	a := string(rw2.Write([]byte("\x1b[0m\x1b[1m\x1b[38;2;232;")))
	b := string(rw2.Write([]byte("234;237m重点\x1b[0m")))
	if !strings.Contains(a+b, "\x1b[0;1;38;2;243;139;168m重点\x1b[0m") {
		t.Fatalf("split chunk mismatch: %q", a+b)
	}
}

func TestLoadPaletteWithUTF8BOM(t *testing.T) {
	dir := t.TempDir()
	p := dir + `\theme.json`
	bom := "\xef\xbb\xbf" + `{"active":"codex-yellow-head","presets":{"codex-yellow-head":{"bold":"#f38ba8","heading":"#f9e2af","code":"#a6e3a1","link":"#63a8f8","tool":"#63a8f8","user_prompt":"#cdd6f4"}}}`
	if err := os.WriteFile(p, []byte(bom), 0644); err != nil {
		t.Fatal(err)
	}
	pal := loadPalette(p)
	if pal.Heading.r != 249 || pal.Heading.g != 226 || pal.Heading.b != 175 {
		t.Fatalf("expected #f9e2af heading from BOM theme.json, got %+v", pal.Heading)
	}
}
