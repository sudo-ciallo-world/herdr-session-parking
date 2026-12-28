//go:build windows

package main

import (
	"bytes"
	"strings"
	"testing"
	"time"
	"unsafe"
)

func TestInputTranslatorShiftEnterAndKeys(t *testing.T) {
	enterCount := 0
	tr := &inputTranslator{onPlainEnter: func() { enterCount++ }}

	// 1. Shift+Enter down -> Kitty \x1b[13;2u, does NOT trigger onPlainEnter
	out := tr.translateRecord(winInputRecord{
		EventType: win32KeyEvent,
		Key: winKeyEventRecord{
			KeyDown: 1, RepeatCount: 1, VirtualKeyCode: vkReturn, VirtualScanCode: 28,
			UnicodeChar: '\r', ControlKeyState: REDACTED,
		},
	})
	if string(out) != "\x1b[13;2u" {
		t.Fatalf("expected Kitty Shift+Enter \\x1b[13;2u, got %q", string(out))
	}
	if enterCount != 0 {
		t.Fatalf("Shift+Enter must not trigger onPlainEnter, count=%d", enterCount)
	}
	// Matching Shift+Enter key-up is swallowed cleanly
	outUp := tr.translateRecord(winInputRecord{
		EventType: win32KeyEvent,
		Key: winKeyEventRecord{
			KeyDown: 0, RepeatCount: 1, VirtualKeyCode: vkReturn, VirtualScanCode: 28,
			UnicodeChar: '\r', ControlKeyState: REDACTED,
		},
	})
	if len(outUp) != 0 {
		t.Fatalf("expected matching Shift+Enter key-up swallowed, got %q", string(outUp))
	}

	// 2. Plain Enter -> triggers onPlainEnter and emits Win32 input record
	outPlain := tr.translateRecord(winInputRecord{
		EventType: win32KeyEvent,
		Key: winKeyEventRecord{
			KeyDown: 1, RepeatCount: 1, VirtualKeyCode: vkReturn, VirtualScanCode: 28,
			UnicodeChar: '\r', ControlKeyState: 0,
		},
	})
	if string(outPlain) != "\x1b[13;28;13;1;0;1_" || enterCount != 1 {
		t.Fatalf("unexpected plain enter: out=%q count=%d", string(outPlain), enterCount)
	}

	// 3. Kitty Alt+V (\x1b[118;3u) arriving as vk=0 chars passes through intact
	var kittyBuf bytes.Buffer
	for _, r := range "\x1b[118;3u" {
		kittyBuf.Write(tr.translateRecord(winInputRecord{
			EventType: win32KeyEvent,
			Key:       winKeyEventRecord{KeyDown: 1, RepeatCount: 1, UnicodeChar: uint16(r)},
		}))
	}
	kittyBuf.Write(tr.drainRawBuf(true))
	if kittyBuf.String() != "\x1b[118;3u" {
		t.Fatalf("expected Alt+V passthrough, got %q", kittyBuf.String())
	}

	// 4. modifyOtherKeys Shift+Enter (\x1b[27;2;13~) arriving as vk=0 chars rewrites to \x1b[13;2u
	var modBuf bytes.Buffer
	for _, r := range "\x1b[27;2;13~" {
		modBuf.Write(tr.translateRecord(winInputRecord{
			EventType: win32KeyEvent,
			Key:       winKeyEventRecord{KeyDown: 1, RepeatCount: 1, UnicodeChar: uint16(r)},
		}))
	}
	modBuf.Write(tr.drainRawBuf(true))
	if modBuf.String() != "\x1b[13;2u" {
		t.Fatalf("expected modifyOtherKeys Shift+Enter rewritten to \\x1b[13;2u, got %q", modBuf.String())
	}

	// 5. Chinese + Emoji UTF-16 surrogate pair via vk=0
	var imeBuf bytes.Buffer
	for _, u := range []uint16{'中', '文', 0xD83D, 0xDE00} { // "中文😀"
		imeBuf.Write(tr.translateRecord(winInputRecord{
			EventType: win32KeyEvent,
			Key:       winKeyEventRecord{KeyDown: 1, RepeatCount: 1, UnicodeChar: u},
		}))
	}
	imeBuf.Write(tr.drainRawBuf(true))
	if imeBuf.String() != "中文😀" {
		t.Fatalf("expected 中文😀, got %q", imeBuf.String())
	}
}

type fakeBatch struct {
	delay time.Duration
	recs  []winInputRecord
}

type fakeInputSource struct {
	batches []fakeBatch
	idx     int
	curTime time.Time
}

func (f *fakeInputSource) read() ([]winInputRecord, bool) {
	if f.idx >= len(f.batches) {
		return nil, false
	}
	b := f.batches[f.idx]
	f.idx++
	f.curTime = f.curTime.Add(b.delay)
	return b.recs, true
}

func (f *fakeInputSource) wait(d time.Duration) bool {
	if f.idx >= len(f.batches) {
		f.curTime = f.curTime.Add(d)
		return false
	}
	if f.batches[f.idx].delay <= d {
		return true
	}
	f.curTime = f.curTime.Add(d)
	return false
}

func (f *fakeInputSource) now() time.Time {
	return f.curTime
}

func mkWinKey(vk uint16, ch uint16, down int32, mod uint32) winInputRecord {
	return winInputRecord{
		EventType: win32KeyEvent,
		Key: winKeyEventRecord{
			KeyDown: down, RepeatCount: 1, VirtualKeyCode: vk, VirtualScanCode: 1,
			UnicodeChar: ch, ControlKeyState: mod,
		},
	}
}

func mkHerdrPasteRecords(s string) []winInputRecord {
	var out []winInputRecord
	for _, r := range s {
		switch {
		case r == '\r' || r == '\n':
			out = append(out, mkWinKey(vkReturn, '\r', 1, 0), mkWinKey(vkReturn, '\r', 0, 0))
		case r >= 'A' && r <= 'Z':
			out = append(out,
				mkWinKey(0x10, 0, 1, REDACTED),
				mkWinKey(uint16(r), uint16(r), 1, REDACTED),
				mkWinKey(uint16(r), uint16(r), 0, REDACTED),
				mkWinKey(0x10, 0, 0, 0),
			)
		case r >= 0x20 && r < 0x7f:
			out = append(out, mkWinKey(uint16(r), uint16(r), 1, 0), mkWinKey(uint16(r), uint16(r), 0, 0))
		default:
			if r > 0xFFFF {
				r1 := uint16(((r - 0x10000) >> 10) + 0xD800)
				r2 := uint16(((r - 0x10000) & 0x3FF) + 0xDC00)
				out = append(out, mkWinKey(0, r1, 1, 0), mkWinKey(0, r2, 1, 0))
			} else {
				out = append(out, mkWinKey(0, uint16(r), 1, 0))
			}
		}
	}
	return out
}

type recordingWriter struct {
	writes []string
}

func (w *recordingWriter) Write(p []byte) (int, error) {
	w.writes = append(w.writes, string(p))
	return len(p), nil
}

func TestPumpMultilinePasteBecomesSingleBracketedPaste(t *testing.T) {
	src := &fakeInputSource{
		curTime: time.Unix(1000, 0),
		batches: []fakeBatch{
			{delay: 0, recs: mkHerdrPasteRecords("LINE_1\r中文第二行😀\r")},
			{delay: 5 * time.Millisecond, recs: mkHerdrPasteRecords("LINE_3")},
		},
	}
	var rw recordingWriter
	enterCount := 0
	pumpConsoleInputFrom(src, &rw, func() { enterCount++ }, nil)

	if enterCount != 0 {
		t.Fatalf("multiline paste must not trigger onPlainEnter, got %d", enterCount)
	}
	want := "\x1b[200~LINE_1\n中文第二行😀\nLINE_3\x1b[201~"
	if len(rw.writes) != 1 || rw.writes[0] != want {
		t.Fatalf("expected 1 atomic bracketed paste write %q, got %#v", want, rw.writes)
	}
}

func TestPumpSplitBatchEnterInPasteDoesNotSubmit(t *testing.T) {
	src := &fakeInputSource{
		curTime: time.Unix(1000, 0),
		batches: []fakeBatch{
			{delay: 0, recs: mkHerdrPasteRecords("a")},
			{delay: 2 * time.Millisecond, recs: []winInputRecord{mkWinKey(vkReturn, '\r', 1, 0), mkWinKey(vkReturn, '\r', 0, 0)}},
			{delay: 2 * time.Millisecond, recs: mkHerdrPasteRecords("b")},
		},
	}
	var rw recordingWriter
	enterCount := 0
	pumpConsoleInputFrom(src, &rw, func() { enterCount++ }, nil)

	if enterCount != 0 {
		t.Fatalf("split-batch paste must not submit, enterCount=%d writes=%#v", enterCount, rw.writes)
	}
	joined := strings.Join(rw.writes, "")
	if joined != "\x1b[200~a\nb\x1b[201~" {
		t.Fatalf("expected split-batch a\\nb folded into single bracketed paste, got %q", joined)
	}
}

func TestPumpSplitFirstCharOfLongPasteDoesNotLeak(t *testing.T) {
	src := &fakeInputSource{
		curTime: time.Unix(1000, 0),
		batches: []fakeBatch{
			{delay: 0, recs: mkHerdrPasteRecords("P")},
			{delay: 2 * time.Millisecond, recs: mkHerdrPasteRecords("ASTE_LINE_1\rPASTE_LINE_2")},
		},
	}
	var rw recordingWriter
	enterCount := 0
	pumpConsoleInputFrom(src, &rw, func() { enterCount++ }, nil)

	if enterCount != 0 {
		t.Fatalf("expected no plain enter, got %d", enterCount)
	}
	want := "\x1b[200~PASTE_LINE_1\nPASTE_LINE_2\x1b[201~"
	if len(rw.writes) != 1 || rw.writes[0] != want {
		t.Fatalf("expected first char folded into single write %q, got %#v", want, rw.writes)
	}
}

func TestPumpNormalTypingAndEnterStillSubmits(t *testing.T) {
	src := &fakeInputSource{
		curTime: time.Unix(1000, 0),
		batches: []fakeBatch{
			{delay: 0, recs: mkHerdrPasteRecords("h")},
			{delay: 80 * time.Millisecond, recs: mkHerdrPasteRecords("i")},
			{delay: 90 * time.Millisecond, recs: []winInputRecord{mkWinKey(vkReturn, '\r', 1, 0), mkWinKey(vkReturn, '\r', 0, 0)}},
		},
	}
	var rw recordingWriter
	enterCount := 0
	pumpConsoleInputFrom(src, &rw, func() { enterCount++ }, nil)

	if enterCount != 1 {
		t.Fatalf("expected manual Enter to trigger onPlainEnter once, got %d", enterCount)
	}
	joined := strings.Join(rw.writes, "")
	if strings.Contains(joined, "\x1b[200~") {
		t.Fatalf("normal typing must not be wrapped in bracketed paste: %q", joined)
	}
}

func TestPumpOSCAndKittyRepliesNotFoldedIntoPaste(t *testing.T) {
	var oscRecs []winInputRecord
	for _, r := range "\x1b]11;rgb:0c0c/0c0c/0c0c\x1b\\" {
		oscRecs = append(oscRecs, mkWinKey(0, uint16(r), 1, 0))
	}
	src := &fakeInputSource{
		curTime: time.Unix(1000, 0),
		batches: []fakeBatch{{delay: 0, recs: oscRecs}},
	}
	var rw recordingWriter
	pumpConsoleInputFrom(src, &rw, nil, nil)

	got := strings.Join(rw.writes, "")
	if got != "\x1b]11;rgb:0c0c/0c0c/0c0c\x1b\\" {
		t.Fatalf("OSC reply corrupted: %q", got)
	}
}

func TestWinInputRecordMouseLayout(t *testing.T) {
	if got := unsafe.Sizeof(winKeyEventRecord{}); got != 16 {
		t.Fatalf("winKeyEventRecord size=%d, want 16", got)
	}
	if got := unsafe.Sizeof(winMouseEventRecord{}); got != 16 {
		t.Fatalf("winMouseEventRecord size=%d, want 16", got)
	}
	if got := unsafe.Sizeof(winInputRecord{}); got != 20 {
		t.Fatalf("winInputRecord size=%d, want 20", got)
	}
	want := winMouseEventRecord{
		X: 42, Y: 17, ButtonState: mouseLeftButton, ControlKeyState: REDACTED, EventFlags: mouseDoubleClick,
	}
	rec := newMouseInputRecord(want)
	if got := rec.mouseEvent(); got != want {
		t.Fatalf("mouseEvent round-trip mismatch: got %+v, want %+v", got, want)
	}
}

func TestTranslateMouseEventsToSGR(t *testing.T) {
	tr := &inputTranslator{}

	cases := []struct {
		name string
		ev   winMouseEventRecord
		want string
	}{
		{
			name: "left press 0-based (4,53) -> 1-based (5,54)",
			ev:   winMouseEventRecord{X: 4, Y: 53, ButtonState: mouseLeftButton},
			want: "\x1b[<0;5;54M",
		},
		{
			name: "left drag motion",
			ev:   winMouseEventRecord{X: 9, Y: 53, ButtonState: mouseLeftButton, EventFlags: mouseMoved},
			want: "\x1b[<32;10;54M",
		},
		{
			name: "left release",
			ev:   winMouseEventRecord{X: 9, Y: 53, ButtonState: 0},
			want: "\x1b[<0;10;54m",
		},
		{
			name: "middle press and release (Win32 bit 0x4 -> SGR 1)",
			ev:   winMouseEventRecord{X: 11, Y: 20, ButtonState: mouseMiddleButton},
			want: "\x1b[<1;12;21M",
		},
		{
			name: "middle release",
			ev:   winMouseEventRecord{X: 11, Y: 20, ButtonState: 0},
			want: "\x1b[<1;12;21m",
		},
		{
			name: "right press (Win32 bit 0x2 -> SGR 2)",
			ev:   winMouseEventRecord{X: 11, Y: 20, ButtonState: mouseRightButton},
			want: "\x1b[<2;12;21M",
		},
		{
			name: "right release",
			ev:   winMouseEventRecord{X: 11, Y: 20, ButtonState: 0},
			want: "\x1b[<2;12;21m",
		},
		{
			name: "hover motion without buttons",
			ev:   winMouseEventRecord{X: 14, Y: 7, ButtonState: 0, EventFlags: mouseMoved},
			want: "\x1b[<35;15;8M",
		},
		{
			name: "vertical wheel up",
			ev:   winMouseEventRecord{X: 10, Y: 19, ButtonState: 0x00800000, EventFlags: mouseWheeled},
			want: "\x1b[<64;11;20M",
		},
		{
			name: "vertical wheel down",
			ev:   winMouseEventRecord{X: 10, Y: 19, ButtonState: 0xff800000, EventFlags: mouseWheeled},
			want: "\x1b[<65;11;20M",
		},
		{
			name: "horizontal wheel left",
			ev:   winMouseEventRecord{X: 10, Y: 19, ButtonState: 0xff800000, EventFlags: mouseHWheeled},
			want: "\x1b[<66;11;20M",
		},
		{
			name: "horizontal wheel right",
			ev:   winMouseEventRecord{X: 10, Y: 19, ButtonState: 0x00800000, EventFlags: mouseHWheeled},
			want: "\x1b[<67;11;20M",
		},
		{
			name: "double click with Alt modifier",
			ev:   winMouseEventRecord{X: 6, Y: 53, ButtonState: mouseLeftButton, ControlKeyState: win32LeftAltPressed, EventFlags: mouseDoubleClick},
			want: "\x1b[<8;7;54M",
		},
		{
			name: "double click release with Alt modifier",
			ev:   winMouseEventRecord{X: 6, Y: 53, ButtonState: 0, ControlKeyState: win32LeftAltPressed},
			want: "\x1b[<8;7;54m",
		},
		{
			name: "Shift+Ctrl+Left click with high coordinates (>223)",
			ev:   winMouseEventRecord{X: 250, Y: 299, ButtonState: mouseLeftButton, ControlKeyState: REDACTED | win32LeftCtrlPressed},
			want: "\x1b[<20;251;300M",
		},
		{
			name: "Shift+Ctrl+Left release",
			ev:   winMouseEventRecord{X: 250, Y: 299, ButtonState: 0, ControlKeyState: REDACTED | win32LeftCtrlPressed},
			want: "\x1b[<20;251;300m",
		},
		{
			name: "negative coordinates clamp to (1,1)",
			ev:   winMouseEventRecord{X: -3, Y: -1, ButtonState: mouseLeftButton},
			want: "\x1b[<0;1;1M",
		},
		{
			name: "press while still tracked down (missed off-window release)",
			ev:   winMouseEventRecord{X: 2, Y: 3, ButtonState: mouseLeftButton},
			want: "\x1b[<0;3;4M",
		},
		{
			name: "final release",
			ev:   winMouseEventRecord{X: 2, Y: 3, ButtonState: 0},
			want: "\x1b[<0;3;4m",
		},
	}

	for _, tc := range cases {
		got := string(tr.translateRecord(newMouseInputRecord(tc.ev)))
		if got != tc.want {
			t.Fatalf("%s: got %q, want %q", tc.name, got, tc.want)
		}
	}
}

func TestPumpMouseClickNotSwallowedByPastePeekAndPreservesCtrlShiftBackspace(t *testing.T) {
	// Typing 'a' followed 2ms later by a Win32 mouse click must NOT swallow the click
	// inside the 8ms pasteFirstCharPeek window, and Ctrl+Shift+Backspace must pass through untouched.
	src := &fakeInputSource{
		curTime: time.Unix(1000, 0),
		batches: []fakeBatch{
			{delay: 0, recs: mkHerdrPasteRecords("a")},
			{delay: 2 * time.Millisecond, recs: []winInputRecord{
				newMouseInputRecord(winMouseEventRecord{X: 6, Y: 53, ButtonState: mouseLeftButton}),
				newMouseInputRecord(winMouseEventRecord{X: 6, Y: 53, ButtonState: 0}),
			}},
			{delay: 50 * time.Millisecond, recs: []winInputRecord{
				mkWinKey(vkBack, 0, 1, win32LeftCtrlPressed|REDACTED),
				mkWinKey(vkBack, 0, 0, win32LeftCtrlPressed|REDACTED),
			}},
		},
	}
	var rw recordingWriter
	pumpConsoleInputFrom(src, &rw, nil, nil)

	joined := strings.Join(rw.writes, "")
	if !strings.Contains(joined, "\x1b[<0;7;54M\x1b[<0;7;54m") {
		t.Fatalf("mouse click was lost or corrupted: %q", joined)
	}
	wantCSBS := "\x1b[8;1;0;1;24;1_\x1b[8;1;0;0;24;1_"
	if !strings.Contains(joined, wantCSBS) {
		t.Fatalf("Ctrl+Shift+Backspace corrupted: got %q, want substring %q", joined, wantCSBS)
	}
	if strings.Contains(joined, "\x1b[200~") {
		t.Fatalf("single char + mouse click must not trigger bracketed paste: %q", joined)
	}
}

func TestPumpRawSGRMousePassThrough(t *testing.T) {
	var mouseRecs []winInputRecord
	for _, r := range "\x1b[<0;12;34M\x1b[<0;12;34m" {
		mouseRecs = append(mouseRecs, mkWinKey(0, uint16(r), 1, 0))
	}
	src := &fakeInputSource{
		curTime: time.Unix(1000, 0),
		batches: []fakeBatch{{delay: 0, recs: mouseRecs}},
	}
	var rw recordingWriter
	pumpConsoleInputFrom(src, &rw, nil, nil)

	got := strings.Join(rw.writes, "")
	if got != "\x1b[<0;12;34M\x1b[<0;12;34m" {
		t.Fatalf("raw SGR mouse passthrough corrupted: %q", got)
	}
}
