//go:build windows

package main

import (
	"bytes"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"
)

const (
	vkBack = 0x08
	vkDown = 0x28
	vkE    = 0x45
	vkP    = 0x50
	vkU    = 0x55
	vkY    = 0x59
)

func win32KeyPress(vk, sc, uc, cs int) []byte {
	return []byte(fmt.Sprintf("\x1b[%d;%d;%d;1;%d;1_\x1b[%d;%d;%d;0;%d;1_", vk, sc, uc, cs, vk, sc, uc, cs))
}

type promptSnapshot struct {
	found           bool
	empty           bool
	lines           []string
	modelPickerOn   bool
	modelSuggestion bool
}

// inspectPrompt inspects the shadow screen to determine whether the agy prompt box
// is visible, what text (single or multi-line) is currently inside it, and whether
// the "Switch Model" overlay is currently open.
func (s *screenTracker) inspectPrompt() promptSnapshot {
	var snap promptSnapshot

	// 1. Detect whether the Switch Model overlay is currently rendered.
	switchModelRow := -1
	for r := 0; r < s.rows; r++ {
		trimmed := strings.TrimSpace(s.rowText(r))
		if trimmed == "Switch Model" {
			switchModelRow = r
			break
		}
	}
	if switchModelRow >= 0 {
		for r := switchModelRow + 1; r < s.rows; r++ {
			t := s.rowText(r)
			if strings.Contains(t, "esc Go Back") || strings.Contains(t, "Search:") || strings.Contains(t, "Effort") {
				snap.modelPickerOn = true
				break
			}
		}
	}

	// 2. Locate the prompt box: two horizontal rules enclosing a line starting with '>'.
	// Scan bottom-up so we find the active prompt box (above statusline / overlays).
	var rules []int
	for r := s.rows - 1; r >= 0; r-- {
		if s.hasHorizontalRule(r) {
			rules = append(rules, r)
		}
	}
	for i := 0; i+1 < len(rules); i++ {
		bot := rules[i]
		top := rules[i+1]
		if bot-top < 2 || bot-top > 25 {
			continue
		}
		firstRaw := strings.TrimRight(s.rowText(top+1), " ")
		firstTrimLeft := strings.TrimLeft(firstRaw, " ")
		if !strings.HasPrefix(firstTrimLeft, ">") {
			continue
		}
		// Found the prompt box!
		snap.found = true
		for r := bot + 1; r < s.rows; r++ {
			text := strings.TrimSpace(s.rowText(r))
			if strings.HasPrefix(text, "> /model ") && strings.Contains(text, "Set a model") {
				snap.modelSuggestion = true
				break
			}
		}
		var lines []string
		firstContent := strings.TrimPrefix(firstTrimLeft, ">")
		firstContent = strings.TrimPrefix(firstContent, " ")
		lines = append(lines, firstContent)

		for r := top + 2; r < bot; r++ {
			raw := strings.TrimRight(s.rowText(r), " ")
			if strings.HasPrefix(raw, "  ") {
				raw = raw[2:]
			} else {
				raw = strings.TrimLeft(raw, " ")
			}
			lines = append(lines, raw)
		}
		// Trim trailing empty lines.
		for len(lines) > 0 && lines[len(lines)-1] == "" {
			lines = lines[:len(lines)-1]
		}
		if len(lines) == 0 {
			snap.empty = true
		} else {
			snap.lines = lines
		}
		break
	}

	return snap
}

// modelPickerCtrl runs the native /model menu and keeps subsequent input out
// of the command while it is being prepared.
type modelPickerCtrl struct {
	mu          sync.Mutex
	active      bool
	holding     bool
	pending     []byte
	updates     chan struct{}
	inspectFn   func() promptSnapshot
	writeFn     func([]byte) error
	openTimeout time.Duration
}

func newModelPickerCtrl(inspectFn func() promptSnapshot, writeFn func([]byte) error) *modelPickerCtrl {
	return &modelPickerCtrl{
		inspectFn:   inspectFn,
		writeFn:     writeFn,
		updates:     make(chan struct{}, 1),
		// A fully loaded machine can take several seconds to draw the menu.
		openTimeout: 15 * time.Second,
	}
}

// buildClearPromptSeq returns Win32 Input Mode keystrokes that clear a prompt
// of up to lineCount lines cleanly.
func buildClearPromptSeq(lineCount int) []byte {
	if lineCount < 1 {
		lineCount = 1
	}
	n := lineCount + 2
	var buf bytes.Buffer
	down := win32KeyPress(vkDown, 0x50, 0, 0)
	ctrlE := win32KeyPress(vkE, 18, 5, win32LeftCtrlPressed)
	ctrlU := win32KeyPress(vkU, 22, 21, win32LeftCtrlPressed)
	bs := win32KeyPress(vkBack, 14, 8, 0)
	for i := 0; i < n; i++ {
		buf.Write(down)
	}
	for i := 0; i < n; i++ {
		buf.Write(ctrlE)
		buf.Write(ctrlU)
		buf.Write(bs)
	}
	return buf.Bytes()
}

// buildRestorePromptSeq encodes saved prompt lines using raw UTF-8 + Kitty Shift+Enter
// (\x1b[13;2u) between lines so multi-line text restores cleanly without submitting.
func buildRestorePromptSeq(lines []string) []byte {
	var buf bytes.Buffer
	for i, line := range lines {
		if i > 0 {
			buf.WriteString("\x1b[13;2u")
		}
		buf.WriteString(line)
	}
	return buf.Bytes()
}

func (m *modelPickerCtrl) HandleAltP() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.active {
		m.active, m.holding = true, true
		go m.run()
	}
	return true
}

func (m *modelPickerCtrl) Write(p []byte) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.holding {
		m.pending = append(m.pending, p...)
		return len(p), nil
	}
	if err := m.writeFn(p); err != nil {
		return 0, err
	}
	return len(p), nil
}

func (m *modelPickerCtrl) releaseInput(finish bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.holding = false
	if finish {
		m.active = false
	}
	if len(m.pending) > 0 {
		_ = m.writeFn(m.pending)
		m.pending = nil
	}
}

// ScreenChanged is called under the screen lock, so it only signals the
// controller. It must not inspect the screen or write to the terminal here.
func (m *modelPickerCtrl) ScreenChanged() {
	select {
	case m.updates <- struct{}{}:
	default:
	}
}

func (m *modelPickerCtrl) waitFor(timeout <-chan time.Time, match func(promptSnapshot) bool) bool {
	for {
		if match(m.inspectFn()) {
			return true
		}
		select {
		case <-m.updates:
		case <-timeout:
			return false
		}
	}
}

func (m *modelPickerCtrl) run() {
	defer m.releaseInput(true)
	// Let the last key or paste, flushed before Alt+P, render first.
	time.Sleep(40 * time.Millisecond)
	draft := m.inspectFn()
	if !draft.found || draft.modelPickerOn {
		return
	}
	emptyPrompt := func(s promptSnapshot) bool { return s.found && s.empty && !s.modelPickerOn }
	commandReady := func(s promptSnapshot) bool {
		return s.found && !s.modelPickerOn && len(s.lines) == 1 && s.lines[0] == "/model" && s.modelSuggestion
	}
	timer := time.NewTimer(m.openTimeout)
	defer timer.Stop()

	// For a single rendered line, use AGY's own kill ring to retain trailing
	// spaces and characters that the terminal cannot reconstruct faithfully.
	var clear, restore []byte
	if !draft.empty {
		clear = buildClearPromptSeq(len(draft.lines))
		restore = buildRestorePromptSeq(draft.lines)
		if len(draft.lines) == 1 {
			clear = append(win32KeyPress(vkE, 18, 5, win32LeftCtrlPressed),
				win32KeyPress(vkU, 22, 21, win32LeftCtrlPressed)...)
			restore = win32KeyPress(vkY, 21, 25, win32LeftCtrlPressed)
		}
	}

	submitted := false
	defer func() {
		// Cancel a staged command without replacing the kill-ring entry.
		s := m.inspectFn()
		if !submitted && commandReady(s) {
			_ = m.writeFn(bytes.Repeat(win32KeyPress(vkBack, 14, 8, 0), len("/model")))
			recovery := time.NewTimer(time.Second)
			defer recovery.Stop()
			m.waitFor(recovery.C, emptyPrompt)
		}
		if len(restore) > 0 && emptyPrompt(m.inspectFn()) {
			_ = m.writeFn(restore)
		}
	}()

	if len(clear) > 0 {
		if err := m.writeFn(clear); err != nil || !m.waitFor(timer.C, emptyPrompt) {
			return
		}
	}
	if err := m.writeFn([]byte("/model")); err != nil || !m.waitFor(timer.C, commandReady) {
		return
	}
	if err := m.writeFn(win32KeyPress(vkReturn, 28, 13, 0)); err != nil {
		return
	}
	submitted = true
	if !m.waitFor(timer.C, func(s promptSnapshot) bool { return s.modelPickerOn }) {
		return
	}
	m.releaseInput(false)
	if len(restore) > 0 {
		m.waitFor(nil, emptyPrompt)
	}
}

// lockedWriter serializes writes to the inner ConPTY input pipe.
type lockedWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func (l *lockedWriter) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.w.Write(p)
}
