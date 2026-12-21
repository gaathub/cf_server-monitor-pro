//go:build linux

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// 启动时刻防止容器重启或 PID 复用后误杀业务进程。
type supervisorState struct {
	PID     int    `json:"pid"`
	Started string `json:"started"`
}

func processStart(pid int) string {
	data, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return ""
	}
	end := bytes.LastIndexByte(data, ')')
	if end < 0 {
		return ""
	}
	fields := strings.Fields(string(data[end+1:]))
	if len(fields) < 20 || fields[0] == "Z" {
		return ""
	}
	boot, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(boot)) + ":" + fields[19]
}

func managedState(path string) supervisorState {
	var s supervisorState
	data, _ := os.ReadFile(path)
	if json.Unmarshal(data, &s) != nil || s.Started == "" || processStart(s.PID) != s.Started {
		return supervisorState{}
	}
	return s
}

// 每次写入时检查长度，防止无人值守容器的重连日志无限增长。
type boundedLog struct {
	path string
	mu   sync.Mutex
}

func (w *boundedLog) Write(data []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if info, err := os.Stat(w.path); err == nil && info.Size()+int64(len(data)) > 64*1024 {
		if err := os.Rename(w.path, w.path+".previous"); err != nil {
			return 0, err
		}
	}
	f, err := os.OpenFile(w.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	return f.Write(data)
}

func detached(args ...string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	cmd := exec.Command(exe, args...)
	// 独立 session 且不继承终端标准流；关闭 SSH/网页终端不会停止任务。
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

func runManaged(mode, path, role, action, task string) error {
	if role != "probe" && role != "terminal" {
		return fmt.Errorf("无效的服务名称")
	}
	c, err := loadConfig(path, role)
	if err != nil {
		return err
	}
	if mode == "background" || mode == "maintenance" {
		if task != "upgrade" && task != "uninstall" && task != "restart" {
			return fmt.Errorf("无效的后台任务")
		}
		if mode == "background" {
			return detached("maintenance", "--config", path, "--task", task)
		}
		unlock, err := instanceLock(c.NodeID, "maintenance")
		if err != nil {
			return fmt.Errorf("已有探针维护任务运行")
		}
		defer unlock()
		output := &boundedLog{path: filepath.Join(filepath.Dir(path), "upgrade.log")}
		log.SetOutput(output)
		if task == "upgrade" {
			err = runUpgrade(path)
		} else if task == "restart" {
			for _, role := range []string{"probe", "terminal"} {
				if err = runManaged("service", path, role, "restart", ""); err != nil {
					break
				}
			}
		} else {
			cmd := exec.Command("sh", filepath.Join(filepath.Dir(path), "installer.sh"), "--uninstall")
			cmd.Stdout, cmd.Stderr = output, output
			err = cmd.Run()
		}
		if err != nil {
			log.Printf("后台维护失败：%v", err)
		} else {
			log.Print("后台维护已完成")
		}
		return err
	}
	statePath := filepath.Join(c.StatusDir, role+"-supervisor.json")
	if mode == "service" {
		s := managedState(statePath)
		if action == "status" {
			if s.PID == 0 {
				return fmt.Errorf("%s 守护进程未运行", role)
			}
			fmt.Printf("%s 守护进程正在运行，PID %d\n", role, s.PID)
			return nil
		}
		if action != "start" && action != "stop" && action != "restart" {
			return fmt.Errorf("无效的服务操作")
		}
		if (action == "stop" || action == "restart") && s.PID != 0 {
			if err := syscall.Kill(s.PID, syscall.SIGTERM); err != nil {
				return err
			}
			deadline := time.Now().Add(15 * time.Second)
			for managedState(statePath).PID != 0 {
				if time.Now().After(deadline) {
					return fmt.Errorf("%s 守护进程未在期限内停止", role)
				}
				time.Sleep(50 * time.Millisecond)
			}
		}
		if action == "stop" || (action == "start" && s.PID != 0) {
			return nil
		}
		if err := detached("supervise", "--role", role, "--config", path); err != nil {
			return err
		}
		deadline := time.Now().Add(5 * time.Second)
		for managedState(statePath).PID == 0 {
			if time.Now().After(deadline) {
				return fmt.Errorf("%s 守护进程未能启动，请检查运行日志", role)
			}
			time.Sleep(50 * time.Millisecond)
		}
		return nil
	}
	unlock, err := instanceLock(c.NodeID, role+"-supervisor")
	if err != nil {
		return err
	}
	defer func() {
		unlock()
		_ = os.Remove(statePath)
	}()
	output := &boundedLog{path: filepath.Join(filepath.Dir(path), role+".log")}
	log.SetOutput(output)
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	state := supervisorState{os.Getpid(), processStart(os.Getpid())}
	if state.Started == "" {
		return fmt.Errorf("无法核实守护进程身份")
	}
	if err := atomicJSON(statePath, state); err != nil {
		return err
	}
	for ctx.Err() == nil {
		// 使用安装路径，升级回滚后自动运行磁盘上的正确版本。
		cmd := exec.Command(filepath.Join(filepath.Dir(path), "cfmonitor"), role, "--config", path)
		cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGTERM}
		cmd.Stdout, cmd.Stderr = output, output
		if err := cmd.Start(); err != nil {
			log.Printf("%s 启动失败：%v", role, err)
		} else {
			done := make(chan error, 1)
			go func() { done <- cmd.Wait() }()
			select {
			case err := <-done:
				log.Printf("%s 已退出：%v，稍后自动重启", role, err)
			case <-ctx.Done():
				_ = cmd.Process.Signal(syscall.SIGTERM)
				select {
				case <-done:
				case <-time.After(10 * time.Second):
					_ = cmd.Process.Kill()
					<-done
				}
				return nil
			}
		}
		if !wait(ctx, 3*time.Second) {
			break
		}
	}
	return nil
}

// /proc/1/stat 的启动时刻是容器 init 的启动时间，不使用宿主机开机时间。
func containerUptime() (uint64, string, error) {
	start := processStart(1)
	_, ticks, found := strings.Cut(start, ":")
	if !found {
		return 0, "", fmt.Errorf("无法读取容器启动时间")
	}
	n, err := strconv.ParseUint(ticks, 10, 64)
	if err != nil {
		return 0, "", err
	}
	data, err := os.ReadFile("/proc/uptime")
	if err != nil {
		return 0, "", err
	}
	fields := strings.Fields(string(data))
	if len(fields) == 0 {
		return 0, "", fmt.Errorf("无法读取系统计时")
	}
	up, err := strconv.ParseFloat(fields[0], 64)
	if err != nil {
		return 0, "", err
	}
	// Linux 导出的 /proc stat 时钟单位固定为 USER_HZ（100）。
	return uint64(max(0, up-float64(n)/100)), start, nil
}
