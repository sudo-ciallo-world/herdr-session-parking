package main

import (
	"regexp"
	"strings"
	"testing"
	"time"
)

var ansiStripRE = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]`)

func stripANSI(s string) string {
	return ansiStripRE.ReplaceAllString(s, "")
}

func TestPendingLineThinkingAndPartialConPTYDiff(t *testing.T) {
	pal := defaultPalette()
	pal.NeoUI = true
	rw := NewRewriterWithSize(pal, 100, 30)

	now := time.Date(2026, 11, 23, 22, 0, 0, 0, time.UTC)
	rw.pui.nowFn = func() time.Time { return now }

	// Frame 1: Full synchronized update with input rule on row 27 and stock pending line on row 26.
	frame1 := "\x1b[?2026h" +
		"\x1b[27;1H" + strings.Repeat("─", 80) +
		"\x1b[26;1H\x1b[0m⣾  \x1b[38;2;154;160;166mThinking...\x1b[0m" +
		"\x1b[28;3H" +
		"\x1b[?2026l"

	out1 := string(rw.Write([]byte(frame1)))

	// Overlay must be injected BEFORE \x1b[?2026l (zero flicker) using relative cursor motion!
	syncEnd := strings.Index(out1, "\x1b[?2026l")
	asidePos := strings.Index(out1, "(0s ⋅ thinking)")
	if syncEnd < 0 || asidePos < 0 || asidePos > syncEnd {
		t.Fatalf("expected pending overlay before sync-end; asidePos=%d syncEnd=%d out=%q", asidePos, syncEnd, out1)
	}
	// Cursor moved up 2 rows (28 -> 26), painted, then moved back down 2 rows to col 3 (\x1b[2B\x1b[3G).
	if !strings.Contains(out1[:asidePos], "\x1b[2A\r") {
		t.Fatalf("expected relative cursor move up 2 rows (\\x1b[2A\\r), got %q", out1[:asidePos])
	}
	if !strings.Contains(out1[asidePos:syncEnd], "\x1b[2B\x1b[3G") {
		t.Fatalf("expected relative cursor restore (\\x1b[2B\\x1b[3G) after overlay, got %q", out1[asidePos:syncEnd])
	}
	// Should contain breathing star (frame 0 is ∙) and one of the night-sky verbs.
	plain1 := stripANSI(out1[strings.LastIndex(out1[:syncEnd], "\x1b[2A\r"):syncEnd])
	if !strings.HasPrefix(plain1, "\r∙ ") || !strings.Contains(plain1, "… (0s ⋅ thinking)") {
		t.Fatalf("unexpected rendered pending line: %q", plain1)
	}

	// Frame 2 (+700ms): ConPTY only updates col 1 spinner rune to ⣷ (does NOT resend "Thinking...").
	now = now.Add(700 * time.Millisecond)
	frame2 := "\x1b[?2026h\x1b[26;1H⣷\x1b[28;3H\x1b[?2026l"
	out2 := string(rw.Write([]byte(frame2)))
	syncEnd2 := strings.Index(out2, "\x1b[?2026l")
	overlay2 := out2[strings.LastIndex(out2[:syncEnd2], "\x1b[2A\r"):syncEnd2]
	plain2 := stripANSI(overlay2)
	// Frame 7 (700ms / 100ms) is bright star ✦!
	if !strings.HasPrefix(plain2, "\r✦ ") || !strings.Contains(plain2, "… (0s ⋅ thinking)") {
		t.Fatalf("expected full clean redraw with ✦ on partial ConPTY update, got %q", plain2)
	}

	// Frame 3 (+65s): Long turn switches to "deep in thought" and warms base color away from pure #4796E3.
	now = now.Add(65 * time.Second)
	frame3 := "\x1b[?2026h\x1b[26;1H⣯\x1b[28;3H\x1b[?2026l"
	out3 := string(rw.Write([]byte(frame3)))
	if !strings.Contains(out3, "(1m 5s ⋅ deep in thought)") {
		t.Fatalf("expected deep in thought after 60s, got %q", stripANSI(out3))
	}

	// Frame 4: Turn completes — ConPTY clears stock 14 chars on row 26.
	// Rewriter MUST wipe remaining tail of our longer pending line with \x1b[2K via relative move.
	frame4 := "\x1b[?2026h\x1b[26;1H              \x1b[28;3H\x1b[?2026l"
	out4 := string(rw.Write([]byte(frame4)))
	if !strings.Contains(out4, "\x1b[2A\r\x1b[0m\x1b[2K") {
		t.Fatalf("expected relative full line clear when pending line disappears, got %q", out4)
	}
	if rw.pui.activeRow != -1 {
		t.Fatalf("expected activeRow == -1 after clear, got %d", rw.pui.activeRow)
	}
}

func TestPendingLineStatesAndRightStatus(t *testing.T) {
	pal := defaultPalette()
	pal.NeoUI = true
	rw := NewRewriterWithSize(pal, 110, 30)
	now := time.Date(2026, 11, 23, 22, 0, 0, 0, time.UTC)
	rw.pui.nowFn = func() time.Time { return now }

	// Running tool + right-aligned artifact status
	frame := "\x1b[25;1H⣾  Running command...          2 artifacts · /artifact to review\x1b[26;1H" + strings.Repeat("─", 80)
	out := string(rw.Write([]byte(frame)))
	if !strings.Contains(out, "(0s ⋅ running)") {
		t.Fatalf("expected running aside, got %q", stripANSI(out))
	}
	if !strings.Contains(out, "2 artifacts · /artifact to review") {
		t.Fatalf("expected right status preserved, got %q", stripANSI(out))
	}

	// Retry state keeps informative message instead of night-sky verb
	now = now.Add(5 * time.Second)
	frameRetry := "\x1b[25;1H\x1b[2K⣷  Model unavailable (attempt 2/3), retrying in 4s"
	outRetry := string(rw.Write([]byte(frameRetry)))
	if !strings.Contains(stripANSI(outRetry), "Model unavailable (attempt 2/3), retrying in 4s") {
		t.Fatalf("expected retry label preserved, got %q", stripANSI(outRetry))
	}
}

func TestToolMarksReplacementAndProseSafety(t *testing.T) {
	pal := defaultPalette()
	pal.NeoUI = true
	rw := NewRewriterWithSize(pal, 100, 30)

	// Completed green tool dot at line lead -> ⋆
	got := string(rw.Write([]byte("\x1b[5;1H\x1b[0;38;2;129;201;149m●\x1b[0m Ran command")))
	if !strings.Contains(got, "⋆") {
		t.Fatalf("expected ● -> ⋆ for green tool dot, got %q", got)
	}

	// Pulsing yellow running dot at col 2 -> ⊹
	got2 := string(rw.Write([]byte("\x1b[6;1H  \x1b[0;38;2;253;214;99m○\x1b[0m Reading file")))
	if !strings.Contains(got2, "⊹") {
		t.Fatalf("expected ○ -> ⊹ for yellow running dot, got %q", got2)
	}

	// Plain uncolored ● inside prose at col 15 -> must NOT be replaced
	got3 := string(rw.Write([]byte("\x1b[7;1H\x1b[0mThis is normal ● prose text")))
	if !strings.Contains(got3, "●") || strings.Contains(got3, "⋆") {
		t.Fatalf("expected uncolored prose ● untouched, got %q", got3)
	}
}

func TestNeoUIDisabledLeavesStockOutputUntouched(t *testing.T) {
	pal := defaultPalette()
	pal.NeoUI = false
	rw := NewRewriterWithSize(pal, 100, 30)

	got := string(rw.Write([]byte("\x1b[26;1H⣾  Thinking...\x1b[5;1H\x1b[38;2;129;201;149m●\x1b[0m")))
	if !strings.Contains(got, "⣾  Thinking...") || !strings.Contains(got, "●") {
		t.Fatalf("expected stock output when NeoUI=false, got %q", got)
	}
	if strings.Contains(got, "⋆") || strings.Contains(got, "thinking)") {
		t.Fatalf("unexpected NeoUI transform when disabled: %q", got)
	}
}
