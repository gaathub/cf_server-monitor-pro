//go:build linux

package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

func processAlive(pid int) bool { return pid > 0 && syscall.Kill(pid, 0) == nil }

// PTY 创建独立 session；同 SID 的前台、后台作业都属于该终端。
func signalShellSession(session int, signal syscall.Signal) {
	paths, _ := filepath.Glob("/proc/[0-9]*/stat")
	for _, path := range paths {
		data, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		end := bytes.LastIndexByte(data, ')')
		if end < 0 {
			continue
		}
		fields := strings.Fields(string(data[end+1:]))
		if len(fields) < 4 {
			continue
		}
		sid, _ := strconv.Atoi(fields[3])
		pid, _ := strconv.Atoi(filepath.Base(filepath.Dir(path)))
		if sid == session && pid > 0 {
			syscall.Kill(pid, signal)
		}
	}
	// 主进程可能刚退出或 /proc 受限；仍尝试清理原进程组。
	syscall.Kill(-session, signal)
}
