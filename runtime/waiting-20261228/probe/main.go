//go:build windows

package main

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

var (
	kernel32                       = syscall.NewLazyDLL("kernel32.dll")
	procInitProcThreadAttrList     = kernel32.NewProc("InitializeProcThreadAttributeList")
	procUpdateProcThreadAttr       = kernel32.NewProc("UpdateProcThreadAttribute")
	procDeleteProcThreadAttrList   = kernel32.NewProc("DeleteProcThreadAttributeList")
	procCreateProcessW             = kernel32.NewProc("CreateProcessW")
	procGetConsoleMode             = kernel32.NewProc("GetConsoleMode")
	procSetConsoleMode             = kernel32.NewProc("SetConsoleMode")
	procGetConsoleScreenBufferInfo = kernel32.NewProc("GetConsoleScreenBufferInfo")
	procSetConsoleCP               = kernel32.NewProc("SetConsoleCP")
	procSetConsoleOutputCP         = kernel32.NewProc("SetConsoleOutputCP")
	procGetConsoleCP               = kernel32.NewProc("GetConsoleCP")
	procGetConsoleOutputCP         = kernel32.NewProc("GetConsoleOutputCP")
	procSetConsoleCtrlHandler      = kernel32.NewProc("SetConsoleCtrlHandler")
)

type conptyProcs struct {
	create *syscall.LazyProc
	resize *syscall.LazyProc
	close  *syscall.LazyProc
	source string
}

// loadConPTY prefers a modern OpenConsole conpty.dll over system kernel32.dll
// (legacy conhost.exe) because legacy conhost silently drops Kitty keyboard
// sequences such as Alt+V (\x1b[118;3u) emitted by Herdr when agy enables
// Kitty keyboard mode.
func loadConPTY() conptyProcs {
	candidates := []string{
		os.Getenv("AGY_CONPTY_DLL"),
		`F:\soft\Herdr\bin\conpty\conpty.dll`,
		`F:\soft\Herdr\packages\standalone\current\conpty\conpty.dll`,
	}
	for _, p := range candidates {
		if p == "" {
			continue
		}
		if _, err := os.Stat(p); err != nil {
			continue
		}
		dll := syscall.NewLazyDLL(p)
		if err := dll.Load(); err != nil {
			continue
		}
		c := dll.NewProc("CreatePseudoConsole")
		r := dll.NewProc("ResizePseudoConsole")
		cl := dll.NewProc("ClosePseudoConsole")
		if c.Find() == nil && r.Find() == nil && cl.Find() == nil {
			return conptyProcs{create: c, resize: r, close: cl, source: p}
		}
	}
	return conptyProcs{
		create: kernel32.NewProc("CreatePseudoConsole"),
		resize: kernel32.NewProc("ResizePseudoConsole"),
		close:  kernel32.NewProc("ClosePseudoConsole"),
		source: "kernel32.dll",
	}
}

const (
	enableProcessedInput         = 0x0001
	enableLineInput              = 0x0002
	enableEchoInput              = 0x0004
	enableWindowInput            = 0x0008
	enableMouseInput             = 0x0010
	enableVirtualTerminalInput   = 0x0200
	enableProcessedOutput        = 0x0001
	enableWrapAtEOLOutput        = 0x0002
	enableVirtualTerminalProcess = 0x0004
	disableNewlineAutoReturn     = 0x0008
	procThreadAttrPseudoConsole  = 0x00020016
	extendedStartupInfoPresent   = 0x00080000
	cpUTF8                       = 65001
)

type coord struct {
	X int16
	Y int16
}

type smallRect struct {
	Left, Top, Right, Bottom int16
}

type consoleScreenBufferInfo struct {
	Size              coord
	CursorPosition    coord
	Attributes        uint16
	Window            smallRect
	MaximumWindowSize coord
}

type startupInfoEx struct {
	StartupInfo   syscall.StartupInfo
	AttributeList unsafe.Pointer
}

func realAgyPath() string {
	if p := os.Getenv("AGY_REAL_BIN"); p != "" {
		return p
	}
	if local := os.Getenv("LOCALAPPDATA"); local != "" {
		return filepath.Join(local, "agy", "bin", "agy.exe")
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "AppData", "Local", "agy", "bin", "agy.exe")
}

func isInteractiveTUI(args []string) bool {
	if os.Getenv("AGY_CODEX_COLORS") == "0" || os.Getenv("NO_COLOR") != "" {
		return false
	}
	var inMode, outMode uint32
	if !getConsoleMode(syscall.Stdin, &inMode) || !getConsoleMode(syscall.Stdout, &outMode) {
		return false
	}
	nonTUI := map[string]bool{
		"acp": true, "agent": true, "agents": true, "changelog": true,
		"help": true, "install": true, "mcp": true, "mic-serve": true,
		"models": true, "plugin": true, "plugins": true,
		"remote-control": true, "update": true,
	}
	for _, a := range args {
		if a == "-p" || a == "--print" || a == "--prompt" || a == "-h" || a == "--help" || a == "-v" || a == "--version" {
			return false
		}
		if strings.HasPrefix(a, "--print=") || strings.HasPrefix(a, "--prompt=") {
			return false
		}
		if !strings.HasPrefix(a, "-") && nonTUI[a] {
			return false
		}
	}
	return true
}

func getConsoleMode(h syscall.Handle, mode *uint32) bool {
	r1, _, _ := procGetConsoleMode.Call(uintptr(h), uintptr(unsafe.Pointer(mode)))
	return r1 != 0
}

func setConsoleMode(h syscall.Handle, mode uint32) bool {
	r1, _, _ := procSetConsoleMode.Call(uintptr(h), uintptr(mode))
	return r1 != 0
}

func consoleSize(h syscall.Handle) (int16, int16) {
	var info consoleScreenBufferInfo
	r1, _, _ := procGetConsoleScreenBufferInfo.Call(uintptr(h), uintptr(unsafe.Pointer(&info)))
	if r1 == 0 {
		return 120, 36
	}
	cols := info.Window.Right - info.Window.Left + 1
	rows := info.Window.Bottom - info.Window.Top + 1
	if cols <= 0 {
		cols = info.Size.X
	}
	if rows <= 0 {
		rows = info.Size.Y
	}
	if cols < 20 {
		cols = 80
	}
	if rows < 5 {
		rows = 24
	}
	return cols, rows
}

func packCoord(x, y int16) uintptr {
	return uintptr(uint32(uint16(x)) | (uint32(uint16(y)) << 16))
}

func quoteWinArgs(exe string, args []string) string {
	var b strings.Builder
	b.WriteString(syscall.EscapeArg(exe))
	for _, a := range args {
		b.WriteByte(' ')
		b.WriteString(syscall.EscapeArg(a))
	}
	return b.String()
}

func runDirect(exe string, args []string) int {
	cmd := exec.Command(exe, args...)
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			return ee.ExitCode()
		}
		fmt.Fprintf(os.Stderr, "agy wrapper error: %v\n", err)
		return 1
	}
	return 0
}

func wrapperRootDir() string {
	exePath, err := os.Executable()
	if err != nil {
		return `F:\work\research-build\agy-codex-colors`
	}
	dir := filepath.Dir(exePath)
	if strings.EqualFold(filepath.Base(dir), "bin") {
		return filepath.Dir(dir)
	}
	return dir
}

func injectDarkSettings(args []string) []string {
	for _, a := range args {
		if a == "--settings" || strings.HasPrefix(a, "--settings=") {
			return args
		}
	}
	darkCfg := filepath.Join(wrapperRootDir(), "dark-base.json")
	if _, err := os.Stat(darkCfg); err == nil {
		out := make([]string, 0, len(args)+2)
		out = append(out, "--settings", darkCfg)
		out = append(out, args...)
		return out
	}
	return args
}

// injectDefaultEffort: a hand-typed `agy` (no --model / --effort) starts at
// high effort. agy persists in-session /model picks into settings.json, so
// the saved default drifts to medium; this pins new sessions back to high.
func injectDefaultEffort(args []string) []string {
	for _, a := range args {
		for _, f := range []string{"--effort", "--model"} {
			if a == f || strings.HasPrefix(a, f+"=") {
				return args
			}
		}
	}
	return append(append([]string{}, args...), "--effort", "high")
}

func runWithConPTY(exe string, args []string) int {
	args = injectDarkSettings(args)
	args = injectDefaultEffort(args)
	pal := loadPalette(filepath.Join(wrapperRootDir(), "theme.json"))
	var origInMode, origOutMode uint32
	hasIn := getConsoleMode(syscall.Stdin, &origInMode)
	hasOut := getConsoleMode(syscall.Stdout, &origOutMode)
	origInCP, _, _ := procGetConsoleCP.Call()
	origOutCP, _, _ := procGetConsoleOutputCP.Call()

	// Ignore Ctrl+C in the wrapper so it passes through raw VT input to agy.exe.
	procSetConsoleCtrlHandler.Call(0, 1)

	if hasIn {
		// Disable line/echo/processed input AND keep ENABLE_VIRTUAL_TERMINAL_INPUT OFF so
		// ReadConsoleInputW receives lossless Win32 KEY_EVENT_RECORDs (preserving Shift+Enter!)
		// and Win32 MOUSE_EVENT_RECORDs (re-encoded to SGR mouse sequences for inner ConPTY).
		newIn := (origInMode &^ (enableProcessedInput | enableLineInput | enableEchoInput | enableVirtualTerminalInput)) | enableWindowInput | enableMouseInput
		setConsoleMode(syscall.Stdin, newIn)
		defer setConsoleMode(syscall.Stdin, origInMode)
	}
	if hasOut {
		newOut := origOutMode | enableProcessedOutput | enableVirtualTerminalProcess | disableNewlineAutoReturn
		setConsoleMode(syscall.Stdout, newOut)
		defer setConsoleMode(syscall.Stdout, origOutMode)
	}
	procSetConsoleCP.Call(cpUTF8)
	procSetConsoleOutputCP.Call(cpUTF8)
	defer func() {
		if origInCP != 0 {
			procSetConsoleCP.Call(origInCP)
		}
		if origOutCP != 0 {
			procSetConsoleOutputCP.Call(origOutCP)
		}
	}()

	var inRead, inWrite, outRead, outWrite syscall.Handle
	if err := syscall.CreatePipe(&inRead, &inWrite, nil, 0); err != nil {
		return runDirect(exe, args)
	}
	if err := syscall.CreatePipe(&outRead, &outWrite, nil, 0); err != nil {
		syscall.CloseHandle(inRead)
		syscall.CloseHandle(inWrite)
		return runDirect(exe, args)
	}

	pty := loadConPTY()
	cols, rows := consoleSize(syscall.Stdout)
	var hpc uintptr
	hr, _, _ := pty.create.Call(
		packCoord(cols, rows),
		uintptr(inRead),
		uintptr(outWrite),
		0,
		uintptr(unsafe.Pointer(&hpc)),
	)
	if hr != 0 {
		syscall.CloseHandle(inRead)
		syscall.CloseHandle(inWrite)
		syscall.CloseHandle(outRead)
		syscall.CloseHandle(outWrite)
		return runDirect(exe, args)
	}

	// Prepare extended startup info with ConPTY attribute.
	var attrSize uintptr
	procInitProcThreadAttrList.Call(0, 1, 0, uintptr(unsafe.Pointer(&attrSize)))
	attrBuf := make([]byte, attrSize)
	r1, _, _ := procInitProcThreadAttrList.Call(
		uintptr(unsafe.Pointer(&attrBuf[0])), 1, 0, uintptr(unsafe.Pointer(&attrSize)),
	)
	if r1 == 0 {
		pty.close.Call(hpc)
		return runDirect(exe, args)
	}
	defer procDeleteProcThreadAttrList.Call(uintptr(unsafe.Pointer(&attrBuf[0])))

	r1, _, _ = procUpdateProcThreadAttr.Call(
		uintptr(unsafe.Pointer(&attrBuf[0])),
		0,
		procThreadAttrPseudoConsole,
		hpc,
		unsafe.Sizeof(hpc),
		0,
		0,
	)
	if r1 == 0 {
		pty.close.Call(hpc)
		return runDirect(exe, args)
	}

	var si startupInfoEx
	si.StartupInfo.Cb = uint32(unsafe.Sizeof(si))
	si.AttributeList = unsafe.Pointer(&attrBuf[0])

	var pi syscall.ProcessInformation
	cmdLine, err := syscall.UTF16PtrFromString(quoteWinArgs(exe, args))
	if err != nil {
		pty.close.Call(hpc)
		return runDirect(exe, args)
	}
	r1, _, _ = procCreateProcessW.Call(
		0,
		uintptr(unsafe.Pointer(cmdLine)),
		0,
		0,
		0,
		extendedStartupInfoPresent,
		0,
		0,
		uintptr(unsafe.Pointer(&si)),
		uintptr(unsafe.Pointer(&pi)),
	)
	if r1 == 0 {
		pty.close.Call(hpc)
		syscall.CloseHandle(inRead)
		syscall.CloseHandle(inWrite)
		syscall.CloseHandle(outRead)
		syscall.CloseHandle(outWrite)
		return runDirect(exe, args)
	}

	// Close child-side pipe ends in parent so EOF propagates cleanly.
	syscall.CloseHandle(inRead)
	syscall.CloseHandle(outWrite)
	syscall.CloseHandle(pi.Thread)

	go raiseStatuslineTimeoutForChild(pi.Process, pi.ProcessId, exe)

	done := make(chan struct{})
	rw := NewRewriterWithSize(pal, int(cols), int(rows))

	// Resize watcher (low-frequency 350ms poll, ~0% CPU).
	go func() {
		lastC, lastR := cols, rows
		ticker := time.NewTicker(350 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				c, r := consoleSize(syscall.Stdout)
				if c != lastC || r != lastR {
					lastC, lastR = c, r
					rw.Resize(int(c), int(r))
					pty.resize.Call(hpc, packCoord(c, r))
				}
			}
		}
	}()

	// Stdin -> ConPTY input pump (lossless Win32 ReadConsoleInputW with Shift+Enter -> Kitty \x1b[13;2u
	// and Alt+P -> /model switcher preserving text in the prompt box).
	inFile := os.NewFile(uintptr(inWrite), "conpty-in")
	safeIn := &lockedWriter{w: inFile}
	mpCtrl := newModelPickerCtrl(rw.InspectPrompt, func(b []byte) error {
		_, err := safeIn.Write(b)
		return err
	})
	rw.SetOnScreenUpdate(mpCtrl.ScreenChanged)
	go pumpConsoleInput(syscall.Stdin, &probeWriter{w:mpCtrl, dir:"outer-input"}, rw.NoteUserEnter, mpCtrl.HandleAltP)

	// ConPTY output -> SGR & Pending-UI Rewriter -> Stdout pump.
	outFile := os.NewFile(uintptr(outRead), "conpty-out")
	var outWg sync.WaitGroup
	outWg.Add(1)
	go func() {
		defer outWg.Done()
		buf := make([]byte, 16384)
		inner := &probeWriter{w:io.Discard, dir:"inner-output"}
		outer := &probeWriter{w:os.Stdout, dir:"outer-output"}
		for {
			n, err := outFile.Read(buf)
			if n > 0 {
				inner.Write(buf[:n])
				rewritten := rw.Write(buf[:n])
				if len(rewritten) > 0 {
					_, _ = outer.Write(rewritten)
				}
			}
			if err != nil {
				if err != io.EOF {
					_ = err
				}
				return
			}
		}
	}()

	// Wait for real agy.exe to exit.
	_, _ = syscall.WaitForSingleObject(pi.Process, syscall.INFINITE)
	var exitCode uint32
	_ = syscall.GetExitCodeProcess(pi.Process, &exitCode)
	syscall.CloseHandle(pi.Process)

	close(done)
	// Closing the pseudoconsole signals EOF to outFile.
	pty.close.Call(hpc)
	_ = inFile.Close()
	outWg.Wait()
	_ = outFile.Close()

	return int(exitCode)
}

type probeWriter struct { w io.Writer; dir, tail string }
func (p *probeWriter) Write(b []byte) (int,error) {
	for _,ch := range b {
		p.tail += string([]byte{ch})
		if len(p.tail)>24 { p.tail=p.tail[1:] }
		for i,probe:=range []string{"\x1b]11;?", "\x1b]10;?", "rgb:", "0c0c/0c0c/0c0c", "\x1b[?2027$p", "\x1b[18t","\x1b[16t","\x1b[14t","\x1b[8;",";120t","\x1b[c","\x1b[>c","\x1b[6n","\x1b[?u","\x1b[?996n","\x1b[?2026$p","\x1b[?2048$p"} {
			if strings.HasSuffix(p.tail,probe) {
				f,err:=os.OpenFile(filepath.Join(wrapperRootDir(),"trace.log"),os.O_CREATE|os.O_APPEND|os.O_WRONLY,0600)
				if err==nil {fmt.Fprintln(f,os.Getenv("HERDR_PANE_ID"),p.dir,i);f.Close()}
			}
		}
	}
	return p.w.Write(b)
}

func main() {
	// Disable agy's startup background auto-updater by default on Windows:
	// auto_updater_windows.go spawns a detached child agy.exe that flashes a
	// visible console window on every new session. Explicit `agy update` still works.
	if _, ok := os.LookupEnv("AGY_CLI_DISABLE_AUTO_UPDATE"); !ok {
		_ = os.Setenv("AGY_CLI_DISABLE_AUTO_UPDATE", "true")
	}
	exe := realAgyPath()
	args := os.Args[1:]
	if len(args) > 1 && args[0] == statuslineTimeoutOp {
		os.Exit(patchRunningSessions(args[1:]))
	}
	if !isInteractiveTUI(args) {
		os.Exit(runDirect(exe, args))
	}
	os.Exit(runWithConPTY(exe, args))
}
