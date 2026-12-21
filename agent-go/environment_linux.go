//go:build linux

package main

import (
	"fmt"
	"os"
	"strings"
)

// 安装器和指标采集共用此判断。只返回证据名称，不输出 PID 1 环境中的业务密钥。
func containerEvidence(readFile func(string) ([]byte, error), getenv func(string) string) string {
	for _, path := range []string{"/.dockerenv", "/run/.containerenv", "/run/systemd/container"} {
		if _, err := readFile(path); err == nil {
			return "容器运行时标记"
		}
	}
	if getenv("container") != "" {
		return "当前进程的容器标记"
	}
	data, _ := readFile("/proc/1/environ")
	for _, entry := range strings.Split(string(data), "\x00") {
		if value, ok := strings.CutPrefix(entry, "container="); ok && value != "" {
			return "PID 1 的容器标记"
		}
	}
	data, _ = readFile("/proc/1/cgroup")
	for _, name := range []string{"docker", "kubepods", "containerd", "libpod", "lxc"} {
		if strings.Contains(string(data), name) {
			return "容器 cgroup 路径"
		}
	}
	data, _ = readFile("/proc/self/mountinfo")
	overlayRoot, cgroupMount := false, false
	configMounts := map[string]bool{}
	for _, line := range strings.Split(string(data), "\n") {
		before, after, ok := strings.Cut(line, " - ")
		left, right := strings.Fields(before), strings.Fields(after)
		if !ok || len(left) < 5 || len(right) < 3 {
			continue
		}
		target := left[4]
		if (target == "/sys/fs/cgroup" || strings.HasPrefix(target, "/sys/fs/cgroup/")) && (right[0] == "cgroup" || right[0] == "cgroup2") {
			cgroupMount = true
			if left[3] != "/" {
				return "隔离的 cgroup 子树挂载"
			}
		}
		if target == "/" && (right[0] == "overlay" || right[0] == "fuse.overlayfs") {
			overlayRoot = true
		}
		if target == "/etc/hostname" || target == "/etc/hosts" || target == "/etc/resolv.conf" {
			configMounts[target] = true
			// 仅检查容器内的配置挂载；宿主机挂载的 Docker 数据目录不算容器证据。
			for _, runtimePath := range []string{"docker/containers/", "containers/storage/", "kubelet/pods/"} {
				if strings.Contains(left[3], runtimePath) {
					return "容器运行时配置挂载"
				}
			}
		}
	}
	// 单独的 overlay 根目录也可能出现在 Live 系统；必须同时具备容器配置和资源挂载。
	if overlayRoot && cgroupMount && len(configMounts) >= 2 {
		return "隔离根文件系统、配置与 cgroup 组合挂载"
	}
	return ""
}

func printEnvironment() error {
	if evidence := containerEvidence(os.ReadFile, os.Getenv); evidence != "" {
		fmt.Println("container|" + evidence)
		return nil
	}
	init, err := os.ReadFile("/proc/1/comm")
	if err != nil {
		init = []byte("不可读取")
	}
	// 仅显示进程名，不读取命令行；%q 转义控制字符，便于安全展示未知环境。
	mounts, _ := os.ReadFile("/proc/self/mountinfo")
	cgroup := "未发现"
	if strings.Contains(string(mounts), " - cgroup ") || strings.Contains(string(mounts), " - cgroup2 ") {
		cgroup = "可见"
	}
	fmt.Printf("host|未发现明确容器证据；PID 1=%q；cgroup 挂载=%s\n", strings.TrimSpace(string(init)), cgroup)
	return nil
}
