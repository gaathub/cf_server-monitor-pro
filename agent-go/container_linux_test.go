//go:build linux

package main

import (
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

func TestCgroupMountResolution(t *testing.T) {
	for _, item := range []struct{ name, groups, mounts, key, expected string }{
		{"命名空间根", "0::/\n", "1 0 0:1 /docker/node /sys/fs/cgroup ro - cgroup2 cgroup rw", "v2", "/sys/fs/cgroup"},
		{"宿主路径映射", "0::/docker/node/service\n", "1 0 0:1 /docker/node /sys/fs/cgroup ro - cgroup2 cgroup rw", "v2", "/sys/fs/cgroup/service"},
		{"越界不可映射", "0::/docker/other\n", "1 0 0:1 /docker/node /sys/fs/cgroup ro - cgroup2 cgroup rw", "v2", ""},
		{"旧版组合控制器", "2:cpu,cpuacct:/docker/node\n", "1 0 0:1 / /sys/fs/cgroup/cpu,cpuacct ro - cgroup cgroup rw,cpu,cpuacct", "cpuacct", "/sys/fs/cgroup/cpu,cpuacct/docker/node"},
	} {
		t.Run(item.name, func(t *testing.T) {
			if actual := cgroupPaths(item.groups, item.mounts)[item.key]; actual != item.expected {
				t.Fatalf("得到 %q，期望 %q", actual, item.expected)
			}
		})
	}
}

func TestContainerMetricsRespectLimitsAndCounters(t *testing.T) {
	for _, v2 := range []bool{true, false} {
		t.Run(strconv.FormatBool(v2), func(t *testing.T) {
			root := t.TempDir()
			write := func(name, content string) {
				t.Helper()
				if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0600); err != nil {
					t.Fatal(err)
				}
			}
			s := &containerStats{cpu: root, cpuacct: root, memory: root, cpuset: root, sampled: time.Now().Add(-time.Second)}
			if v2 {
				s.v2 = root
				write("cpu.stat", "usage_usec 250000\nuser_usec 200000\n")
				write("cpu.max", "50000 100000\n")
				write("cpuset.cpus.effective", "0-3\n")
				write("memory.current", "67108864\n")
				write("memory.max", "268435456\n")
				write("memory.swap.current", "1048576\n")
				write("memory.swap.max", "33554432\n")
			} else {
				write("cpuacct.usage", "250000000\n")
				write("cpu.cfs_quota_us", "50000\n")
				write("cpu.cfs_period_us", "100000\n")
				write("cpuset.cpus", "0-3\n")
				write("memory.usage_in_bytes", "67108864\n")
				write("memory.limit_in_bytes", "268435456\n")
				write("memory.memsw.usage_in_bytes", "68157440\n")
				write("memory.memsw.limit_in_bytes", "301989888\n")
			}
			if n := s.capacity(); n != 0.5 {
				t.Fatalf("CPU 配额错误：%v", n)
			}
			m, err := s.sample()
			if err != nil {
				t.Fatal(err)
			}
			for key, expected := range map[string]string{"ram_total": "256", "ram_used": "64", "ram": "25.00", "swap_total": "32", "swap_used": "1", "metrics_scope": "container"} {
				if m[key] != expected {
					t.Fatalf("%s=%q，期望 %q", key, m[key], expected)
				}
			}
			pct, _ := strconv.ParseFloat(m["cpu"], 64)
			if pct < 30 || pct > 55 {
				t.Fatalf("CPU 应为半核配额的约 50%%，实际 %v", pct)
			}
			s.previous = 1 << 60
			m, err = s.sample()
			if err != nil || m["cpu"] != "0.00" {
				t.Fatalf("计数器回退必须归零：%v %v", m, err)
			}
			if v2 {
				write("cpu.stat", "invalid\n")
			} else {
				write("cpuacct.usage", "invalid\n")
			}
			if _, err := s.sample(); err == nil {
				t.Fatal("损坏统计不能回退为宿主机指标")
			}
		})
	}
}

func TestSupervisorIdentityRejectsStalePID(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	s := supervisorState{os.Getpid(), processStart(os.Getpid())}
	if s.Started == "" {
		t.Fatal("无法读取当前进程身份")
	}
	if err := atomicJSON(path, s); err != nil {
		t.Fatal(err)
	}
	if managedState(path).PID != s.PID {
		t.Fatal("当前身份没有通过")
	}
	s.Started = "过期启动标识"
	if err := atomicJSON(path, s); err != nil {
		t.Fatal(err)
	}
	if managedState(path).PID != 0 {
		t.Fatal("过期身份不能用于停止当前 PID")
	}
}
