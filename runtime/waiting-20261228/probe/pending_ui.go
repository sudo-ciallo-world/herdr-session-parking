package main

import (
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"
	"unicode"
)

const (
	geminiBlueR, geminiBlueG, geminiBlueB       = 0x47, 0x96, 0xE3 // #4796E3
	geminiPurpleR, geminiPurpleG, geminiPurpleB = 0x91, 0x77, 0xC7 // #9177C7
	geminiRoseR, geminiRoseG, geminiRoseB       = 0xCA, 0x66, 0x73 // #CA6673
	asideGrayR, asideGrayG, asideGrayB          = 0x99, 0x99, 0x99 // #999999
)

type breathSpec struct {
	glyph string
	light float64
	hue   float64
}

// Exact 24-frame breathing Gemini star from agy-neo (100ms/frame = 2.4s cycle).
var spinnerBreath = []breathSpec{
	{"∙", 0.20, 0.0}, {"∙", 0.30, 0.0}, {"⋅", 0.40, 0.1}, {"⋅", 0.50, 0.2},
	{"✦", 0.60, 0.4}, {"✦", 0.80, 0.7}, {"✦", 1.00, 1.0}, {"✦", 0.85, 0.8},
	{"✦", 0.70, 0.5}, {"✦", 0.60, 0.2},
	{"✦", 0.50, 0.0}, {"✦", 0.50, 0.0}, {"✦", 0.50, 0.0}, {"✦", 0.50, 0.0}, {"✦", 0.50, 0.0},
	{"✦", 0.50, 0.0}, {"✦", 0.50, 0.0}, {"✦", 0.50, 0.0}, {"✦", 0.50, 0.0}, {"✦", 0.50, 0.0},
	{"✦", 0.40, 0.0}, {"⋅", 0.35, 0.0}, {"∙", 0.25, 0.0}, {"∙", 0.20, 0.0},
}

type rgbColor struct {
	r, g, b int
}

// Exact Gemini dark running-light wave from agy-neo (trailing edge -> lavender crest -> leading purple).
var geminiBandDark = []rgbColor{
	{0x8C, 0xBD, 0xF0}, // #8CBDF0
	{0xB4, 0xC4, 0xF4}, // #B4C4F4
	{0xD9, 0xCD, 0xF5}, // #D9CDF5
	{0xC2, 0xAE, 0xEA}, // #C2AEEA
	{0xA4, 0x8F, 0xD6}, // #A48FD6
}

// Exact 24 night-sky verbs from agy-neo.
var pendingVerbs = []string{
	"Stargazing", "Starhopping", "Constellating", "Twinkling", "Glimmering", "Scintillating",
	"Shimmering", "Gleaming", "Radiating", "Kindling", "Dawning", "Starweaving",
	"Eclipsing", "Transiting", "Culminating", "Precessing", "Gravitating", "Accreting",
	"Spiraling", "Drifting", "Wayfinding", "Charting", "Triangulating", "Luminescing",
}

func mixChannel(a, b int, t float64) int {
	if t <= 0 {
		return a
	}
	if t >= 1 {
		return b
	}
	return int(math.Round(float64(a) + float64(b-a)*t))
}

func mixRGB(a, b rgbColor, t float64) rgbColor {
	return rgbColor{
		r: mixChannel(a.r, b.r, t),
		g: mixChannel(a.g, b.g, t),
		b: mixChannel(a.b, b.b, t),
	}
}

func breathFrameColor(spec breathSpec) rgbColor {
	blue := rgbColor{geminiBlueR, geminiBlueG, geminiBlueB}
	purple := rgbColor{geminiPurpleR, geminiPurpleG, geminiPurpleB}
	tone := mixRGB(blue, purple, spec.hue)
	if spec.light < 0.5 {
		return mixRGB(rgbColor{0, 0, 0}, tone, spec.light/0.5)
	}
	return mixRGB(tone, rgbColor{255, 255, 255}, (spec.light-0.5)*0.9)
}

// Long turn warming: blue for first 60s, then 16 stages (12s each) -> purple halfway -> rose at ~4m.
func pendingBaseColor(elapsed time.Duration) rgbColor {
	blue := rgbColor{geminiBlueR, geminiBlueG, geminiBlueB}
	purple := rgbColor{geminiPurpleR, geminiPurpleG, geminiPurpleB}
	rose := rgbColor{geminiRoseR, geminiRoseG, geminiRoseB}

	sec := elapsed.Seconds()
	if sec < 60 {
		return blue
	}
	stage := int((sec - 60) / 12)
	if stage < 0 {
		stage = 0
	}
	if stage > 15 {
		stage = 15
	}
	t := float64(stage) / 15.0
	if t <= 0.5 {
		return mixRGB(blue, purple, t*2.0)
	}
	return mixRGB(purple, rose, (t-0.5)*2.0)
}

func isStockBrailleSpinner(r rune) bool {
	switch r {
	case '⣾', '⣷', '⣯', '⣟', '⡿', '⢿', '⣻', '⣽':
		return true
	default:
		return false
	}
}

func isToolDotColor(c colorVal) bool {
	switch c.kind {
	case colorBasic:
		// green(32,92), yellow(33,93), red(31,91), dim/gray(90)
		switch c.idx {
		case 31, 32, 33, 90, 91, 92, 93:
			return true
		}
	case color256:
		switch c.idx {
		case 1, 2, 3, 8, 9, 10, 11, 240, 241, 242, 243, 244, 245:
			return true
		}
	case colorRGB:
		// Stock agy dark palette:
		// green #81c995 (129,201,149), yellow #fdd663 (253,214,99),
		// red #f28b82 (242,139,130), gray #9aa0a6 (154,160,166),
		// blue #8ab4f8 (138,180,248) or already-mapped Codex blue #63a8f8.
		if (c.r == 129 && c.g == 201 && c.b == 149) ||
			(c.r == 253 && c.g == 214 && c.b == 99) ||
			(c.r == 242 && c.g == 139 && c.b == 130) ||
			(c.r == 154 && c.g == 160 && c.b == 166) ||
			(c.r == 138 && c.g == 180 && c.b == 248) {
			return true
		}
	}
	return false
}

// runeDisplayWidth returns terminal column width (0, 1, or 2) for a rune.
func runeDisplayWidth(r rune) int {
	if r < 0x20 || (r >= 0x7f && r < 0xa0) {
		return 0
	}
	if unicode.Is(unicode.Mn, r) || unicode.Is(unicode.Me, r) || unicode.Is(unicode.Cf, r) {
		return 0
	}
	// Braille, box drawing, math operators, geometric shapes used by TUI are width 1.
	if (r >= 0x2500 && r <= 0x259f) || (r >= 0x2800 && r <= 0x28ff) ||
		r == '●' || r == '○' || r == '⋆' || r == '⊹' || r == '✦' || r == '∙' || r == '⋅' || r == '…' {
		return 1
	}
	// CJK / Fullwidth / Emoji ranges.
	if (r >= 0x1100 && r <= 0x115f) ||
		(r >= 0x2e80 && r <= 0x303e) ||
		(r >= 0x3041 && r <= 0x33ff) ||
		(r >= 0x3400 && r <= 0x4dbf) ||
		(r >= 0x4e00 && r <= 0xa4cf) ||
		(r >= 0xac00 && r <= 0xd7a3) ||
		(r >= 0xf900 && r <= 0xfaff) ||
		(r >= 0xfe10 && r <= 0xfe19) ||
		(r >= 0xfe30 && r <= 0xfe6f) ||
		(r >= 0xff00 && r <= 0xff60) ||
		(r >= 0xffe0 && r <= 0xffe6) ||
		(r >= 0x1f300 && r <= 0x1faff) ||
		(r >= 0x20000 && r <= 0x3fffd) {
		return 2
	}
	return 1
}

func stringDisplayWidth(s string) int {
	w := 0
	for _, r := range s {
		w += runeDisplayWidth(r)
	}
	return w
}

type screenTracker struct {
	cols, rows   int
	curRow       int
	curCol       int
	savedRow     int
	savedCol     int
	scrollTop    int
	scrollBottom int
	autoWrap     bool
	cells        [][]rune
	rowTouched   []bool
	anyTouched   bool
}

func newScreenTracker(cols, rows int) *screenTracker {
	if cols < 20 {
		cols = 120
	}
	if rows < 5 {
		rows = 36
	}
	st := &screenTracker{
		cols:         cols,
		rows:         rows,
		scrollTop:    0,
		scrollBottom: rows - 1,
		autoWrap:     true,
	}
	st.alloc()
	return st
}

func (s *screenTracker) alloc() {
	s.cells = make([][]rune, s.rows)
	for r := 0; r < s.rows; r++ {
		row := make([]rune, s.cols)
		for c := range row {
			row[c] = ' '
		}
		s.cells[r] = row
	}
	s.rowTouched = make([]bool, s.rows)
}

func (s *screenTracker) resize(cols, rows int) {
	if cols < 20 {
		cols = 80
	}
	if rows < 5 {
		rows = 24
	}
	if cols == s.cols && rows == s.rows {
		return
	}
	s.cols = cols
	s.rows = rows
	s.scrollTop = 0
	s.scrollBottom = rows - 1
	if s.curRow >= rows {
		s.curRow = rows - 1
	}
	if s.curCol >= cols {
		s.curCol = cols - 1
	}
	s.alloc()
}

func (s *screenTracker) clearAll() {
	for r := 0; r < s.rows; r++ {
		for c := 0; c < s.cols; c++ {
			s.cells[r][c] = ' '
		}
		s.rowTouched[r] = true
	}
	s.anyTouched = true
}

func (s *screenTracker) resetTouched() {
	if !s.anyTouched {
		return
	}
	for i := range s.rowTouched {
		s.rowTouched[i] = false
	}
	s.anyTouched = false
}

func (s *screenTracker) touchRow(r int) {
	if r >= 0 && r < s.rows {
		s.rowTouched[r] = true
		s.anyTouched = true
	}
}

func (s *screenTracker) clampCursor() {
	if s.curRow < 0 {
		s.curRow = 0
	} else if s.curRow >= s.rows {
		s.curRow = s.rows - 1
	}
	if s.curCol < 0 {
		s.curCol = 0
	} else if s.curCol >= s.cols {
		s.curCol = s.cols - 1
	}
}

func (s *screenTracker) scrollUp(n int) {
	if n <= 0 {
		return
	}
	top, bot := s.scrollTop, s.scrollBottom
	if top < 0 {
		top = 0
	}
	if bot >= s.rows {
		bot = s.rows - 1
	}
	if top >= bot {
		return
	}
	height := bot - top + 1
	if n >= height {
		for r := top; r <= bot; r++ {
			for c := 0; c < s.cols; c++ {
				s.cells[r][c] = ' '
			}
			s.touchRow(r)
		}
		return
	}
	for r := top; r <= bot-n; r++ {
		copy(s.cells[r], s.cells[r+n])
		s.touchRow(r)
	}
	for r := bot - n + 1; r <= bot; r++ {
		for c := 0; c < s.cols; c++ {
			s.cells[r][c] = ' '
		}
		s.touchRow(r)
	}
}

func (s *screenTracker) scrollDown(n int) {
	if n <= 0 {
		return
	}
	top, bot := s.scrollTop, s.scrollBottom
	if top < 0 {
		top = 0
	}
	if bot >= s.rows {
		bot = s.rows - 1
	}
	if top >= bot {
		return
	}
	height := bot - top + 1
	if n >= height {
		for r := top; r <= bot; r++ {
			for c := 0; c < s.cols; c++ {
				s.cells[r][c] = ' '
			}
			s.touchRow(r)
		}
		return
	}
	for r := bot; r >= top+n; r-- {
		copy(s.cells[r], s.cells[r-n])
		s.touchRow(r)
	}
	for r := top; r < top+n; r++ {
		for c := 0; c < s.cols; c++ {
			s.cells[r][c] = ' '
		}
		s.touchRow(r)
	}
}

func (s *screenTracker) putRune(r rune) bool {
	switch r {
	case '\r':
		s.curCol = 0
		return false
	case '\n':
		if s.curRow == s.scrollBottom {
			s.scrollUp(1)
			return true
		} else if s.curRow < s.rows-1 {
			s.curRow++
		}
		return false
	case '\b':
		if s.curCol > 0 {
			s.curCol--
		}
		return false
	case '\t':
		next := (s.curCol/8 + 1) * 8
		if next >= s.cols {
			next = s.cols - 1
		}
		s.curCol = next
		return false
	}
	w := runeDisplayWidth(r)
	if w == 0 {
		return false
	}
	if s.curRow < 0 || s.curRow >= s.rows {
		return false
	}
	scrolled := false
	if s.curCol >= s.cols {
		if !s.autoWrap {
			s.curCol = s.cols - 1
		} else {
			s.curCol = 0
			if s.curRow == s.scrollBottom {
				s.scrollUp(1)
				scrolled = true
			} else if s.curRow < s.rows-1 {
				s.curRow++
			}
		}
	}
	if w == 2 && s.curCol == s.cols-1 {
		if !s.autoWrap {
			return false
		}
		s.cells[s.curRow][s.curCol] = ' '
		s.touchRow(s.curRow)
		s.curCol = 0
		if s.curRow == s.scrollBottom {
			s.scrollUp(1)
			scrolled = true
		} else if s.curRow < s.rows-1 {
			s.curRow++
		}
	}
	s.cells[s.curRow][s.curCol] = r
	s.touchRow(s.curRow)
	if w == 2 && s.curCol+1 < s.cols {
		s.cells[s.curRow][s.curCol+1] = 0 // wide continuation marker
	}
	s.curCol += w
	return scrolled
}

func parseCSIParams(raw []byte) []int {
	if len(raw) == 0 {
		return nil
	}
	parts := strings.Split(string(raw), ";")
	out := make([]int, len(parts))
	for i, p := range parts {
		if p == "" {
			out[i] = 0
		} else {
			n, err := strconv.Atoi(p)
			if err != nil {
				out[i] = 0
			} else {
				out[i] = n
			}
		}
	}
	return out
}

func paramAt(params []int, idx, def int) int {
	if idx < len(params) && params[idx] > 0 {
		return params[idx]
	}
	return def
}

// handleCSI updates shadow cursor/cells for a complete CSI sequence (`\x1b[...<final>`).
// Returns (scrolledDelta, clearedScreen).
func (s *screenTracker) handleCSI(seq []byte) (int, bool) {
	if len(seq) < 3 {
		return 0, false
	}
	final := seq[len(seq)-1]
	body := seq[2 : len(seq)-1]

	// Private modes (e.g., ?1049h / ?1049l, ?7h / ?7l)
	if len(body) > 0 && body[0] == '?' {
		modeStr := string(body[1:])
		if (final == 'h' || final == 'l') && (modeStr == "1049" || modeStr == "47" || modeStr == "1047") {
			s.clearAll()
			s.curRow, s.curCol = 0, 0
			return 0, true
		}
		if modeStr == "7" {
			if final == 'h' {
				s.autoWrap = true
			} else if final == 'l' {
				s.autoWrap = false
			}
		}
		return 0, false
	}
	// Ignore sequences with intermediate prefix characters like '>' or '='.
	if len(body) > 0 && (body[0] < '0' || body[0] > '9') && body[0] != ';' {
		return 0, false
	}

	params := parseCSIParams(body)
	switch final {
	case 'H', 'f': // CUP / HVP
		row := paramAt(params, 0, 1) - 1
		col := paramAt(params, 1, 1) - 1
		s.curRow = row
		s.curCol = col
		s.clampCursor()
	case 'A': // CUU
		s.curRow -= paramAt(params, 0, 1)
		s.clampCursor()
	case 'B': // CUD
		s.curRow += paramAt(params, 0, 1)
		s.clampCursor()
	case 'C': // CUF
		s.curCol += paramAt(params, 0, 1)
		s.clampCursor()
	case 'D': // CUB
		s.curCol -= paramAt(params, 0, 1)
		s.clampCursor()
	case 'E': // CNL
		s.curRow += paramAt(params, 0, 1)
		s.curCol = 0
		s.clampCursor()
	case 'F': // CPL
		s.curRow -= paramAt(params, 0, 1)
		s.curCol = 0
		s.clampCursor()
	case 'G', '`': // CHA
		s.curCol = paramAt(params, 0, 1) - 1
		s.clampCursor()
	case 'd': // VPA
		s.curRow = paramAt(params, 0, 1) - 1
		s.clampCursor()
	case 's': // SCP
		s.savedRow, s.savedCol = s.curRow, s.curCol
	case 'u': // RCP
		s.curRow, s.curCol = s.savedRow, s.savedCol
		s.clampCursor()
	case 'K': // EL
		mode := 0
		if len(params) > 0 {
			mode = params[0]
		}
		r := s.curRow
		if r >= 0 && r < s.rows {
			switch mode {
			case 0:
				for c := s.curCol; c < s.cols; c++ {
					s.cells[r][c] = ' '
				}
			case 1:
				for c := 0; c <= s.curCol && c < s.cols; c++ {
					s.cells[r][c] = ' '
				}
			case 2:
				for c := 0; c < s.cols; c++ {
					s.cells[r][c] = ' '
				}
			}
			s.touchRow(r)
		}
	case 'J': // ED
		mode := 0
		if len(params) > 0 {
			mode = params[0]
		}
		switch mode {
		case 0:
			for c := s.curCol; c < s.cols; c++ {
				s.cells[s.curRow][c] = ' '
			}
			s.touchRow(s.curRow)
			for r := s.curRow + 1; r < s.rows; r++ {
				for c := 0; c < s.cols; c++ {
					s.cells[r][c] = ' '
				}
				s.touchRow(r)
			}
		case 1:
			for r := 0; r < s.curRow; r++ {
				for c := 0; c < s.cols; c++ {
					s.cells[r][c] = ' '
				}
				s.touchRow(r)
			}
			for c := 0; c <= s.curCol && c < s.cols; c++ {
				s.cells[s.curRow][c] = ' '
			}
			s.touchRow(s.curRow)
		case 2, 3:
			s.clearAll()
			return 0, true
		}
	case 'X': // ECH
		n := paramAt(params, 0, 1)
		if s.curRow >= 0 && s.curRow < s.rows {
			for c := s.curCol; c < s.curCol+n && c < s.cols; c++ {
				s.cells[s.curRow][c] = ' '
			}
			s.touchRow(s.curRow)
		}
	case 'S': // SU
		n := paramAt(params, 0, 1)
		s.scrollUp(n)
		return -n, false
	case 'T': // SD
		n := paramAt(params, 0, 1)
		s.scrollDown(n)
		return n, false
	case 'L': // IL
		n := paramAt(params, 0, 1)
		if s.curRow >= s.scrollTop && s.curRow <= s.scrollBottom {
			oldTop := s.scrollTop
			s.scrollTop = s.curRow
			s.scrollDown(n)
			s.scrollTop = oldTop
		}
	case 'M': // DL
		n := paramAt(params, 0, 1)
		if s.curRow >= s.scrollTop && s.curRow <= s.scrollBottom {
			oldTop := s.scrollTop
			s.scrollTop = s.curRow
			s.scrollUp(n)
			s.scrollTop = oldTop
		}
	case 'r': // DECSTBM
		top := paramAt(params, 0, 1) - 1
		bot := paramAt(params, 1, s.rows) - 1
		if top < 0 {
			top = 0
		}
		if bot >= s.rows {
			bot = s.rows - 1
		}
		if top < bot {
			s.scrollTop = top
			s.scrollBottom = bot
		}
		s.curRow, s.curCol = 0, 0
	}
	return 0, false
}

func (s *screenTracker) handleSimpleEsc(b byte) {
	switch b {
	case '7':
		s.savedRow, s.savedCol = s.curRow, s.curCol
	case '8':
		s.curRow, s.curCol = s.savedRow, s.savedCol
		s.clampCursor()
	case 'M': // Reverse Index
		if s.curRow == s.scrollTop {
			s.scrollDown(1)
		} else if s.curRow > 0 {
			s.curRow--
		}
	}
}

func (s *screenTracker) rowText(r int) string {
	if r < 0 || r >= s.rows {
		return ""
	}
	var b strings.Builder
	b.Grow(s.cols)
	for _, ch := range s.cells[r] {
		if ch == 0 {
			continue
		}
		b.WriteRune(ch)
	}
	return b.String()
}

// rowLastNonSpaceCol returns the 0-based column strictly AFTER the last non-space cell on row r.
func (s *screenTracker) rowLastNonSpaceCol(r int) int {
	if r < 0 || r >= s.rows {
		return 0
	}
	row := s.cells[r]
	for c := s.cols - 1; c >= 0; c-- {
		if row[c] != ' ' {
			return c + 1
		}
	}
	return 0
}

func (s *screenTracker) hasHorizontalRule(r int) bool {
	if r < 0 || r >= s.rows {
		return false
	}
	run := 0
	for _, ch := range s.cells[r] {
		if ch == '─' || ch == '━' {
			run++
			if run >= 12 {
				return true
			}
		} else {
			run = 0
		}
	}
	return false
}

type pendingKind uint8

const (
	pendingUnknown pendingKind = iota
	pendingWorking
	pendingThinking
	pendingRunning
	pendingKeepLabel
)

type pendingMatch struct {
	row         int
	leadCols    int
	kind        pendingKind
	rawLabel    string
	rightStatus string
}

var runningActivityPrefixes = []string{
	"Running", "Reading", "Editing", "Writing", "Searching", "Executing",
	"Applying", "Listing", "Fetching", "Browsing", "Checking", "Exploring",
	"Deleting", "Moving", "Finding", "Grepping", "Viewing", "Calling",
	"Invoking", "Using", "Inspecting", "Building", "Testing", "Installing",
	"Downloading", "Uploading", "Managing", "Scheduling", "Sending",
}

var keepLabelPrefixes = []string{
	"Model unavailable",
	"Retrying",
	"Compacting",
	"Initializing",
	"Loading conversation",
	"Waiting",
	"Creating workspace",
	"Signing in",
}

var workingLabelPrefixes = []string{
	"Working",
	"Generating",
	"Loading",
}

func isKnownPendingText(left string) bool {
	if strings.HasPrefix(left, "Thinking") {
		return true
	}
	for _, p := range workingLabelPrefixes {
		if strings.HasPrefix(left, p) {
			return true
		}
	}
	for _, p := range runningActivityPrefixes {
		if strings.HasPrefix(left, p) {
			return true
		}
	}
	for _, p := range keepLabelPrefixes {
		if strings.HasPrefix(left, p) {
			return true
		}
	}
	return false
}

func classifyPending(left string) (pendingKind, string) {
	trimmed := strings.TrimSpace(left)
	// Strip stock trailing "..." or "…"
	clean := strings.TrimSuffix(strings.TrimSuffix(trimmed, "..."), "…")
	clean = strings.TrimSpace(clean)

	for _, p := range keepLabelPrefixes {
		if strings.HasPrefix(clean, p) {
			return pendingKeepLabel, clean
		}
	}
	if strings.HasPrefix(clean, "Thinking") {
		return pendingThinking, clean
	}
	for _, p := range runningActivityPrefixes {
		if strings.HasPrefix(clean, p) {
			return pendingRunning, clean
		}
	}
	for _, p := range workingLabelPrefixes {
		if strings.HasPrefix(clean, p) {
			return pendingWorking, clean
		}
	}
	// If it's above the input box rule with a stock braille spinner and doesn't match a tool/system verb,
	// stock agy displays the latest thinking snippet here (e.g. "Let me inspect the config...").
	return pendingThinking, clean
}

func splitLeftAndRightStatus(rest string) (string, string) {
	// Stock agy right-aligns artifact/review status with 3+ spaces of padding.
	trimmed := strings.TrimRight(rest, " ")
	idx := strings.Index(trimmed, "   ")
	if idx < 0 {
		return trimmed, ""
	}
	left := strings.TrimRight(trimmed[:idx], " ")
	right := strings.TrimSpace(trimmed[idx:])
	return left, right
}

// detectPendingRow scans the shadow screen bottom-up for stock agy's active pending line.
func (s *screenTracker) detectPendingRow() (pendingMatch, bool) {
	for r := s.rows - 1; r >= 0; r-- {
		row := s.cells[r]
		lead := 0
		for lead < s.cols && row[lead] == ' ' {
			lead++
		}
		if lead >= s.cols || lead > 4 {
			continue
		}
		if !isStockBrailleSpinner(row[lead]) {
			continue
		}
		if lead+1 >= s.cols || row[lead+1] != ' ' {
			continue
		}
		// Extract text after spinner + spaces.
		txtStart := lead + 1
		for txtStart < s.cols && row[txtStart] == ' ' {
			txtStart++
		}
		if txtStart >= s.cols {
			continue
		}
		var sb strings.Builder
		for c := txtStart; c < s.cols; c++ {
			if row[c] == 0 {
				continue
			}
			sb.WriteRune(row[c])
		}
		rest := strings.TrimRight(sb.String(), " ")
		if rest == "" {
			continue
		}
		left, right := splitLeftAndRightStatus(rest)
		if left == "" {
			continue
		}
		nearRule := s.hasHorizontalRule(r+1) || s.hasHorizontalRule(r+2)
		if !nearRule && !isKnownPendingText(left) {
			continue
		}
		kind, cleanLabel := classifyPending(left)
		return pendingMatch{
			row:         r,
			leadCols:    lead,
			kind:        kind,
			rawLabel:    cleanLabel,
			rightStatus: right,
		}, true
	}
	return pendingMatch{}, false
}

type pendingUIState struct {
	enabled         bool
	nowFn           func() time.Time
	activeRow       int
	turnStart       time.Time
	turnVerbIdx     int
	lastPendingSeen time.Time
	pendingTurnNew  bool
	inSyncUpdate    bool
	cursorHidden    bool
}

func newPendingUIState(enabled bool) pendingUIState {
	return pendingUIState{
		enabled:   enabled,
		nowFn:     time.Now,
		activeRow: -1,
	}
}

func (p *pendingUIState) now() time.Time {
	if p.nowFn != nil {
		return p.nowFn()
	}
	return time.Now()
}

func formatElapsed(d time.Duration) string {
	sec := int(d.Seconds())
	if sec < 0 {
		sec = 0
	}
	if sec < 60 {
		return fmt.Sprintf("%ds", sec)
	}
	min := sec / 60
	rem := sec % 60
	if rem == 0 {
		return fmt.Sprintf("%dm", min)
	}
	return fmt.Sprintf("%dm %ds", min, rem)
}

func (p *pendingUIState) renderPendingLine(m pendingMatch, cols int) string {
	now := p.now()
	restartingFromIdle := p.activeRow < 0 && (p.pendingTurnNew || (!p.lastPendingSeen.IsZero() && now.Sub(p.lastPendingSeen) > 2*time.Second))
	if p.turnStart.IsZero() || restartingFromIdle {
		p.turnStart = now
		p.turnVerbIdx = int((now.UnixNano() / 1000) % int64(len(pendingVerbs)))
		if p.turnVerbIdx < 0 {
			p.turnVerbIdx = -p.turnVerbIdx
		}
		p.pendingTurnNew = false
	}
	p.lastPendingSeen = now

	elapsed := now.Sub(p.turnStart)
	if elapsed < 0 {
		elapsed = 0
	}

	// 1. Breathing Gemini star glyph (24 frames, 100ms/frame = 2.4s breath cycle).
	frameIdx := int(elapsed.Milliseconds()/100) % len(spinnerBreath)
	spec := spinnerBreath[frameIdx]
	starRGB := breathFrameColor(spec)

	// 2. Main word and gray aside.
	var word string
	var aside string
	elStr := formatElapsed(elapsed)

	switch m.kind {
	case pendingKeepLabel:
		word = m.rawLabel
		if !strings.HasSuffix(word, "…") && !strings.Contains(word, "retrying in") {
			word += "…"
		}
		if !strings.Contains(word, "(") {
			aside = fmt.Sprintf(" (%s)", elStr)
		}
	case pendingThinking:
		word = pendingVerbs[p.turnVerbIdx] + "…"
		if elapsed >= 60*time.Second {
			aside = fmt.Sprintf(" (%s ⋅ deep in thought)", elStr)
		} else {
			aside = fmt.Sprintf(" (%s ⋅ thinking)", elStr)
		}
	case pendingRunning:
		word = pendingVerbs[p.turnVerbIdx] + "…"
		aside = fmt.Sprintf(" (%s ⋅ running)", elStr)
	default: // pendingWorking
		word = pendingVerbs[p.turnVerbIdx] + "…"
		aside = fmt.Sprintf(" (%s)", elStr)
	}

	// 3. Fit within terminal width (leave 1 col margin to prevent auto-wrap).
	maxWidth := cols - 1
	if maxWidth < 16 {
		maxWidth = 16
	}
	used := m.leadCols + 2 // glyph(1) + space(1)
	wordRunes := []rune(word)
	wordW := stringDisplayWidth(word)
	asideW := stringDisplayWidth(aside)

	if used+wordW+asideW > maxWidth {
		// Trim aside first if needed, then word.
		if used+wordW <= maxWidth {
			aside = ""
			asideW = 0
		} else {
			aside = ""
			asideW = 0
			avail := maxWidth - used
			if avail < 1 {
				avail = 1
			}
			var trimmed []rune
			cur := 0
			for _, rn := range wordRunes {
				rw := runeDisplayWidth(rn)
				if cur+rw > avail {
					break
				}
				trimmed = append(trimmed, rn)
				cur += rw
			}
			wordRunes = trimmed
			wordW = cur
		}
	}

	// 4. Running-light wave across wordRunes (100ms/column, ping-pong sweep).
	base := pendingBaseColor(elapsed)
	L := len(wordRunes)
	bandW := len(geminiBandDark)
	if L < bandW {
		bandW = L
	}
	step := int(elapsed.Milliseconds() / 100)
	bandPos := -bandW - 1
	revDir := false
	if L > 0 && bandW > 0 {
		span := L + bandW + 4
		cycle := 2 * span
		posInCycle := step % cycle
		if posInCycle < span {
			bandPos = posInCycle - bandW
			revDir = false
		} else {
			bandPos = L - (posInCycle - span)
			revDir = true
		}
	}

	var out strings.Builder
	out.Grow(256)
	if m.leadCols > 0 {
		out.WriteString(strings.Repeat(" ", m.leadCols))
	}
	fmt.Fprintf(&out, "\x1b[0;38;2;%d;%d;%dm%s\x1b[0m ", starRGB.r, starRGB.g, starRGB.b, spec.glyph)

	for i, rn := range wordRunes {
		c := base
		if bandW > 0 && i >= bandPos && i < bandPos+bandW {
			bi := i - bandPos
			if revDir {
				bi = bandW - 1 - bi
			}
			if bi >= 0 && bi < len(geminiBandDark) {
				c = geminiBandDark[bi]
			}
		}
		fmt.Fprintf(&out, "\x1b[38;2;%d;%d;%dm%c", c.r, c.g, c.b, rn)
	}

	if aside != "" {
		fmt.Fprintf(&out, "\x1b[0;38;2;%d;%d;%dm%s", asideGrayR, asideGrayG, asideGrayB, aside)
	}

	// Preserve right-hand artifact/review status if it fits comfortably.
	if m.rightStatus != "" {
		rightW := stringDisplayWidth(m.rightStatus)
		leftTotal := used + wordW + asideW
		if leftTotal+3+rightW <= maxWidth {
			pad := maxWidth - leftTotal - rightW
			if pad > 0 {
				out.WriteString(strings.Repeat(" ", pad))
			}
			fmt.Fprintf(&out, "\x1b[0;38;2;%d;%d;%dm%s", asideGrayR, asideGrayG, asideGrayB, m.rightStatus)
		}
	}

	out.WriteString("\x1b[0m\x1b[K")
	return out.String()
}
