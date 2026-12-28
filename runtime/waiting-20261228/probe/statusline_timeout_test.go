//go:build windows

package main

import (
	"encoding/binary"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestRaisedTimeoutValue(t *testing.T) {
	b := append([]byte{}, timeoutStockCode...)
	if d := time.Duration(binary.LittleEndian.Uint64(b[2:])); d != 5*time.Second || b[timeoutByteOffset] != timeoutStockByte {
		t.Fatalf("stock limit = %v", d)
	}
	b[timeoutByteOffset] = timeoutRaisedByte
	if d := time.Duration(binary.LittleEndian.Uint64(b[2:])); d < 60*time.Second || d > 61*time.Second {
		t.Fatalf("raised limit = %v", d)
	}
}

func TestUnknownBinaryIsLeftAlone(t *testing.T) {
	for _, img := range [][]byte{nil, make([]byte, 4096), []byte("MZ")} {
		if _, err := findTimeoutRVA(img); err == nil {
			t.Fatal("expected no site")
		}
	}
	exe, _ := os.Executable() // a Go program without agy's status line
	if _, err := timeoutRVA(exe, filepath.Join(t.TempDir(), "c.json")); err != errTimeoutSiteNotFound {
		t.Fatalf("err = %v", err)
	}
}

func TestInstalledAgy(t *testing.T) {
	exe := realAgyPath()
	if _, err := os.Stat(exe); err != nil {
		t.Skip("agy not installed")
	}
	cache := filepath.Join(t.TempDir(), "c.json")
	start := time.Now()
	rva, err := timeoutRVA(exe, cache)
	if err != nil {
		t.Fatal(err)
	}
	first := time.Since(start)
	start = time.Now()
	again, err := timeoutRVA(exe, cache)
	if err != nil || again != rva {
		t.Fatalf("cached rva %#x, %v", again, err)
	}
	t.Logf("rva %#x, first %v, cached %v", rva, first, time.Since(start))

	// Suspended, so no agy code runs; checks base lookup, write and refusal.
	cmd := exec.Command(exe, "--version")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000 | 0x4}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	h, err := syscall.OpenProcess(processPatchAccess, false, uint32(cmd.Process.Pid))
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.CloseHandle(h)
	if err := raiseStatuslineTimeout(h, rva+1); err == nil {
		t.Fatal("wrong address must be refused")
	}
	for i := 0; i < 2; i++ { // second pass: already raised
		if err := raiseStatuslineTimeout(h, rva); err != nil {
			t.Fatal(err)
		}
	}
}
