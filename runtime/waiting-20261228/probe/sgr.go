package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync"
	"unicode/utf8"
)

type colorKind uint8

const (
	colorNone colorKind = iota
	colorBasic
	color256
	colorRGB
)

type colorVal struct {
	kind    colorKind
	idx     int
	r, g, b int
}

type sgrState struct {
	bold      bool
	dim       bool
	italic    bool
	underline bool
	blink     bool
	reverse   bool
	strike    bool
	fg        colorVal
	bg        colorVal
}

type Palette struct {
	Bold       colorVal
	Heading    colorVal
	Code       colorVal
	Link       colorVal
	Tool       colorVal
	UserPrompt colorVal
	NeoUI      bool
}

func defaultPalette() Palette {
	// Exact Codex (Catppuccin Mocha) palette verified from live Codex pane w8:pXG:
	//   bold:        #f38ba8 (243, 139, 168) - soft coral pink
	//   heading:     #a6e3a1 (166, 227, 161) - soft mint green
	//   code:        #a6e3a1 (166, 227, 161) - soft mint green (no gray pill)
	//   link/tool:   #63a8f8 ( 99, 168, 248) - Codex accent blue
	//   user_prompt: #cdd6f4 (205, 214, 244) - clean off-white instead of wall-of-blue
	neoUI := os.Getenv("AGY_NEO_UI") != "0"
	return Palette{
		Bold:       colorVal{kind: colorRGB, r: 243, g: 139, b: 168},
		Heading:    colorVal{kind: colorRGB, r: 166, g: 227, b: 161},
		Code:       colorVal{kind: colorRGB, r: 166, g: 227, b: 161},
		Link:       colorVal{kind: colorRGB, r: 99, g: 168, b: 248},
		Tool:       colorVal{kind: colorRGB, r: 99, g: 168, b: 248},
		UserPrompt: colorVal{kind: colorRGB, r: 205, g: 214, b: 244},
		NeoUI:      neoUI,
	}
}

func parseHexColor(s string, fallback colorVal) colorVal {
	s = strings.TrimSpace(strings.TrimPrefix(s, "#"))
	if len(s) != 6 {
		return fallback
	}
	v, err := strconv.ParseUint(s, 16, 32)
	if err != nil {
		return fallback
	}
	return colorVal{
		kind: colorRGB,
		r:    int((v >> 16) & 0xff),
		g:    int((v >> 8) & 0xff),
		b:    int(v & 0xff),
	}
}

type themeFile struct {
	Active  string `json:"active"`
	NeoUI   *bool  `json:"neo_ui,omitempty"`
	Presets map[string]struct {
		Bold       string `json:"bold"`
		Heading    string `json:"heading"`
		Code       string `json:"code"`
		Link       string `json:"link"`
		Tool       string `json:"tool"`
		UserPrompt string `json:"user_prompt"`
	} `json:"presets"`
}

func loadPalette(themePath string) Palette {
	pal := defaultPalette()
	raw, err := os.ReadFile(themePath)
	if err != nil {
		return pal
	}
	raw = bytes.TrimPrefix(raw, []byte{0xef, 0xbb, 0xbf})
	var tf themeFile
	if err := json.Unmarshal(raw, &tf); err != nil {
		return pal
	}
	if tf.NeoUI != nil && os.Getenv("AGY_NEO_UI") == "" {
		pal.NeoUI = *tf.NeoUI
	}
	name := os.Getenv("AGY_COLOR_PRESET")
	if name == "" {
		name = tf.Active
	}
	p, ok := tf.Presets[name]
	if !ok {
		return pal
	}
	pal.Bold = parseHexColor(p.Bold, pal.Bold)
	pal.Heading = parseHexColor(p.Heading, pal.Heading)
	pal.Code = parseHexColor(p.Code, pal.Code)
	pal.Link = parseHexColor(p.Link, pal.Link)
	pal.Tool = parseHexColor(p.Tool, pal.Tool)
	pal.UserPrompt = parseHexColor(p.UserPrompt, pal.UserPrompt)
	return pal
}

type Rewriter struct {
	mu      sync.Mutex
	pal     Palette
	escBuf  []byte
	inEsc   bool
	escType byte
	oscEsc  bool
	utf8Buf []byte
	herdr   bool

	cur      sgrState
	emitted  sgrState
	dirty    bool
	hasState bool

	screen         *screenTracker
	pui            pendingUIState
	onScreenUpdate func()
	inOSC8         bool
	pl             pathLinker
}

func (r *Rewriter) InspectPrompt() promptSnapshot {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.screen.inspectPrompt()
}

func (r *Rewriter) SetOnScreenUpdate(fn func()) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.onScreenUpdate = fn
}

func NewRewriter(pal Palette) *Rewriter {
	return NewRewriterWithSize(pal, 120, 36)
}

func NewRewriterWithSize(pal Palette, cols, rows int) *Rewriter {
	return &Rewriter{
		pal:    pal,
		herdr:  os.Getenv("HERDR_PANE_ID") != "",
		screen: newScreenTracker(cols, rows),
		pui:    newPendingUIState(pal.NeoUI),
	}
}

func (r *Rewriter) Resize(cols, rows int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.screen.resize(cols, rows)
	r.pui.activeRow = -1
}

func (r *Rewriter) NoteUserEnter() {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.pui.activeRow < 0 {
		r.pui.pendingTurnNew = true
	}
}

func writeMoveRel(out *bytes.Buffer, fromRow, toRow, toCol int) {
	if toRow < fromRow {
		fmt.Fprintf(out, "\x1b[%dA", fromRow-toRow)
	} else if toRow > fromRow {
		fmt.Fprintf(out, "\x1b[%dB", toRow-fromRow)
	}
	if toCol <= 0 {
		out.WriteByte('\r')
	} else {
		fmt.Fprintf(out, "\x1b[%dG", toCol+1)
	}
}

func (r *Rewriter) emitPendingOverlay(out *bytes.Buffer, wrapSync bool) {
	if !r.pui.enabled {
		return
	}
	m, found := r.screen.detectPendingRow()
	prev := r.pui.activeRow

	needClearPrev := prev >= 0 && (!found || prev != m.row)
	needDrawCur := found

	if !needClearPrev && !needDrawCur {
		return
	}
	r.pl.flush(out)
	if r.dirty {
		r.flushSGR(out)
	}
	if wrapSync {
		out.WriteString("\x1b[?2026h")
	}

	atRow := r.screen.curRow

	if needClearPrev && prev < r.screen.rows {
		lastCol := r.screen.rowLastNonSpaceCol(prev)
		if lastCol == 0 {
			writeMoveRel(out, atRow, prev, 0)
			out.WriteString("\x1b[0m\x1b[2K")
			atRow = prev
		} else if lastCol < r.screen.cols {
			writeMoveRel(out, atRow, prev, lastCol)
			out.WriteString("\x1b[0m\x1b[K")
			atRow = prev
		}
	}

	if needDrawCur {
		rendered := r.pui.renderPendingLine(m, r.screen.cols)
		writeMoveRel(out, atRow, m.row, 0)
		out.WriteString(rendered)
		atRow = m.row
		r.pui.activeRow = m.row
	} else {
		r.pui.activeRow = -1
	}

	// Restore exact relative cursor position and active SGR state (inline-mode safe!).
	writeMoveRel(out, atRow, r.screen.curRow, r.screen.curCol)
	emitFullSGR(out, r.emitted)

	if wrapSync {
		out.WriteString("\x1b[?2026l")
	}
}

func (r *Rewriter) writeTextRune(out *bytes.Buffer, rn rune, raw []byte) {
	if r.dirty {
		r.flushSGR(out)
	}
	// Tool status marks: replace stock ●/○ at line lead with agy-neo ⋆/⊹ (same width & byte length).
	if r.pui.enabled && (rn == '●' || rn == '○') && r.screen.curCol <= 4 && isToolDotColor(r.cur.fg) {
		r.pl.flush(out)
		if rn == '●' {
			out.WriteString("⋆")
		} else {
			out.WriteString("⊹")
		}
		r.pl.prevRune = rn
	} else {
		r.pl.feed(out, rn, raw, r.inOSC8)
	}
	if r.screen.putRune(rn) && r.pui.activeRow >= r.screen.scrollTop && r.pui.activeRow <= r.screen.scrollBottom {
		if r.pui.activeRow == r.screen.scrollTop {
			r.pui.activeRow = -1
		} else {
			r.pui.activeRow--
		}
	}
}

func (r *Rewriter) flushUTF8(out *bytes.Buffer, force bool) {
	for len(r.utf8Buf) > 0 {
		if !force && !utf8.FullRune(r.utf8Buf) {
			return
		}
		rn, size := utf8.DecodeRune(r.utf8Buf)
		raw := r.utf8Buf[:size]
		r.writeTextRune(out, rn, raw)
		r.utf8Buf = r.utf8Buf[size:]
	}
}

func (r *Rewriter) Write(p []byte) []byte {
	r.mu.Lock()
	defer r.mu.Unlock()

	var out bytes.Buffer
	out.Grow(len(p) + 64)
	r.screen.resetTouched()
	flushedBeforeSyncEnd := false

	for _, b := range p {
		if !r.inEsc {
			if b == 0x1b {
				r.flushUTF8(&out, true)
				r.pl.flush(&out)
				r.inEsc = true
				r.escType = 0
				r.oscEsc = false
				r.escBuf = append(r.escBuf[:0], b)
				continue
			}
			if b < 0x80 && len(r.utf8Buf) == 0 {
				r.writeTextRune(&out, rune(b), []byte{b})
				continue
			}
			r.utf8Buf = append(r.utf8Buf, b)
			r.flushUTF8(&out, false)
			continue
		}

		r.escBuf = append(r.escBuf, b)
		if r.escType == 0 {
			switch b {
			case '[':
				r.escType = '['
				continue
			case ']':
				r.escType = ']'
				continue
			default:
				if r.dirty {
					r.flushSGR(&out)
				}
				r.screen.handleSimpleEsc(b)
				r.pl.resetBoundary()
				out.Write(r.escBuf)
				r.inEsc = false
				continue
			}
		}

		if r.escType == ']' {
			if b == 0x07 || (r.oscEsc && b == '\\') {
				r.inEsc = false
				r.oscEsc = false
				// agy uses our dark theme. An outer Herdr reply to OSC 11 can
				// arrive after startup as editable text inside the nested PTY.
				// Drop only the complete query, never input or color settings.
				if r.herdr && (bytes.Equal(r.escBuf, []byte("\x1b]11;?\a")) ||
					bytes.Equal(r.escBuf, []byte("\x1b]11;?\x1b\\"))) {
					continue
				}
				if r.dirty {
					r.flushSGR(&out)
				}
				r.inOSC8 = updateOSC8State(r.escBuf, r.inOSC8)
				out.Write(r.escBuf)
				continue
			}
			r.oscEsc = (b == 0x1b)
			if len(r.escBuf) > 4096 {
				if r.dirty {
					r.flushSGR(&out)
				}
				out.Write(r.escBuf)
				r.inEsc = false
				r.oscEsc = false
			}
			continue
		}

		if b >= 0x40 && b <= 0x7e {
			// Outer grapheme-mode and row/column replies can reach the editor
			// as text. The wrapper already resizes the inner ConPTY directly.
			if r.herdr && ((b == 'p' && bytes.Equal(r.escBuf, []byte("\x1b[?2027$p"))) ||
				(b == 't' && bytes.Equal(r.escBuf, []byte("\x1b[18t")))) {
				r.inEsc = false
				continue
			}
			if b == 'm' && len(r.escBuf) >= 3 && isPureSGRParams(r.escBuf[2:len(r.escBuf)-1]) {
				r.applySGR(string(r.escBuf[2 : len(r.escBuf)-1]))
				if r.pl.prevRune != '"' && r.pl.prevRune != '\'' {
					r.pl.resetBoundary()
				}
				r.dirty = true
			} else {
				if r.dirty {
					r.flushSGR(&out)
				}
				// Track Synchronized Output (?2026h/?2026l) and cursor visibility (?25l/?25h) so our
				// pending-line overlay lands atomically inside the same frame while the cursor is hidden.
				if bytes.Equal(r.escBuf, []byte("\x1b[?2026h")) {
					r.pui.inSyncUpdate = true
					out.Write(r.escBuf)
				} else if bytes.Equal(r.escBuf, []byte("\x1b[?2026l")) {
					r.emitPendingOverlay(&out, false)
					flushedBeforeSyncEnd = true
					r.pui.inSyncUpdate = false
					out.Write(r.escBuf)
				} else if bytes.Equal(r.escBuf, []byte("\x1b[?25l")) {
					r.pui.cursorHidden = true
					out.Write(r.escBuf)
				} else if bytes.Equal(r.escBuf, []byte("\x1b[?25h")) {
					if !r.pui.inSyncUpdate && !flushedBeforeSyncEnd {
						r.emitPendingOverlay(&out, true)
						flushedBeforeSyncEnd = true
					}
					r.pui.cursorHidden = false
					out.Write(r.escBuf)
				} else {
					scrollDelta, cleared := r.screen.handleCSI(r.escBuf)
					r.pl.resetBoundary()
					if cleared {
						r.pui.activeRow = -1
					} else if scrollDelta != 0 && r.pui.activeRow >= 0 {
						nr := r.pui.activeRow + scrollDelta
						if nr < 0 || nr >= r.screen.rows {
							r.pui.activeRow = -1
						} else {
							r.pui.activeRow = nr
						}
					}
					out.Write(r.escBuf)
				}
			}
			r.inEsc = false
			continue
		}

		if len(r.escBuf) > 256 {
			if r.dirty {
				r.flushSGR(&out)
			}
			out.Write(r.escBuf)
			r.inEsc = false
		}
	}

	if r.dirty && !r.inEsc {
		r.flushSGR(&out)
	}
	if !r.inEsc && !r.pui.inSyncUpdate {
		r.pl.flush(&out)
	}
	if !r.inEsc && len(r.utf8Buf) == 0 && !flushedBeforeSyncEnd && !r.pui.inSyncUpdate && r.screen.anyTouched {
		r.emitPendingOverlay(&out, true)
	}
	if r.onScreenUpdate != nil {
		r.onScreenUpdate()
	}
	return out.Bytes()
}

func isPureSGRParams(b []byte) bool {
	for _, c := range b {
		if (c < '0' || c > '9') && c != ';' && c != ':' {
			return false
		}
	}
	return true
}

func (r *Rewriter) applySGR(params string) {
	if params == "" {
		r.cur = sgrState{}
		return
	}
	parts := strings.Split(params, ";")
	nums := make([]int, len(parts))
	for i, s := range parts {
		if s == "" {
			nums[i] = 0
		} else {
			n, err := strconv.Atoi(s)
			if err != nil {
				return
			}
			nums[i] = n
		}
	}

	for i := 0; i < len(nums); i++ {
		n := nums[i]
		switch {
		case n == 0:
			r.cur = sgrState{}
		case n == 1:
			r.cur.bold = true
		case n == 2:
			r.cur.dim = true
		case n == 3:
			r.cur.italic = true
		case n == 4:
			r.cur.underline = true
		case n == 5:
			r.cur.blink = true
		case n == 7:
			r.cur.reverse = true
		case n == 9:
			r.cur.strike = true
		case n == 22:
			r.cur.bold = false
			r.cur.dim = false
		case n == 23:
			r.cur.italic = false
		case n == 24:
			r.cur.underline = false
		case n == 25:
			r.cur.blink = false
		case n == 27:
			r.cur.reverse = false
		case n == 29:
			r.cur.strike = false
		case n == 39:
			r.cur.fg = colorVal{}
		case n == 49:
			r.cur.bg = colorVal{}
		case (n >= 30 && n <= 37) || (n >= 90 && n <= 97):
			r.cur.fg = colorVal{kind: colorBasic, idx: n}
		case (n >= 40 && n <= 47) || (n >= 100 && n <= 107):
			r.cur.bg = colorVal{kind: colorBasic, idx: n}
		case n == 38 && i+1 < len(nums):
			if nums[i+1] == 5 && i+2 < len(nums) {
				r.cur.fg = colorVal{kind: color256, idx: nums[i+2]}
				i += 2
			} else if nums[i+1] == 2 && i+4 < len(nums) {
				r.cur.fg = colorVal{kind: colorRGB, r: nums[i+2], g: nums[i+3], b: nums[i+4]}
				i += 4
			}
		case n == 48 && i+1 < len(nums):
			if nums[i+1] == 5 && i+2 < len(nums) {
				r.cur.bg = colorVal{kind: color256, idx: nums[i+2]}
				i += 2
			} else if nums[i+1] == 2 && i+4 < len(nums) {
				r.cur.bg = colorVal{kind: colorRGB, r: nums[i+2], g: nums[i+3], b: nums[i+4]}
				i += 4
			}
		}
	}
}

func isHeadingFG(c colorVal) bool {
	if c.kind == color256 && c.idx == 39 {
		return true
	}
	if c.kind == colorRGB && c.r == 0 && c.g == 175 && c.b == 255 {
		return true
	}
	return false
}

func isHeadingH1Pill(fg, bg colorVal) bool {
	fgMatch := (fg.kind == color256 && fg.idx == 228) || (fg.kind == colorRGB && fg.r == 255 && fg.g == 255 && fg.b == 135)
	bgMatch := (bg.kind == color256 && bg.idx == 63) || (bg.kind == colorRGB && bg.r == 95 && bg.g == 95 && bg.b == 255)
	return fgMatch && bgMatch
}

func isDarkDefaultFG(c colorVal) bool {
	return c.kind == colorRGB && c.r == 232 && c.g == 234 && c.b == 237
}

func isDarkBlueFG(c colorVal) bool {
	return c.kind == colorRGB && c.r == 138 && c.g == 180 && c.b == 248
}

func isDarkToolYellowFG(c colorVal) bool {
	return c.kind == colorRGB && c.r == 253 && c.g == 214 && c.b == 99
}

func isDarkCodePillBG(c colorVal) bool {
	if c.kind == color256 && c.idx == 236 {
		return true
	}
	if c.kind == colorRGB && c.r == 48 && c.g == 48 && c.b == 48 {
		return true
	}
	return false
}

func (r *Rewriter) mapState(s sgrState) sgrState {
	// 1. Headings (# / ## / ###): cyan 256(39) or glamour H1 pill -> palette Heading (bold)
	if (isHeadingFG(s.fg) && s.bg.kind == colorNone) || isHeadingH1Pill(s.fg, s.bg) {
		s.fg = r.pal.Heading
		s.bg = colorVal{}
		s.bold = true
		return s
	}
	// 2. Bold (**text**): bold + default white #e8eaed (no bg) -> palette Bold (Codex coral pink #f38ba8)
	if s.bold && !s.dim && !s.underline && !s.reverse && s.bg.kind == colorNone && isDarkDefaultFG(s.fg) {
		s.fg = r.pal.Bold
		return s
	}
	// 3. Inline code (`code`): blue #8ab4f8 on gray pill 256(236) -> palette Code (Codex mint green #a6e3a1, no pill bg)
	if isDarkBlueFG(s.fg) && isDarkCodePillBG(s.bg) {
		s.fg = r.pal.Code
		s.bg = colorVal{}
		return s
	}
	// 4. Links (underline + #8ab4f8) -> palette Link (Codex soft blue #63a8f8)
	if s.underline && isDarkBlueFG(s.fg) && s.bg.kind == colorNone {
		s.fg = r.pal.Link
		return s
	}
	// 5. Bold blue user prompt echo (> your message) -> clean off-white so it's not a wall of blue
	if s.bold && !s.underline && isDarkBlueFG(s.fg) && s.bg.kind == colorNone {
		s.fg = r.pal.UserPrompt
		return s
	}
	// 6. Tool verbs (Explored / Ran / Edited, bold yellow #fdd663) -> Codex tool accent blue #63a8f8
	if s.bold && !s.underline && isDarkToolYellowFG(s.fg) && s.bg.kind == colorNone {
		s.fg = r.pal.Tool
		return s
	}
	return s
}

func (r *Rewriter) flushSGR(out *bytes.Buffer) {
	r.dirty = false
	target := r.mapState(r.cur)
	if r.hasState && target == r.emitted {
		return
	}
	r.emitted = target
	r.hasState = true
	emitFullSGR(out, target)
}

func emitFullSGR(out *bytes.Buffer, s sgrState) {
	if s == (sgrState{}) {
		out.WriteString("\x1b[0m")
		return
	}
	out.WriteString("\x1b[0")
	if s.bold {
		out.WriteString(";1")
	}
	if s.dim {
		out.WriteString(";2")
	}
	if s.italic {
		out.WriteString(";3")
	}
	if s.underline {
		out.WriteString(";4")
	}
	if s.blink {
		out.WriteString(";5")
	}
	if s.reverse {
		out.WriteString(";7")
	}
	if s.strike {
		out.WriteString(";9")
	}
	writeColor(out, s.fg, false)
	writeColor(out, s.bg, true)
	out.WriteByte('m')
}

func writeColor(out *bytes.Buffer, c colorVal, isBg bool) {
	switch c.kind {
	case colorBasic:
		out.WriteByte(';')
		out.WriteString(strconv.Itoa(c.idx))
	case color256:
		if isBg {
			out.WriteString(";48;5;")
		} else {
			out.WriteString(";38;5;")
		}
		out.WriteString(strconv.Itoa(c.idx))
	case colorRGB:
		if isBg {
			out.WriteString(";48;2;")
		} else {
			out.WriteString(";38;2;")
		}
		out.WriteString(strconv.Itoa(c.r))
		out.WriteByte(';')
		out.WriteString(strconv.Itoa(c.g))
		out.WriteByte(';')
		out.WriteString(strconv.Itoa(c.b))
	}
}
