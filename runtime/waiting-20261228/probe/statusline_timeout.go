//go:build windows

package main

// agy gives a custom statusLine command a hard-coded 5 s (context.WithTimeout in
// store.(*StatusLineRunner).run) and has no setting for it. When the PC is saturated,
// Windows alone can need longer than that to start cmd.exe, and agy then prints
// "Statusline error" although the renderer itself takes a few milliseconds.
//
// The limit is raised to about 60 s in the memory of the agy process only. The file on
// disk stays untouched, so signatures and updates are unaffected. A newer refresh still
// cancels an older run silently, exactly as before.
//
// Only one byte differs between the two values, so the write is atomic even while the
// code is running. Anything unexpected leaves the process as it was.

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

const (
	statuslineFunc      = "/store.(*StatusLineRunner).run"
	timeoutByteOffset   = 6    // 48 b9 <imm64 LE>: byte 4 of the immediate
	timeoutStockByte    = 0x01 // 0x012A05F200 ns = 5 s
	timeoutRaisedByte   = 0x0e // 0x0E2A05F200 ns = 60.8 s
	pageExecReadWrite   = 0x40
	processPatchAccess  = 0x0008 | 0x0010 | 0x0020 | 0x1000 // VM_OPERATION|VM_READ|VM_WRITE|QUERY_LIMITED
	statuslineTimeoutOp = "--patch-statusline-timeout"
)

// movabs rcx, 5000000000
var timeoutStockCode = []byte{0x48, 0xb9, 0x00, 0xf2, 0x05, 0x2a, 0x01, 0x00, 0x00, 0x00}

var (
	procReadProcessMemory   = kernel32.NewProc("ReadProcessMemory")
	procWriteProcessMemory  = kernel32.NewProc("WriteProcessMemory")
	procVirtualProtectEx    = kernel32.NewProc("VirtualProtectEx")
	procQueryImageName      = kernel32.NewProc("QueryFullProcessImageNameW")
	procNtQueryInfoProcess  = syscall.NewLazyDLL("ntdll.dll").NewProc("NtQueryInformationProcess")
	errTimeoutSiteNotFound  = errors.New("5 s statusline limit not found in this agy build")
	errTimeoutUnexpectedMem = errors.New("process memory does not match the agy file")
)

type timeoutSite struct {
	Size  int64  `json:"size"`
	MTime int64  `json:"mtime"`
	RVA   uint64 `json:"rva"` // 0 = this build was searched and has no such site
}

type peSection struct {
	va, size, raw, rawSize uint64
	name                   string
}

func u16(b []byte, off uint64) uint64 { return uint64(binary.LittleEndian.Uint16(b[off:])) }
func u32(b []byte, off uint64) uint64 { return uint64(binary.LittleEndian.Uint32(b[off:])) }
func u64(b []byte, off uint64) uint64 { return binary.LittleEndian.Uint64(b[off:]) }

// findTimeoutRVA locates the instruction through Go's function table, so it does not
// depend on addresses of one agy version.
func findTimeoutRVA(img []byte) (rva uint64, err error) {
	defer func() {
		if recover() != nil { // truncated or unknown layout
			rva, err = 0, errTimeoutSiteNotFound
		}
	}()
	pe := u32(img, 0x3c)
	if string(img[pe:pe+4]) != "PE\x00\x00" {
		return 0, errTimeoutSiteNotFound
	}
	opt := pe + 24
	base := u64(img, opt+24)
	secs := make([]peSection, 0, 16)
	for i, at := uint64(0), opt+u16(img, pe+20); i < u16(img, pe+6); i, at = i+1, at+40 {
		secs = append(secs, peSection{
			name: strings.TrimRight(string(img[at:at+8]), "\x00"),
			size: u32(img, at+8), va: u32(img, at+12), rawSize: u32(img, at+16), raw: u32(img, at+20),
		})
	}
	var text peSection
	for _, s := range secs {
		if s.name == ".text" {
			text = s
		}
	}
	magic := []byte{0xf1, 0xff, 0xff, 0xff, 0, 0, 1, 8}
	for from := uint64(0); ; {
		i := bytes.Index(img[from:], magic)
		if i < 0 {
			return 0, errTimeoutSiteNotFound
		}
		tab := from + uint64(i)
		from = tab + 8
		n, start, names, funcs := u64(img, tab+8), u64(img, tab+24), tab+u64(img, tab+32), tab+u64(img, tab+64)
		if n < 1000 || n > 5_000_000 || funcs+n*8 > uint64(len(img)) || names > uint64(len(img)) {
			continue
		}
		if start == 0 {
			start = base + text.va
		}
		for f := uint64(0); f < n; f++ {
			entry, off := u32(img, funcs+f*8), u32(img, funcs+f*8+4)
			name := img[names+u32(img, funcs+off+4):]
			if len(name) > 256 {
				name = name[:256]
			}
			if e := bytes.IndexByte(name, 0); e < 0 || !bytes.HasSuffix(name[:e], []byte(statuslineFunc)) {
				continue
			}
			funcRVA := start - base + entry
			raw := funcRVA - text.va + text.raw
			code := img[raw : raw+u32(img, funcs+(f+1)*8)-entry]
			at := bytes.Index(code, timeoutStockCode)
			if at < 0 || bytes.Count(code, timeoutStockCode) != 1 {
				return 0, errTimeoutSiteNotFound
			}
			return funcRVA + uint64(at), nil
		}
	}
}

// withMappedFile avoids pulling the 300+ MB executable into this process's heap.
func withMappedFile(path string, fn func([]byte)) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return err
	}
	m, err := syscall.CreateFileMapping(syscall.Handle(f.Fd()), nil, syscall.PAGE_READONLY, 0, 0, nil)
	if err != nil {
		return err
	}
	defer syscall.CloseHandle(m)
	p, err := syscall.MapViewOfFile(m, syscall.FILE_MAP_READ, 0, 0, 0)
	if err != nil {
		return err
	}
	defer syscall.UnmapViewOfFile(p)
	fn(unsafe.Slice((*byte)(*(*unsafe.Pointer)(unsafe.Pointer(&p))), st.Size()))
	return nil
}

// timeoutRVA searches each agy build once and remembers the result.
func timeoutRVA(exe, cache string) (uint64, error) {
	st, err := os.Stat(exe)
	if err != nil {
		return 0, err
	}
	var c timeoutSite
	if b, e := os.ReadFile(cache); e != nil || json.Unmarshal(b, &c) != nil || c.Size != st.Size() || c.MTime != st.ModTime().UnixNano() {
		c = timeoutSite{Size: st.Size(), MTime: st.ModTime().UnixNano()}
		if err := withMappedFile(exe, func(img []byte) { c.RVA, _ = findTimeoutRVA(img) }); err != nil {
			return 0, err
		}
		if b, e := json.Marshal(c); e == nil {
			tmp := cache + "." + strconv.Itoa(os.Getpid()) + ".tmp"
			if os.WriteFile(tmp, b, 0o644) != nil || os.Rename(tmp, cache) != nil {
				_ = os.Remove(tmp)
			}
		}
	}
	if c.RVA == 0 {
		return 0, errTimeoutSiteNotFound
	}
	return c.RVA, nil
}

func readMem(p syscall.Handle, addr uint64, buf []byte) bool {
	var n uintptr
	r, _, _ := procReadProcessMemory.Call(uintptr(p), uintptr(addr), uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)), uintptr(unsafe.Pointer(&n)))
	return r != 0 && int(n) == len(buf)
}

func raiseStatuslineTimeout(p syscall.Handle, rva uint64) error {
	var info [6]uint64 // PROCESS_BASIC_INFORMATION; [1] = PEB
	if st, _, _ := procNtQueryInfoProcess.Call(uintptr(p), 0, uintptr(unsafe.Pointer(&info[0])), unsafe.Sizeof(info), 0); st != 0 {
		return fmt.Errorf("NtQueryInformationProcess: %#x", st)
	}
	word := make([]byte, 8)
	if !readMem(p, info[1]+0x10, word) { // PEB.ImageBaseAddress
		return errTimeoutUnexpectedMem
	}
	addr := u64(word, 0) + rva
	code := make([]byte, len(timeoutStockCode))
	if !readMem(p, addr, code) {
		return errTimeoutUnexpectedMem
	}
	raised := bytes.Clone(timeoutStockCode)
	raised[timeoutByteOffset] = timeoutRaisedByte
	if bytes.Equal(code, raised) {
		return nil
	}
	if !bytes.Equal(code, timeoutStockCode) {
		return errTimeoutUnexpectedMem
	}
	target := uintptr(addr + timeoutByteOffset)
	var old, ignored uint32
	// The page stays executable throughout; other threads may be running in it.
	if r, _, e := procVirtualProtectEx.Call(uintptr(p), target, 1, pageExecReadWrite, uintptr(unsafe.Pointer(&old))); r == 0 {
		return fmt.Errorf("VirtualProtectEx: %w", e)
	}
	b := []byte{timeoutRaisedByte}
	r, _, e := procWriteProcessMemory.Call(uintptr(p), target, uintptr(unsafe.Pointer(&b[0])), 1, 0)
	procVirtualProtectEx.Call(uintptr(p), target, 1, uintptr(old), uintptr(unsafe.Pointer(&ignored)))
	if r == 0 {
		return fmt.Errorf("WriteProcessMemory: %w", e)
	}
	if !readMem(p, addr, code) || !bytes.Equal(code, raised) {
		return errTimeoutUnexpectedMem
	}
	return nil
}

func timeoutStateFile(name string) string {
	dir := filepath.Join(os.TempDir(), "agy-statusline-cache")
	_ = os.MkdirAll(dir, 0o755)
	return filepath.Join(dir, name)
}

func timeoutCachePath() string { return timeoutStateFile("timeout-site.json") }

func noteTimeout(pid uint32, err error) {
	path := timeoutStateFile("timeout.log")
	if st, e := os.Stat(path); e == nil && st.Size() > 64*1024 {
		_ = os.Remove(path)
	}
	f, e := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if e != nil {
		return
	}
	defer f.Close()
	result := "ok"
	if err != nil {
		result = err.Error()
	}
	fmt.Fprintf(f, "%s pid=%d %s\n", time.Now().Format("2006-01-02 15:04:05"), pid, result)
}

func raiseStatuslineTimeoutForChild(p syscall.Handle, pid uint32, exe string) {
	defer func() { _ = recover() }()
	if os.Getenv("AGY_STOCK_STATUSLINE_TIMEOUT") != "" {
		return
	}
	rva, err := timeoutRVA(exe, timeoutCachePath())
	if err == nil {
		err = raiseStatuslineTimeout(p, rva)
	}
	noteTimeout(pid, err)
}

// patchRunningSessions handles `agy --patch-statusline-timeout <pid>...` for sessions
// started before this feature existed. Only the real agy executable is accepted.
func patchRunningSessions(pids []string) int {
	exe, rc := realAgyPath(), 0
	rva, err := timeoutRVA(exe, timeoutCachePath())
	if err != nil {
		fmt.Println(err)
		return 1
	}
	for _, s := range pids {
		pid, e := strconv.ParseUint(s, 10, 32)
		if e == nil {
			e = patchPID(uint32(pid), exe, rva)
		}
		if e != nil {
			rc = 1
			fmt.Println(s, e)
			continue
		}
		fmt.Println(s, "ok")
	}
	return rc
}

func patchPID(pid uint32, exe string, rva uint64) error {
	h, err := syscall.OpenProcess(processPatchAccess, false, pid)
	if err != nil {
		return err
	}
	defer syscall.CloseHandle(h)
	var name [1024]uint16
	n := uint32(len(name))
	if r, _, e := procQueryImageName.Call(uintptr(h), 0, uintptr(unsafe.Pointer(&name[0])), uintptr(unsafe.Pointer(&n))); r == 0 {
		return e
	}
	if !strings.EqualFold(syscall.UTF16ToString(name[:n]), exe) {
		return errors.New("not the installed agy executable")
	}
	err = raiseStatuslineTimeout(h, rva)
	noteTimeout(pid, err)
	return err
}
