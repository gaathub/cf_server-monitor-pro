//go:build linux

package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/disk"
	"github.com/shirou/gopsutil/v4/host"
	"github.com/shirou/gopsutil/v4/load"
	"github.com/shirou/gopsutil/v4/mem"
	gnet "github.com/shirou/gopsutil/v4/net"
)

func instanceLock(node, role string) (func(), error) {
	l, err := net.Listen("unix", "@cfmonitor:"+role+":"+node)
	if err != nil {
		return nil, fmt.Errorf("该节点已有%s进程运行", role)
	}
	return func() { l.Close() }, nil
}
func randomID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b[:])
}

// collector 静态系统信息只读一次，动态数据从内核统计读取，不启动外部命令。
type collector struct {
	c                Config
	static           map[string]string
	prev             cpu.TimesStat
	sampled          time.Time
	rx, tx           uint64
	lastPing, lastIP time.Time
	dynamic          map[string]string
	http             *http.Client
	container        *containerStats
}

func newCollector(c Config) (*collector, error) {
	h, err := host.Info()
	if err != nil {
		return nil, fmt.Errorf("读取系统信息失败：%w", err)
	}
	info, _ := cpu.Info()
	cpuInfo := "未知 CPU"
	if len(info) > 0 {
		cpuInfo = info[0].ModelName
	}
	cores, _ := cpu.Counts(true)
	bootID, _ := os.ReadFile("/proc/sys/kernel/random/boot_id")
	s := map[string]string{
		"agent_os": "linux",
		"os":       strings.TrimSpace(h.Platform + " " + h.PlatformVersion), "arch": h.KernelArch,
		"boot_time": time.Unix(int64(h.BootTime), 0).Format("2006-01-02 15:04:05"),
		"boot_id":   strings.TrimSpace(string(bootID)), "cpu_info": fmt.Sprintf("%s (%d Cores)", cpuInfo, cores),
		"virt": strings.ToUpper(h.VirtualizationSystem),
	}
	stats, err := cpu.Times(false)
	if err != nil || len(stats) == 0 {
		return nil, fmt.Errorf("无法读取 CPU 计数")
	}
	p := &collector{c: c, static: s, prev: stats[0], sampled: time.Now(), dynamic: map[string]string{"ip_v4": "0", "ip_v6": "0", "ping_ct": "0", "ping_cu": "0", "ping_cm": "0", "ping_bd": "0"}, http: newHTTPClient()}
	if c.MetricsScope == "container" || (c.MetricsScope == "" && containerEvidence(os.ReadFile, os.Getenv) != "") {
		p.container, err = newContainerStats()
		if err != nil {
			return nil, err
		}
	}
	return p, nil
}
func (p *collector) selected(name string) bool {
	match := len(p.c.IncludeInterfaces) == 0
	for _, pattern := range p.c.IncludeInterfaces {
		if yes, _ := filepath.Match(pattern, name); yes {
			match = true
		}
	}
	for _, pattern := range p.c.ExcludeInterfaces {
		if yes, _ := filepath.Match(pattern, name); yes {
			return false
		}
	}
	return match
}
func (p *collector) sample() (map[string]string, error) {
	m := make(map[string]string, 40)
	for k, v := range p.static {
		m[k] = v
	}
	for k, v := range p.dynamic {
		m[k] = v
	}
	ram, err := mem.VirtualMemory()
	if err != nil {
		return nil, err
	}
	swap, err := mem.SwapMemory()
	if err != nil {
		return nil, err
	}
	usage, err := disk.Usage("/")
	if err != nil {
		return nil, err
	}
	times, err := cpu.Times(false)
	if err != nil || len(times) == 0 {
		return nil, fmt.Errorf("读取 CPU 统计失败")
	}
	total := func(s cpu.TimesStat) float64 {
		return s.User + s.Nice + s.System + s.Idle + s.Iowait + s.Irq + s.Softirq + s.Steal
	}
	diff := total(times[0]) - total(p.prev)
	idle := times[0].Idle + times[0].Iowait - p.prev.Idle - p.prev.Iowait
	pct := 0.0
	if diff > 0 {
		pct = max(0, min(100, (1-idle/diff)*100))
	}
	p.prev = times[0]
	nics, err := gnet.IOCounters(true)
	if err != nil {
		return nil, err
	}
	var rx, tx uint64
	var names []string
	counters := map[string][2]uint64{}
	for _, nic := range nics {
		if p.selected(nic.Name) {
			rx += nic.BytesRecv
			tx += nic.BytesSent
			names = append(names, nic.Name)
			counters[nic.Name] = [2]uint64{nic.BytesRecv, nic.BytesSent}
		}
	}
	now := time.Now()
	dt := now.Sub(p.sampled).Seconds()
	in, out := 0.0, 0.0
	if p.rx <= rx && p.tx <= tx && dt > 0 {
		in = float64(rx-p.rx) / dt
		out = float64(tx-p.tx) / dt
	}
	if p.rx == 0 && p.tx == 0 {
		in = 0
		out = 0
	}
	p.rx, p.tx, p.sampled = rx, tx, now
	m["cpu"] = fmt.Sprintf("%.2f", pct)
	m["ram"] = fmt.Sprintf("%.2f", ram.UsedPercent)
	m["ram_total"] = strconv.FormatUint(ram.Total/1024/1024, 10)
	m["ram_used"] = strconv.FormatUint(ram.Used/1024/1024, 10)
	m["swap_total"] = strconv.FormatUint(swap.Total/1024/1024, 10)
	m["swap_used"] = strconv.FormatUint(swap.Used/1024/1024, 10)
	m["disk"] = fmt.Sprintf("%.2f", usage.UsedPercent)
	m["disk_total"] = strconv.FormatUint(usage.Total/1024/1024, 10)
	m["disk_used"] = strconv.FormatUint(usage.Used/1024/1024, 10)
	m["net_rx"] = strconv.FormatUint(rx, 10)
	m["net_tx"] = strconv.FormatUint(tx, 10)
	m["net_in_speed"] = fmt.Sprintf("%.0f", in)
	m["net_out_speed"] = fmt.Sprintf("%.0f", out)
	m["net_interfaces"] = strings.Join(names, ",")
	counterJSON, _ := json.Marshal(counters)
	m["net_counters"] = string(counterJSON)
	if avg, err := load.Avg(); err == nil {
		m["load"] = fmt.Sprintf("%.2f %.2f %.2f", avg.Load1, avg.Load5, avg.Load15)
	}
	if up, err := host.Uptime(); err == nil {
		m["uptime"] = fmt.Sprintf("%d days, %02d:%02d", up/86400, up%86400/3600, up%3600/60)
	}
	entries, _ := os.ReadDir("/proc")
	count := 0
	for _, entry := range entries {
		if entry.IsDir() {
			if _, err := strconv.Atoi(entry.Name()); err == nil {
				count++
			}
		}
	}
	m["processes"] = strconv.Itoa(count)
	// Linux 直接数内核连接表，避免扫描每个进程、启动 ss/netstat。
	for _, kind := range []string{"tcp", "udp"} {
		count := 0
		for _, name := range []string{kind, kind + "6"} {
			if table, err := os.Open("/proc/net/" + name); err == nil {
				scanner := bufio.NewScanner(table)
				lines := -1 // 首行为列名；逐行读取，避免连接多时整张表驻留内存。
				for scanner.Scan() {
					lines++
				}
				table.Close()
				count += max(0, lines)
			}
		}
		m[kind+"_conn"] = strconv.Itoa(count)
	}
	if p.container != nil {
		metrics, err := p.container.sample()
		if err != nil {
			return nil, err
		}
		for key, value := range metrics {
			m[key] = value
		}
	}
	return m, nil
}

func (p *collector) probeHTTP(ctx context.Context, target string) string {
	if !strings.Contains(target, "://") {
		target = "http://" + target
	}
	u, err := url.Parse(target)
	if err != nil || u.Host == "" || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return "0"
	}
	short, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(short, http.MethodGet, u.String(), nil)
	if err != nil {
		return "0"
	}
	req.Header.Set("Range", "bytes=0-1023")
	req.Header.Set("Accept-Encoding", "identity")
	start := time.Now()
	response, err := p.http.Do(req)
	if err != nil {
		return "0"
	}
	// 即使服务器忽略 Range，也最多读 1024 字节后关闭；不把整页下载到 /dev/null。
	_, err = io.Copy(io.Discard, io.LimitReader(response.Body, 1024))
	response.Body.Close()
	if err != nil {
		return "0"
	}
	return strconv.FormatInt(max(1, time.Since(start).Milliseconds()), 10)
}
func (p *collector) updateProbes(ctx context.Context) {
	now := time.Now()
	if now.Sub(p.lastPing) >= 30*time.Second {
		regions := []string{"bj", "sh", "gd"}
		region := regions[(now.Unix()/30)%3]
		for _, item := range []struct{ key, target, network string }{
			{"ping_ct", p.c.PingCT, "ct"}, {"ping_cu", p.c.PingCU, "cu"}, {"ping_cm", p.c.PingCM, "cm"}, {"ping_bd", "lf3-ips.zstaticcdn.com", ""},
		} {
			target := item.target
			if target == "" || target == "default" {
				target = region + "-" + item.network + "-dualstack.ip.zstaticcdn.com"
			}
			p.dynamic[item.key] = p.probeHTTP(ctx, target)
		}
		p.lastPing = time.Now()
	}
	if now.Sub(p.lastIP) >= 300*time.Second {
		for _, network := range []string{"tcp4", "tcp6"} {
			transport := p.http.Transport.(*http.Transport).Clone()
			// 只针对连通性检查指定 IP 族，不改变常规上报的代理和连接策略。
			transport.Proxy = nil
			transport.DialContext = func(ctx context.Context, _, addr string) (net.Conn, error) {
				return (&net.Dialer{Timeout: 3 * time.Second}).DialContext(ctx, network, addr)
			}
			client := &http.Client{Transport: transport, Timeout: 3 * time.Second, CheckRedirect: p.http.CheckRedirect}
			key := "ip_v4"
			if network == "tcp6" {
				key = "ip_v6"
			}
			req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "https://cloudflare.com/cdn-cgi/trace", nil)
			resp, err := client.Do(req)
			p.dynamic[key] = "0"
			if err == nil {
				body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
				resp.Body.Close()
				if bytes.Contains(body, []byte("ip=")) {
					p.dynamic[key] = "1"
				}
			}
			transport.CloseIdleConnections()
		}
		p.lastIP = time.Now()
	}
}

func runProbe(ctx context.Context, c Config, once bool) error {
	p, err := newCollector(c)
	if err != nil {
		return err
	}
	defer p.http.CloseIdleConnections()
	var retry backoff
	for ctx.Err() == nil {
		p.updateProbes(ctx)
		metrics, err := p.sample()
		if err != nil {
			return fmt.Errorf("采样失败：%w", err)
		}
		payload := map[string]any{"id": c.NodeID, "secret": c.Secret, "metrics": metrics, "sample_id": randomID(), "sample_time": time.Now().UnixMilli(), "agent_version": version}
		// 失败重发相同样本 ID，后端可去重；网络失败不会反复采样并重复记账。
		data, _ := json.Marshal(payload)
		for ctx.Err() == nil {
			req, _ := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint("/update", false), bytes.NewReader(data))
			req.Header.Set("Content-Type", "application/json")
			response, err := p.http.Do(req)
			status := 0
			retryAfter := ""
			body := []byte{}
			if response != nil {
				status = response.StatusCode
				retryAfter = response.Header.Get("Retry-After")
				body, _ = io.ReadAll(io.LimitReader(response.Body, 8192))
				response.Body.Close()
			}
			if err == nil && status == 200 && strings.Contains(string(body), "INTERVAL=") {
				retry.failures = 0
				for _, part := range strings.Split(string(body), "|") {
					k, v, found := strings.Cut(part, "=")
					if !found {
						continue
					}
					switch k {
					case "INTERVAL":
						if n, e := strconv.Atoi(v); e == nil && n >= 1 && n <= 600 {
							c.ReportInterval = n
						}
					case "CT":
						p.c.PingCT = v
					case "CU":
						p.c.PingCU = v
					case "CM":
						p.c.PingCM = v
					}
				}
				setHealth(c, "probe", true, "指标上报已确认")
				if once {
					return nil
				}
				break
			}
			setHealth(c, "probe", false, fmt.Sprintf("上报失败，HTTP %d", status))
			d := retry.delay(false, status, retryAfter)
			log.Printf("指标上报未确认（HTTP %d），%.0f 秒后重试；请检查网络或凭据", status, d.Seconds())
			if once {
				return fmt.Errorf("指标上报未通过，HTTP %d", status)
			}
			if !wait(ctx, d) {
				return nil
			}
		}
		if !wait(ctx, time.Duration(c.ReportInterval)*time.Second) {
			return nil
		}
	}
	return nil
}
