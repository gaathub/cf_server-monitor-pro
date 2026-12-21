//go:build !linux

package main

import (
	"context"
	"fmt"
	"os"
)

func instanceLock(node, role string) (func(), error)          { return func() {}, nil }
func platformSelfTest() error                                 { return fmt.Errorf("此程序的探针和终端服务仅支持 Linux") }
func printEnvironment() error                                 { return platformSelfTest() }
func runProbe(ctx context.Context, c Config, once bool) error { return platformSelfTest() }
func runTerminal(ctx context.Context, c Config) error         { return platformSelfTest() }
func runManaged(mode, path, role, action, task string) error  { return platformSelfTest() }

func processAlive(pid int) bool { return pid == os.Getpid() }
