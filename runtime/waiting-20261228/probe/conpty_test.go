//go:build windows

package main

import (
	"os"
	"strings"
	"testing"
)

func TestLoadConPTYPrefersOpenConsoleDLL(t *testing.T) {
	pty := loadConPTY()
	if pty.create == nil || pty.resize == nil || pty.close == nil {
		t.Fatalf("expected non-nil ConPTY procs, got %+v", pty)
	}
	if _, err := os.Stat(`F:\soft\Herdr\bin\conpty\conpty.dll`); err == nil {
		if !strings.HasSuffix(strings.ToLower(pty.source), `conpty.dll`) {
			t.Fatalf("expected conpty.dll to be loaded, got %q", pty.source)
		}
	}
}
