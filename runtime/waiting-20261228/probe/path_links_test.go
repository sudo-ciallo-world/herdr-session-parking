package main

import (
	"strings"
	"testing"
)

func TestRewriterAutoLinksLocalPaths(t *testing.T) {
	rw := NewRewriter(defaultPalette())

	// HTML file + folder + Chinese path + punctuation + https URL (not falsely linked) + truncated ellipsis
	in := "报告在 F:\\work\\research-build\\答题页\\index.html，目录 F:\\work\\debug+dev；看 https://example.com 和 F:\\wor...\r\n"
	got := string(rw.Write([]byte(in)))

	wantHTML := "\x1b]8;;file:///F:/work/research-build/答题页/index.html\x1b\\F:\\work\\research-build\\答题页\\index.html\x1b]8;;\x1b\\"
	wantDir := "\x1b]8;;file:///F:/work/debug+dev\x1b\\F:\\work\\debug+dev\x1b]8;;\x1b\\"
	if !strings.Contains(got, wantHTML) {
		t.Fatalf("missing HTML link:\ngot:  %q\nwant: %q", got, wantHTML)
	}
	if !strings.Contains(got, wantDir) {
		t.Fatalf("missing folder link:\ngot:  %q\nwant: %q", got, wantDir)
	}
	if strings.Contains(got, "file:///s:/") {
		t.Fatalf("falsely linked https:// as drive path: %q", got)
	}
	if strings.Contains(got, "file:///F:/wor\x1b\\") || strings.Contains(got, "file:///F:/wor...") {
		t.Fatalf("falsely linked truncated ellipsis path: %q", got)
	}
}

func TestRewriterPreservesExistingOSC8AndLineSuffix(t *testing.T) {
	rw := NewRewriter(defaultPalette())

	// Existing OSC 8 link must not get double-wrapped
	existing := "\x1b]8;;file:///F:/work/debug+dev/AGENTS.md\x1b\\F:\\work\\debug+dev\\AGENTS.md\x1b]8;;\x1b\\ 和 F:\\work\\debug+dev\\AGENTS.md:42"
	got := string(rw.Write([]byte(existing)))
	if strings.Count(got, "\x1b]8;;file:///F:/work/debug+dev/AGENTS.md\x1b\\") != 2 {
		t.Fatalf("expected exactly 2 OSC 8 opens (1 existing + 1 auto), got: %q", got)
	}
	if strings.Contains(got, ":42\x1b\\") {
		t.Fatalf("line suffix :42 should be stripped from file:/// URI: %q", got)
	}
}

func TestRewriterQuotedSpacePathAndSyncSplit(t *testing.T) {
	rw := NewRewriter(defaultPalette())

	// Quoted path with spaces
	got := string(rw.Write([]byte(`打开 "C:\Users\user\Documents\New project 2\test #1.html"`)))
	want := "\x1b]8;;file:///C:/Users/user/Documents/New%20project%202/test%20%231.html\x1b\\C:\\Users\\user\\Documents\\New project 2\\test #1.html\x1b]8;;\x1b\\"
	if !strings.Contains(got, want) {
		t.Fatalf("missing quoted space path link:\ngot:  %q\nwant: %q", got, want)
	}

	// Path split across two Write chunks inside Synchronized Output (?2026h ... ?2026l)
	rw2 := NewRewriter(defaultPalette())
	a := string(rw2.Write([]byte("\x1b[?2026hF:\\work\\research-")))
	b := string(rw2.Write([]byte("build\\agy-codex-colors\\demo.html\x1b[?2026l")))
	wantSync := "\x1b]8;;file:///F:/work/research-build/agy-codex-colors/demo.html\x1b\\F:\\work\\research-build\\agy-codex-colors\\demo.html\x1b]8;;\x1b\\"
	if !strings.Contains(a+b, wantSync) {
		t.Fatalf("sync-split path not linked:\ngot:  %q\nwant: %q", a+b, wantSync)
	}

	// Single letter outside sync update must flush immediately (no typing lag)
	rw3 := NewRewriter(defaultPalette())
	typed := string(rw3.Write([]byte("a")))
	if typed != "a" {
		t.Fatalf("single typed letter was held back: %q", typed)
	}
}
