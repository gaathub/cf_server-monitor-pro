package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

const defaultConfig = "/opt/cfmonitor/config.json"

// Config 同一个程序的两个进程共用配置，但运行和故障恢复相互独立。
type Config struct {
	WorkerURL         string   `json:"worker_url"`
	NodeID            string   `json:"node_id"`
	Secret            string   `json:"secret,omitempty"`
	Token             string   `json:"token"`
	Shell             string   `json:"shell,omitempty"`
	ReportInterval    int      `json:"report_interval,omitempty"`
	PingCT            string   `json:"ping_ct,omitempty"`
	PingCU            string   `json:"ping_cu,omitempty"`
	PingCM            string   `json:"ping_cm,omitempty"`
	IncludeInterfaces []string `json:"include_interfaces,omitempty"`
	ExcludeInterfaces []string `json:"exclude_interfaces,omitempty"`
	ProbeHardMiB      int      `json:"probe_hard_mib,omitempty"`
	TerminalHardMiB   int      `json:"terminal_hard_mib,omitempty"`
	MemoryMiB         int      `json:"memory_mib,omitempty"`
	StatusDir         string   `json:"status_dir,omitempty"`
	MetricsScope      string   `json:"metrics_scope,omitempty"`
}

func loadConfig(path, role string) (Config, error) {
	var c Config
	data, err := os.ReadFile(path)
	if err != nil {
		return c, fmt.Errorf("读取配置失败：%w", err)
	}
	if err = json.Unmarshal(data, &c); err != nil {
		return c, errors.New("配置 JSON 格式错误")
	}
	for _, pair := range []struct {
		key string
		dst *string
	}{
		{"CFMON_WORKER_URL", &c.WorkerURL}, {"CFMON_NODE_ID", &c.NodeID},
		{"CFMON_TOKEN", &c.Token}, {"CFMON_SECRET", &c.Secret}, {"CFMON_SHELL", &c.Shell},
	} {
		if v := os.Getenv(pair.key); v != "" {
			*pair.dst = v
		}
	}
	if err = c.validate(role); err != nil {
		return c, err
	}
	return c, nil
}

func (c *Config) validate(role string) error {
	if c.MetricsScope != "" && c.MetricsScope != "host" && c.MetricsScope != "container" {
		return errors.New("指标范围必须是 host 或 container")
	}
	u, err := url.Parse(c.WorkerURL)
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		return errors.New("worker_url 必须是不含凭据、参数和路径的站点根地址")
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && (u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1" || u.Hostname() == "::1")) {
		return errors.New("生产环境必须使用 HTTPS；仅本机测试允许 HTTP")
	}
	if c.NodeID == "" || len(c.NodeID) > 64 || strings.ContainsAny(c.NodeID, "\x00\r\n") {
		return errors.New("配置缺少合法节点 ID")
	}
	if role == "probe" && c.Secret == "" {
		return errors.New("指标配置缺少通信密钥")
	}
	if role == "terminal" && c.Token == "" {
		return errors.New("终端配置缺少节点 token")
	}
	c.WorkerURL = strings.TrimRight(c.WorkerURL, "/")
	if c.ReportInterval == 0 {
		c.ReportInterval = 5
	}
	if c.ReportInterval < 1 || c.ReportInterval > 600 {
		return errors.New("上报间隔必须在 1–600 秒")
	}
	if c.StatusDir == "" {
		c.StatusDir = "/run/cfmonitor"
	}
	if c.MemoryMiB == 0 {
		if role == "terminal" {
			c.MemoryMiB = 128
		} else {
			c.MemoryMiB = 64
		}
	}
	if c.MemoryMiB < 16 || c.MemoryMiB > 4096 {
		return errors.New("程序软内存目标必须在 16–4096 MiB")
	}
	if c.ProbeHardMiB == 0 {
		c.ProbeHardMiB = 128
	}
	if c.TerminalHardMiB == 0 {
		c.TerminalHardMiB = 512
	}
	if c.ProbeHardMiB < 64 || c.ProbeHardMiB > 8192 || c.TerminalHardMiB < 128 || c.TerminalHardMiB > 32768 {
		return errors.New("服务硬内存预算超出允许范围")
	}
	for _, pattern := range append(append([]string{}, c.IncludeInterfaces...), c.ExcludeInterfaces...) {
		if _, err := filepath.Match(pattern, "eth0"); err != nil {
			return errors.New("网卡匹配规则无效")
		}
	}
	return nil
}

func (c Config) endpoint(path string, websocket bool) string {
	u, _ := url.Parse(c.WorkerURL)
	relative, _ := url.Parse(path)
	u = u.ResolveReference(relative)
	if websocket {
		if u.Scheme == "https" {
			u.Scheme = "wss"
		} else {
			u.Scheme = "ws"
		}
	}
	return u.String()
}

// atomicJSON 只写配置或 /run 状态；不保存终端正文、采样历史和口令日志。
func atomicJSON(path string, value any) error {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".cfmonitor-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if err = f.Chmod(0600); err == nil {
		err = json.NewEncoder(f).Encode(value)
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(f.Name(), path)
}
