//go:build linux

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/shirou/gopsutil/v4/mem"
)

// 只读取容器 init 所在的 cgroup；不因探针自己的服务分组而漏掉业务进程。
type containerStats struct {
	v2, cpu, cpuacct, memory, cpuset string
	previous                         uint64
	sampled                          time.Time
}

func inContainer() bool {
	for _, path := range []string{"/.dockerenv", "/run/.containerenv"} {
		if _, err := os.Stat(path); err == nil {
			return true
		}
	}
	data, _ := os.ReadFile("/proc/1/cgroup")
	for _, name := range []string{"docker", "kubepods", "containerd", "libpod", "lxc"} {
		if strings.Contains(string(data), name) {
			return true
		}
	}
	return os.Getenv("container") != ""
}

func cgroupPaths(groups, mounts string) map[string]string {
	paths := map[string]string{}
	unescape := strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)
	for _, line := range strings.Split(groups, "\n") {
		parts := strings.SplitN(line, ":", 3)
		if len(parts) != 3 {
			continue
		}
		for _, mount := range strings.Split(mounts, "\n") {
			before, after, ok := strings.Cut(mount, " - ")
			left, right := strings.Fields(before), strings.Fields(after)
			if !ok || len(left) < 5 || len(right) < 3 {
				continue
			}
			if (parts[1] == "" && right[0] != "cgroup2") || (parts[1] != "" && right[0] != "cgroup") {
				continue
			}
			root, group := filepath.Clean(unescape.Replace(left[3])), filepath.Clean(parts[2])
			rel := "."
			if group != "/" {
				var err error
				rel, err = filepath.Rel(root, group)
				if err != nil || rel == ".." || strings.HasPrefix(rel, "../") {
					continue
				}
			}
			path := filepath.Join(unescape.Replace(left[4]), rel)
			if parts[1] == "" {
				paths["v2"] = path
				continue
			}
			for _, controller := range strings.Split(parts[1], ",") {
				if strings.Contains(","+right[2]+",", ","+controller+",") {
					paths[controller] = path
				}
			}
		}
	}
	return paths
}

func newContainerStats() (*containerStats, error) {
	groups, err := os.ReadFile("/proc/1/cgroup")
	if err != nil {
		return nil, err
	}
	mounts, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return nil, err
	}
	paths := cgroupPaths(string(groups), string(mounts))
	s := &containerStats{v2: paths["v2"], cpu: paths["cpu"], cpuacct: paths["cpuacct"], memory: paths["memory"], cpuset: paths["cpuset"]}
	if s.v2 == "" && (s.cpuacct == "" || s.memory == "") {
		return nil, fmt.Errorf("无法定位本容器的 CPU/内存 cgroup，请检查只读 cgroup 挂载")
	}
	s.previous, err = s.cpuUsage()
	s.sampled = time.Now()
	return s, err
}

func readCounter(path string) (uint64, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0, err
	}
	return strconv.ParseUint(strings.TrimSpace(string(data)), 10, 64)
}

func (s *containerStats) cpuUsage() (uint64, error) {
	if s.v2 == "" {
		return readCounter(filepath.Join(s.cpuacct, "cpuacct.usage"))
	}
	data, err := os.ReadFile(filepath.Join(s.v2, "cpu.stat"))
	if err != nil {
		return 0, err
	}
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 2 && fields[0] == "usage_usec" {
			n, err := strconv.ParseUint(fields[1], 10, 64)
			return n * 1000, err
		}
	}
	return 0, fmt.Errorf("容器 CPU 统计缺少 usage_usec")
}

func cpuSetCount(value string) int {
	count := 0
	for _, part := range strings.Split(strings.TrimSpace(value), ",") {
		start, end, ranged := strings.Cut(part, "-")
		a, err := strconv.Atoi(start)
		if err != nil || a < 0 {
			return 0
		}
		b := a
		if ranged {
			b, err = strconv.Atoi(end)
		}
		if err != nil || b < a {
			return 0
		}
		count += b - a + 1
	}
	return count
}

// 逐层读取当前可见的配额，取最紧限制；父级限制同样约束容器。
func (s *containerStats) capacity() float64 {
	cores := float64(runtime.NumCPU())
	root := s.cpu
	if s.v2 != "" {
		root = s.v2
	}
	for dir := root; dir != "" && dir != "."; dir = filepath.Dir(dir) {
		quota, period := float64(0), float64(0)
		if s.v2 != "" {
			data, _ := os.ReadFile(filepath.Join(dir, "cpu.max"))
			fields := strings.Fields(string(data))
			if len(fields) == 2 {
				quota, _ = strconv.ParseFloat(fields[0], 64)
				period, _ = strconv.ParseFloat(fields[1], 64)
			}
		} else {
			data, _ := os.ReadFile(filepath.Join(dir, "cpu.cfs_quota_us"))
			quota, _ = strconv.ParseFloat(strings.TrimSpace(string(data)), 64)
			data, _ = os.ReadFile(filepath.Join(dir, "cpu.cfs_period_us"))
			period, _ = strconv.ParseFloat(strings.TrimSpace(string(data)), 64)
		}
		if quota > 0 && period > 0 {
			cores = min(cores, quota/period)
		}
		if dir == "/" {
			break
		}
	}
	set := filepath.Join(s.cpuset, "cpuset.cpus")
	if s.v2 != "" {
		set = filepath.Join(s.v2, "cpuset.cpus.effective")
	}
	if data, err := os.ReadFile(set); err == nil {
		if n := cpuSetCount(string(data)); n > 0 {
			cores = min(cores, float64(n))
		}
	}
	return cores
}

func (s *containerStats) sample() (map[string]string, error) {
	usage, err := s.cpuUsage()
	if err != nil {
		return nil, fmt.Errorf("读取容器 CPU 失败：%w", err)
	}
	now, pct := time.Now(), 0.0
	cores := s.capacity()
	if elapsed := now.Sub(s.sampled).Seconds(); elapsed > 0 && usage >= s.previous {
		pct = min(100, float64(usage-s.previous)/1e9/elapsed/cores*100)
	}
	s.previous, s.sampled = usage, now
	ram, err := mem.VirtualMemory()
	if err != nil {
		return nil, err
	}
	root, usedName, limitName := s.memory, "memory.usage_in_bytes", "memory.limit_in_bytes"
	if s.v2 != "" {
		root, usedName, limitName = s.v2, "memory.current", "memory.max"
	}
	used, err := readCounter(filepath.Join(root, usedName))
	if err != nil {
		return nil, fmt.Errorf("读取容器内存失败：%w", err)
	}
	limit := ram.Total
	for dir := root; dir != "" && dir != "."; dir = filepath.Dir(dir) {
		if n, err := readCounter(filepath.Join(dir, limitName)); err == nil && n > 0 {
			limit = min(limit, n)
		}
		if dir == "/" {
			break
		}
	}
	if limit == 0 {
		return nil, fmt.Errorf("容器可用内存上限无效")
	}
	swapUsed, swapLimit := uint64(0), uint64(0)
	if s.v2 != "" {
		swapUsed, _ = readCounter(filepath.Join(root, "memory.swap.current"))
		swapLimit, _ = readCounter(filepath.Join(root, "memory.swap.max"))
	} else {
		if combined, e := readCounter(filepath.Join(root, "memory.memsw.usage_in_bytes")); e == nil && combined >= used {
			swapUsed = combined - used
		}
		if combined, e := readCounter(filepath.Join(root, "memory.memsw.limit_in_bytes")); e == nil && combined > limit && combined < 1<<60 {
			swapLimit = combined - limit
		}
	}
	up, boot, err := containerUptime()
	if err != nil {
		return nil, err
	}
	return map[string]string{
		"cpu": fmt.Sprintf("%.2f", pct), "cpu_info": fmt.Sprintf("容器配额：%.2f 核", cores),
		"ram":       fmt.Sprintf("%.2f", min(100, float64(used)/float64(limit)*100)),
		"ram_total": strconv.FormatUint(limit/1024/1024, 10), "ram_used": strconv.FormatUint(used/1024/1024, 10),
		"swap_total": strconv.FormatUint(swapLimit/1024/1024, 10), "swap_used": strconv.FormatUint(swapUsed/1024/1024, 10),
		"uptime":    fmt.Sprintf("%d days, %02d:%02d", up/86400, up%86400/3600, up%3600/60),
		"boot_time": now.Add(-time.Duration(up) * time.Second).Format("2006-01-02 15:04:05"), "boot_id": boot,
		"virt": "容器", "load": "容器不提供独立负载", "metrics_scope": "container",
	}, nil
}
