//go:build windows

package main

import (
	"bytes"
	"fmt"
	"io"
	"strings"
	"syscall"
	"time"
	"unicode/utf16"
	"unicode/utf8"
	"unsafe"
)

const (
	win32KeyEvent        = 0x0001
	win32MouseEvent      = 0x0002
	win32ShiftPressed    = 0x0010
	win32LeftCtrlPressed = 0x0008
	win32RightCtrl       = 0x0004
	win32LeftAltPressed  = 0x0002
	win32RightAlt        = 0x0001
	win32CtrlMask        = win32LeftCtrlPressed | win32RightCtrl
	win32AltMask         = win32LeftAltPressed | win32RightAlt
	vkTab                = 0x0009
	vkReturn             = 0x000D
	waitObject0          = 0x00000000

	mouseLeftButton   = 0x0001 // FROM_LEFT_1ST_BUTTON_PRESSED
	mouseRightButton  = 0x0002 // RIGHTMOST_BUTTON_PRESSED
	mouseMiddleButton = 0x0004 // FROM_LEFT_2ND_BUTTON_PRESSED
	mouseButton4      = 0x0008 // FROM_LEFT_3RD_BUTTON_PRESSED
	mouseButton5      = 0x0010 // FROM_LEFT_4TH_BUTTON_PRESSED
	mouseButtonsMask  = mouseLeftButton | mouseRightButton | mouseMiddleButton | mouseButton4 | mouseButton5

	mouseMoved       = 0x0001 // MOUSE_MOVED
	mouseDoubleClick = 0x0002 // DOUBLE_CLICK
	mouseWheeled     = 0x0004 // MOUSE_WHEELED
	mouseHWheeled    = 0x0008 // MOUSE_HWHEELED

	pasteIdleTimeout          = 35 * time.Millisecond
	pasteFirstCharPeek        = 8 * time.Millisecond
	pasteSplitEnterWindow     = 25 * time.Millisecond
	pasteSplitEnterWait       = 15 * time.Millisecond
	pasteShortSingleLineLimit = 16
)

var (
	procReadConsoleInputW   = kernel32.NewProc("ReadConsoleInputW")
	procWaitForSingleObject = kernel32.NewProc("WaitForSingleObject")
)

type winKeyEventRecord struct {
	KeyDown         int32
	RepeatCount     uint16
	VirtualKeyCode  uint16
	VirtualScanCode uint16
	UnicodeChar     uint16
	ControlKeyState uint32
}

type winMouseEventRecord struct {
	X               int16
	Y               int16
	ButtonState     uint32
	ControlKeyState uint32
	EventFlags      uint32
}

type winInputRecord struct {
	EventType uint16
	_         uint16
	Key       winKeyEventRecord
}

func (r *winInputRecord) mouseEvent() winMouseEventRecord {
	return *(*winMouseEventRecord)(unsafe.Pointer(&r.Key))
}

func newMouseInputRecord(m winMouseEventRecord) winInputRecord {
	rec := winInputRecord{EventType: win32MouseEvent}
	*(*winMouseEventRecord)(unsafe.Pointer(&rec.Key)) = m
	return rec
}

var win32MouseButtons = []struct {
	mask uint32
	sgr  int
}{
	{mouseLeftButton, 0},
	{mouseMiddleButton, 1},
	{mouseRightButton, 2},
	{mouseButton4, 128},
	{mouseButton5, 129},
}

// inputTranslator converts Windows Console INPUT_RECORDs from the outer ConPTY (e.g. Herdr)
// into the inner ConPTY byte stream, translating Shift+Enter into Kitty CSI u (\x1b[13;2u)
// and Win32 MOUSE_EVENT_RECORDs back into SGR mouse sequences (\x1b[<Cb;Cx;CyM / m)
// because:
//  1. ENABLE_VIRTUAL_TERMINAL_INPUT on outer ConPTY strips Shift from Shift+Enter -> plain '\r'.
//  2. Stock agy.exe (charmbracelet/ultraviolet) treats raw Win32 VK_RETURN+SHIFT as plain Enter,
//     whereas Kitty \x1b[13;2u reliably inserts a newline without submitting.
//  3. With ENABLE_VIRTUAL_TERMINAL_INPUT off, outer ConPTY decodes SGR mouse input from Herdr
//     into Win32 MOUSE_EVENT_RECORDs, which must be re-encoded to SGR mouse for inner ConPTY.
type inputTranslator struct {
	highSurrogate    rune
	rawBuf           []byte
	swallowRetUp     bool
	swallowPUp       bool
	prevMouseButtons uint32
	onPlainEnter     func()
	onAltP           func() bool
}

func mouseModifiers(controlKeyState uint32) int {
	mod := 0
	if (controlKeyState & win32ShiftPressed) != 0 {
		mod |= 4
	}
	if (controlKeyState & win32AltMask) != 0 {
		mod |= 8
	}
	if (controlKeyState & win32CtrlMask) != 0 {
		mod |= 16
	}
	return mod
}

func (t *inputTranslator) translateMouseEvent(m winMouseEventRecord) []byte {
	col := int(m.X) + 1
	if col < 1 {
		col = 1
	}
	row := int(m.Y) + 1
	if row < 1 {
		row = 1
	}
	mod := mouseModifiers(m.ControlKeyState)

	if (m.EventFlags & mouseWheeled) != 0 {
		delta := int16(m.ButtonState >> 16)
		if delta == 0 {
			return nil
		}
		cb := 64 // wheel up
		if delta < 0 {
			cb = 65 // wheel down
		}
		return []byte(fmt.Sprintf("\x1b[<%d;%d;%dM", cb|mod, col, row))
	}
	if (m.EventFlags & mouseHWheeled) != 0 {
		delta := int16(m.ButtonState >> 16)
		if delta == 0 {
			return nil
		}
		cb := 67 // wheel right
		if delta < 0 {
			cb = 66 // wheel left
		}
		return []byte(fmt.Sprintf("\x1b[<%d;%d;%dM", cb|mod, col, row))
	}

	cur := m.ButtonState & mouseButtonsMask
	prev := t.prevMouseButtons
	t.prevMouseButtons = cur

	var out bytes.Buffer
	pressed := cur &^ prev
	released := prev &^ cur

	for _, b := range win32MouseButtons {
		if (pressed & b.mask) != 0 {
			fmt.Fprintf(&out, "\x1b[<%d;%d;%dM", b.sgr|mod, col, row)
		}
	}
	for _, b := range win32MouseButtons {
		if (released & b.mask) != 0 {
			fmt.Fprintf(&out, "\x1b[<%d;%d;%dm", b.sgr|mod, col, row)
		}
	}

	// Non-motion button event where a button is still reported pressed (e.g. DOUBLE_CLICK
	// or a new press after an off-window release was missed): still forward the press.
	if (m.EventFlags&mouseMoved) == 0 && pressed == 0 && released == 0 && cur != 0 {
		for _, b := range win32MouseButtons {
			if (cur & b.mask) != 0 {
				fmt.Fprintf(&out, "\x1b[<%d;%d;%dM", b.sgr|mod, col, row)
				break
			}
		}
	}

	if (m.EventFlags & mouseMoved) != 0 {
		base := 3 // hover (no button held) -> 32+3 = 35
		for _, b := range win32MouseButtons {
			if (cur & b.mask) != 0 {
				base = b.sgr
				break
			}
		}
		fmt.Fprintf(&out, "\x1b[<%d;%d;%dM", (base+32)|mod, col, row)
	}

	if out.Len() == 0 {
		return nil
	}
	return out.Bytes()
}

func (t *inputTranslator) translateRecord(rec winInputRecord) []byte {
	if rec.EventType == win32MouseEvent {
		return t.translateMouseEvent(rec.mouseEvent())
	}
	if rec.EventType != win32KeyEvent {
		return nil
	}
	k := rec.Key
	rc := k.RepeatCount
	if rc == 0 {
		rc = 1
	}

	// Shift+Enter (without Ctrl/Alt) -> Kitty \x1b[13;2u (verified to insert newline in agy.exe).
	if k.VirtualKeyCode == vkReturn && (k.ControlKeyState&win32ShiftPressed) != 0 &&
		(k.ControlKeyState&(win32CtrlMask|win32AltMask)) == 0 {
		if k.KeyDown != 0 {
			t.swallowRetUp = true
			return bytes.Repeat([]byte("\x1b[13;2u"), int(rc))
		}
		if t.swallowRetUp {
			t.swallowRetUp = false
			return nil
		}
	}
	if k.VirtualKeyCode == vkReturn && k.KeyDown == 0 && t.swallowRetUp {
		t.swallowRetUp = false
		return nil
	}

	// Alt+Enter (without Ctrl) -> Kitty \x1b[13;3u (newline).
	if k.VirtualKeyCode == vkReturn && (k.ControlKeyState&win32AltMask) != 0 &&
		(k.ControlKeyState&win32CtrlMask) == 0 {
		if k.KeyDown != 0 {
			t.swallowRetUp = true
			return bytes.Repeat([]byte("\x1b[13;3u"), int(rc))
		}
		return nil
	}

	// Some ConPTY versions deliver legacy Esc+p as two separate key records.
	// Feed its unmodified p into the raw decoder if an Esc is already pending.
	if k.VirtualKeyCode == vkP && k.KeyDown != 0 && k.UnicodeChar == 'p' &&
		k.ControlKeyState&(win32AltMask|win32CtrlMask|win32ShiftPressed) == 0 &&
		bytes.Equal(t.rawBuf, []byte{0x1b}) {
		t.swallowPUp = true
		return t.emitRawRune('p', int(rc))
	}

	// Shift is accepted too: some terminals send Caps Lock Alt+P as Esc+P, which ConPTY
	// reports as Alt+Shift+P. agy itself has no Alt+Shift+P binding.
	if k.VirtualKeyCode == vkP && (k.ControlKeyState&win32AltMask) != 0 &&
		(k.ControlKeyState&win32CtrlMask) == 0 {
		if k.KeyDown != 0 {
			if t.onAltP != nil && t.onAltP() {
				t.swallowPUp = true
				return nil
			}
		} else if t.swallowPUp {
			t.swallowPUp = false
			return nil
		}
	}
	if k.VirtualKeyCode == vkP && k.KeyDown == 0 && t.swallowPUp {
		t.swallowPUp = false
		return nil
	}

	// Plain Enter -> notify pending UI turn tracker and forward natively.
	if k.VirtualKeyCode == vkReturn && k.KeyDown != 0 &&
		(k.ControlKeyState&(win32ShiftPressed|win32CtrlMask|win32AltMask)) == 0 {
		if t.onPlainEnter != nil {
			t.onPlainEnter()
		}
	}

	// Real Win32 hardware/virtual key events (vk != 0): forward losslessly via Win32 Input Mode
	// (\x1b[Vk;Sc;Uc;Kd;Cs;Rc_), which OpenConsole conpty.dll decodes directly back into
	// exact KEY_EVENT_RECORDs for agy.exe.
	if k.VirtualKeyCode != 0 {
		kd := 0
		if k.KeyDown != 0 {
			kd = 1
		}
		return []byte(fmt.Sprintf("\x1b[%d;%d;%d;%d;%d;%d_",
			k.VirtualKeyCode, k.VirtualScanCode, k.UnicodeChar, kd, k.ControlKeyState, rc))
	}

	// Synthesized VT/IME/paste characters (vk == 0): decode UTF-16 (including surrogate pairs)
	// and forward as raw UTF-8 bytes so DA1/DSR/OSC replies, Kitty sequences (e.g. Alt+V \x1b[118;3u),
	// bracketed paste, and CJK/emoji IME input pass straight through inner conpty.dll intact.
	if k.KeyDown == 0 || k.UnicodeChar == 0 {
		return nil
	}
	u := rune(k.UnicodeChar)
	if utf16.IsSurrogate(u) {
		if u >= 0xD800 && u <= 0xDBFF {
			t.highSurrogate = u
			return nil
		}
		if u >= 0xDC00 && u <= 0xDFFF && t.highSurrogate != 0 {
			combined := utf16.DecodeRune(t.highSurrogate, u)
			t.highSurrogate = 0
			return t.emitRawRune(combined, int(rc))
		}
		t.highSurrogate = 0
		return nil
	}
	t.highSurrogate = 0
	return t.emitRawRune(u, int(rc))
}

// modOtherShiftEnter is xterm modifyOtherKeys Shift+Enter (\x1b[27;2;13~), which conpty.dll drops
// if forwarded raw to a ReadConsoleInputW child; rewrite it to Kitty \x1b[13;2u as well.
var modOtherShiftEnter = []byte("\x1b[27;2;13~")
var rawAltP = buildRawAltP()

// buildRawAltP lists the Kitty/xterm spellings of Alt+P, with or without Shift,
// Caps Lock (64) and Num Lock (128). With Caps Lock on, Herdr sends code 80 ("P")
// and no lock bit. A bare Esc+P is left out on purpose: it also
// starts a DCS reply from the terminal.
func buildRawAltP() [][]byte {
	seqs := [][]byte{[]byte("\x1bp")}
	for _, shift := range []int{0, 1} {
		for _, lock := range []int{0, 64, 128, 192} {
			mod := 1 + 2 + shift + lock
			for _, code := range []string{"112", "112:80", "80"} {
				seqs = append(seqs, []byte(fmt.Sprintf("\x1b[%s;%du", code, mod)),
					[]byte(fmt.Sprintf("\x1b[%s;%d:1u", code, mod)))
			}
		}
		seqs = append(seqs, []byte(fmt.Sprintf("\x1b[27;%d;112~", 3+shift)), []byte(fmt.Sprintf("\x1b[27;%d;80~", 3+shift)))
	}
	return seqs
}

var watchedKeys = append(append([][]byte(nil), rawAltP...), modOtherShiftEnter)

func (t *inputTranslator) emitRawRune(r rune, repeat int) []byte {
	var tmp [4]byte
	n := utf8.EncodeRune(tmp[:], r)
	for i := 0; i < repeat; i++ {
		t.rawBuf = append(t.rawBuf, tmp[:n]...)
	}
	return t.drainRawBuf(false)
}

func (t *inputTranslator) processRawChunk(chunk []byte) []byte {
	out := bytes.ReplaceAll(chunk, modOtherShiftEnter, []byte("\x1b[13;2u"))
	for _, seq := range rawAltP {
		// The raw decoder runs as bytes arrive; only a complete keystroke
		// triggers the shortcut.
		if t.onAltP != nil && bytes.HasSuffix(out, seq) && t.onAltP() {
			return out[:len(out)-len(seq)]
		}
	}
	return out
}

func (t *inputTranslator) drainRawBuf(force bool) []byte {
	if len(t.rawBuf) == 0 {
		return nil
	}
	// If rawBuf ends with a strict prefix of a watched CSI sequence, wait briefly unless forced.
	if !force {
		maxHold := 0
		for _, seq := range watchedKeys {
			for plen := len(seq) - 1; plen >= 1; plen-- {
				if len(t.rawBuf) >= plen && bytes.Equal(t.rawBuf[len(t.rawBuf)-plen:], seq[:plen]) {
					if plen > maxHold {
						maxHold = plen
					}
					break
				}
			}
		}
		if maxHold > 0 {
			emitLen := len(t.rawBuf) - maxHold
			if emitLen == 0 {
				return nil
			}
			out := append([]byte(nil), t.rawBuf[:emitLen]...)
			t.rawBuf = append(t.rawBuf[:0], t.rawBuf[emitLen:]...)
			return t.processRawChunk(out)
		}
	}
	out := t.processRawChunk(append([]byte(nil), t.rawBuf...))
	t.rawBuf = t.rawBuf[:0]
	return out
}

// isModifierOnlyVK reports virtual key codes that only toggle modifier state
// (e.g. ConPTY's synthesized Shift down/up around uppercase characters in a paste).
func isModifierOnlyVK(vk uint16) bool {
	switch vk {
	case 0x10, 0x11, 0x12, 0x14, 0x90, 0x91, 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5:
		return true
	}
	return false
}

// classifyPasteRecord checks whether rec can belong to a pasted text burst.
// Returns (rune, repeatCount, isPasteChar, isIgnorableInPaste).
func classifyPasteRecord(rec winInputRecord) (rune, int, bool, bool) {
	if rec.EventType == win32MouseEvent {
		return 0, 0, false, false
	}
	if rec.EventType != win32KeyEvent {
		return 0, 0, false, true
	}
	k := rec.Key
	if k.KeyDown == 0 {
		return 0, 0, false, true
	}
	rc := int(k.RepeatCount)
	if rc == 0 {
		rc = 1
	}
	if k.VirtualKeyCode != 0 && k.UnicodeChar == 0 && isModifierOnlyVK(k.VirtualKeyCode) {
		return 0, 0, false, true
	}
	if k.VirtualKeyCode == 0 {
		u := rune(k.UnicodeChar)
		if u == 0 {
			return 0, 0, false, true
		}
		// ESC starts VT/Kitty/OSC sequences and must never be folded into a paste burst.
		if u == 0x1b {
			return 0, 0, false, false
		}
		if u == '\r' || u == '\n' || u == '\t' || u >= 0x20 {
			return u, rc, true, false
		}
		return 0, 0, false, false
	}
	// Real Win32 key events with Ctrl/Alt held are shortcuts, never pasted text.
	if (k.ControlKeyState & (win32CtrlMask | win32AltMask)) != 0 {
		return 0, 0, false, false
	}
	if k.VirtualKeyCode == vkReturn {
		if (k.ControlKeyState & win32ShiftPressed) != 0 {
			return 0, 0, false, false
		}
		return '\r', rc, true, false
	}
	if k.VirtualKeyCode == vkTab {
		if (k.ControlKeyState & win32ShiftPressed) != 0 {
			return 0, 0, false, false
		}
		return '\t', rc, true, false
	}
	if k.UnicodeChar >= 0x20 {
		return rune(k.UnicodeChar), rc, true, false
	}
	return 0, 0, false, false
}

func isPlainEnterDown(rec winInputRecord) bool {
	if rec.EventType != win32KeyEvent {
		return false
	}
	k := rec.Key
	return k.KeyDown != 0 && k.VirtualKeyCode == vkReturn &&
		(k.ControlKeyState&(win32ShiftPressed|win32CtrlMask|win32AltMask)) == 0
}

type pasteAccumulator struct {
	buf                 strings.Builder
	highSurrogate       rune
	prevCR              bool
	totalRunes          int
	newlines            int
	hasTextAfterNewline bool
}

func (p *pasteAccumulator) add(r rune, repeat int) {
	if utf16.IsSurrogate(r) {
		if r >= 0xD800 && r <= 0xDBFF {
			p.highSurrogate = r
			return
		}
		if r >= 0xDC00 && r <= 0xDFFF && p.highSurrogate != 0 {
			combined := utf16.DecodeRune(p.highSurrogate, r)
			p.highSurrogate = 0
			p.addRune(combined, repeat)
			return
		}
		p.highSurrogate = 0
		return
	}
	p.highSurrogate = 0
	p.addRune(r, repeat)
}

func (p *pasteAccumulator) addRune(r rune, repeat int) {
	for i := 0; i < repeat; i++ {
		switch r {
		case '\r':
			p.buf.WriteByte('\n')
			p.prevCR = true
			p.newlines++
			p.totalRunes++
		case '\n':
			if p.prevCR {
				p.prevCR = false
				continue
			}
			p.buf.WriteByte('\n')
			p.newlines++
			p.totalRunes++
		default:
			p.prevCR = false
			if p.newlines > 0 {
				p.hasTextAfterNewline = true
			}
			p.buf.WriteRune(r)
			p.totalRunes++
		}
	}
}

// buildOutput returns the bytes to send to inner ConPTY and whether a plain Enter
// submission should be notified (only for tiny "<5 chars + single trailing Enter" hiccups).
func (p *pasteAccumulator) buildOutput() ([]byte, bool) {
	text := p.buf.String()
	if text == "" {
		return nil, false
	}
	// Guard against an OS stutter batching a short manual reply like "ok" + Enter.
	if p.newlines == 1 && !p.hasTextAfterNewline && p.totalRunes < 6 && strings.HasSuffix(text, "\n") {
		prefix := strings.TrimSuffix(text, "\n")
		var out bytes.Buffer
		out.WriteString(prefix)
		out.WriteString("\x1b[13;28;13;1;0;1_\x1b[13;28;13;0;0;1_")
		return out.Bytes(), true
	}
	// Any multiline paste or >=16-rune burst is wrapped in bracketed paste so agy.exe
	// receives a single atomic tea.PasteMsg (and collapses long pastes cleanly).
	if p.newlines > 0 || p.totalRunes >= pasteShortSingleLineLimit {
		clean := strings.ReplaceAll(text, "\x1b[200~", "")
		clean = strings.ReplaceAll(clean, "\x1b[201~", "")
		var out bytes.Buffer
		out.Grow(len(clean) + 12)
		out.WriteString("\x1b[200~")
		out.WriteString(clean)
		out.WriteString("\x1b[201~")
		return out.Bytes(), false
	}
	// Short single-line bursts (e.g. CJK IME commits like "你好世界") emit raw UTF-8
	// so slash/file autocomplete continues working naturally.
	return []byte(text), false
}

// inputSource abstracts console input reading and waiting for unit testing.
type inputSource interface {
	read() ([]winInputRecord, bool)
	wait(d time.Duration) bool
	now() time.Time
}

type winConsoleSource struct {
	handle syscall.Handle
	recs   [256]winInputRecord
}

func (s *winConsoleSource) read() ([]winInputRecord, bool) {
	var nread uint32
	r1, _, _ := procReadConsoleInputW.Call(
		uintptr(s.handle),
		uintptr(unsafe.Pointer(&s.recs[0])),
		uintptr(len(s.recs)),
		uintptr(unsafe.Pointer(&nread)),
	)
	if r1 == 0 || nread == 0 {
		return nil, false
	}
	return s.recs[:nread], true
}

func (s *winConsoleSource) wait(d time.Duration) bool {
	ms := uint32(d / time.Millisecond)
	r1, _, _ := procWaitForSingleObject.Call(uintptr(s.handle), uintptr(ms))
	return r1 == waitObject0
}

func (s *winConsoleSource) now() time.Time {
	return time.Now()
}

func pumpConsoleInput(stdinHandle syscall.Handle, inFile io.Writer, onPlainEnter func(), onAltP func() bool) {
	pumpConsoleInputFrom(&winConsoleSource{handle: stdinHandle}, inFile, onPlainEnter, onAltP)
}

func pumpConsoleInputFrom(src inputSource, inFile io.Writer, onPlainEnter func(), onAltP func() bool) {
	tr := &inputTranslator{onPlainEnter: onPlainEnter}
	var batch bytes.Buffer
	var writeErr error
	flush := func() {
		if writeErr == nil && batch.Len() > 0 {
			_, writeErr = inFile.Write(batch.Bytes())
		}
		batch.Reset()
	}
	tr.onAltP = func() bool {
		flush()
		return writeErr == nil && onAltP != nil && onAltP()
	}

	emitRecord := func(rec winInputRecord) {
		// A pending raw escape must stay ahead of any following Win32 key or mouse event.
		k := rec.Key
		legacyP := rec.EventType == win32KeyEvent && k.VirtualKeyCode == vkP && k.KeyDown != 0 && k.UnicodeChar == 'p' &&
			k.ControlKeyState&(win32AltMask|win32CtrlMask|win32ShiftPressed) == 0 &&
			bytes.Equal(tr.rawBuf, []byte{0x1b})
		if rec.EventType == win32MouseEvent || (rec.EventType == win32KeyEvent && k.VirtualKeyCode != 0 && !legacyP) {
			batch.Write(tr.drainRawBuf(true))
		}
		if out := tr.translateRecord(rec); len(out) > 0 {
			batch.Write(out)
		}
	}

	var queue []winInputRecord
	lastPrintableAt := time.Time{}

	// drainPasteBurst consumes all contiguous paste records starting at queue,
	// waiting up to pasteIdleTimeout for additional chunks of a large paste.
	drainPasteBurst := func(acc *pasteAccumulator) {
		for {
			consumed := 0
			stopped := false
			for consumed < len(queue) {
				r, rc, isChar, isIgn := classifyPasteRecord(queue[consumed])
				if isChar {
					acc.add(r, rc)
					consumed++
					continue
				}
				if isIgn {
					consumed++
					continue
				}
				stopped = true
				break
			}
			queue = queue[consumed:]
			if stopped {
				break
			}
			if !src.wait(pasteIdleTimeout) {
				break
			}
			more, ok := src.read()
			if !ok {
				break
			}
			queue = append(queue, more...)
		}
		if rem := tr.drainRawBuf(true); len(rem) > 0 {
			batch.Write(rem)
		}
		out, isEnter := acc.buildOutput()
		if len(out) > 0 {
			batch.Write(out)
			if isEnter && onPlainEnter != nil {
				onPlainEnter()
			}
		}
		flush()
		lastPrintableAt = src.now()
	}

	for {
		if len(queue) == 0 {
			recs, ok := src.read()
			if !ok {
				return
			}
			queue = append(queue, recs...)
		}

		// When not mid-escape and the batch contains no raw ESC (which signals VT/Kitty/OSC
		// replies like \x1b[118;3u or \x1b]11;rgb:...), check for a paste burst.
		hasRawEsc := false
		for _, rec := range queue {
			if rec.EventType == win32KeyEvent && rec.Key.KeyDown != 0 && rec.Key.UnicodeChar == 0x1b {
				hasRawEsc = true
				break
			}
		}
		if len(tr.rawBuf) == 0 && !hasRawEsc {
			// Count contiguous pasteable keydowns from the front of queue.
			pasteCount := 0
			firstEnterIdx := -1
			for i, rec := range queue {
				r, _, isChar, isIgn := classifyPasteRecord(rec)
				if isChar {
					pasteCount++
					if r == '\r' && firstEnterIdx < 0 {
						firstEnterIdx = i
					}
					continue
				}
				if isIgn {
					continue
				}
				break
			}

			if pasteCount >= 2 {
				var acc pasteAccumulator
				drainPasteBurst(&acc)
				if writeErr != nil {
					return
				}
				continue
			}

			// ConPTY often delivers the very first character of a paste (e.g. 'P') in its own
			// ReadConsoleInputW call <2ms before the rest of the paste arrives. Peek briefly
			// (8ms for a printable char, or 15ms for a plain Enter right after text) so the
			// first character is folded into the same atomic bracketed paste instead of leaking.
			if pasteCount == 1 {
				peekWait := time.Duration(0)
				if firstEnterIdx >= 0 && isPlainEnterDown(queue[firstEnterIdx]) {
					if !lastPrintableAt.IsZero() && src.now().Sub(lastPrintableAt) <= pasteSplitEnterWindow {
						peekWait = pasteSplitEnterWait
					}
				} else {
					peekWait = pasteFirstCharPeek
				}
				if peekWait > 0 {
					deadline := src.now().Add(peekWait)
					confirmedBurst := false
					for {
						// Recount contiguous pasteable keydowns from front of queue.
						pc := 0
						nonIgnAfter := false
						for _, rec := range queue {
							_, _, isChar, isIgn := classifyPasteRecord(rec)
							if isChar {
								pc++
								if pc >= 2 {
									confirmedBurst = true
									break
								}
								continue
							}
							if !isIgn {
								nonIgnAfter = true
								break
							}
						}
						if confirmedBurst || nonIgnAfter {
							break
						}
						rem := deadline.Sub(src.now())
						if rem <= 0 {
							break
						}
						if !src.wait(rem) {
							break
						}
						more, ok := src.read()
						if !ok {
							break
						}
						queue = append(queue, more...)
					}
					if confirmedBurst {
						var acc pasteAccumulator
						drainPasteBurst(&acc)
						if writeErr != nil {
							return
						}
						continue
					}
				}
			}
		}

		// Normal non-burst processing: process the entire current batch.
		now := src.now()
		for len(queue) > 0 {
			rec := queue[0]
			queue = queue[1:]
			if r, _, isChar, _ := classifyPasteRecord(rec); isChar && r != '\r' && r != '\n' {
				lastPrintableAt = now
			}
			emitRecord(rec)
		}
		// Flush any trailing buffered bytes (e.g., lone ESC key sent as vk=0) at end of batch.
		if rem := tr.drainRawBuf(true); len(rem) > 0 {
			batch.Write(rem)
		}
		flush()
		if writeErr != nil {
			return
		}
	}
}
