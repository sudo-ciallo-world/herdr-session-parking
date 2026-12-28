//go:build windows

package main

import (
	"bytes"
	"strings"
	"sync"
	"testing"
	"time"
)

func putLineAt(st *screenTracker, row int, text string) {
	st.curRow = row
	st.curCol = 0
	for _, r := range text {
		st.putRune(r)
	}
}

func TestInspectPromptEmptyMultilineAndPicker(t *testing.T) {
	rule := strings.Repeat("─", 60)

	// 1. Empty prompt box
	st := newScreenTracker(80, 20)
	putLineAt(st, 7, rule)
	putLineAt(st, 8, ">")
	putLineAt(st, 9, rule)
	snap := st.inspectPrompt()
	if !snap.found || !snap.empty || snap.modelPickerOn {
		t.Fatalf("expected empty prompt, got %+v", snap)
	}

	// 2. Multi-line prompt with Chinese text
	st2 := newScreenTracker(80, 20)
	putLineAt(st2, 7, rule)
	putLineAt(st2, 8, "> hello 中文")
	putLineAt(st2, 9, "  第二行 line2")
	putLineAt(st2, 10, rule)
	snap2 := st2.inspectPrompt()
	if !snap2.found || snap2.empty || snap2.modelPickerOn {
		t.Fatalf("expected non-empty prompt, got %+v", snap2)
	}
	if len(snap2.lines) != 2 || snap2.lines[0] != "hello 中文" || snap2.lines[1] != "第二行 line2" {
		t.Fatalf("unexpected lines: %#v", snap2.lines)
	}

	// 3. Switch Model overlay open
	st3 := newScreenTracker(80, 25)
	putLineAt(st3, 4, rule)
	putLineAt(st3, 5, ">")
	putLineAt(st3, 6, rule)
	putLineAt(st3, 7, "Switch Model")
	putLineAt(st3, 9, "  Search:")
	putLineAt(st3, 20, "Keyboard: ↑/↓ Navigate  ←/→ Effort  enter Select  esc Go Back")
	snap3 := st3.inspectPrompt()
	if !snap3.modelPickerOn {
		t.Fatalf("expected modelPickerOn=true, got %+v", snap3)
	}
}

func TestInputTranslatorAltPVariants(t *testing.T) {
	count := 0
	tr := &inputTranslator{onAltP: func() bool { count++; return true }}
	rec := winInputRecord{
		EventType: win32KeyEvent,
		Key: winKeyEventRecord{
			KeyDown: 1, RepeatCount: 1, VirtualKeyCode: vkP, VirtualScanCode: 25,
			UnicodeChar: 'p', ControlKeyState: win32LeftAltPressed,
		},
	}
	if out := tr.translateRecord(rec); len(out) != 0 || count != 1 {
		t.Fatalf("expected Alt+P down handled, out=%q count=%d", out, count)
	}
	rec.Key.KeyDown, rec.Key.ControlKeyState = 0, 0
	if out := tr.translateRecord(rec); len(out) != 0 {
		t.Fatalf("Alt+P key release leaked: %q", out)
	}
	rec.Key.KeyDown, rec.Key.ControlKeyState = 1, win32LeftCtrlPressed
	if out := tr.translateRecord(rec); len(out) == 0 || count != 1 {
		t.Fatalf("Ctrl+P should pass through, out=%q count=%d", out, count)
	}
	// Caps Lock on: Esc+P comes back from ConPTY as Alt+Shift+P with an upper-case P.
	rec.Key.UnicodeChar, rec.Key.ControlKeyState = 'P', win32LeftAltPressed|win32ShiftPressed
	if out := tr.translateRecord(rec); len(out) != 0 || count != 2 {
		t.Fatalf("expected Caps Lock Alt+P handled, out=%q count=%d", out, count)
	}
	rec.Key.KeyDown = 0
	if out := tr.translateRecord(rec); len(out) != 0 {
		t.Fatalf("Caps Lock Alt+P key release leaked: %q", out)
	}
	for _, seq := range []string{"\x1bp", "\x1b[112;3u", "\x1b[112;3:1u", "\x1b[27;3;112~", "\x1b[80;3u", "\x1b[112;67u", "\x1b[112;131u", "\x1b[112:80;196u"} {
		before := count
		var buf bytes.Buffer
		for _, r := range seq {
			buf.Write(tr.emitRawRune(r, 1))
		}
		buf.Write(tr.drainRawBuf(true))
		if buf.Len() != 0 || count != before+1 {
			t.Fatalf("expected %q handled once, out=%q count=%d", seq, buf.String(), count)
		}
	}
}

func TestModelPickerCtrlStashAndRestore(t *testing.T) {
	var mu sync.Mutex
	writes := make(chan string, 8)
	curSnap := promptSnapshot{found: true, empty: false, lines: []string{"帮我修bug", "第二行"}}

	ctrl := newModelPickerCtrl(
		func() promptSnapshot {
			mu.Lock()
			defer mu.Unlock()
			return curSnap
		},
		func(b []byte) error {
			writes <- string(b)
			return nil
		},
	)
	screen := func(s promptSnapshot) {
		mu.Lock()
		curSnap = s
		mu.Unlock()
		ctrl.ScreenChanged()
	}
	expect := func(want string) {
		t.Helper()
		select {
		case got := <-writes:
			if got != want {
				t.Fatalf("got %q, want %q", got, want)
			}
		case <-time.After(time.Second):
			t.Fatalf("timed out waiting for %q", want)
		}
	}
	noWrite := func() {
		t.Helper()
		select {
		case got := <-writes:
			t.Fatalf("premature write %q", got)
		case <-time.After(25 * time.Millisecond):
		}
	}
	ctrl.HandleAltP()
	expect(string(buildClearPromptSeq(2)))
	noWrite()
	screen(promptSnapshot{found: true, empty: true})
	expect("/model")
	screen(promptSnapshot{found: true, lines: []string{"/model"}})
	noWrite()
	screen(promptSnapshot{found: true, lines: []string{"/model"}, modelSuggestion: true})
	expect(string(win32KeyPress(vkReturn, 28, 13, 0)))
	screen(promptSnapshot{modelPickerOn: true})
	noWrite()
	screen(promptSnapshot{found: true, empty: true})
	expect("帮我修bug\x1b[13;2u第二行")
}
