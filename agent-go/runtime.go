package main

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"time"
)

// backoff 对失败逐步放慢；只有稳定运行后才重置，防止反复握手后立即断开。
type backoff struct{ failures int }

func (b *backoff) delay(stable bool, status int, retryAfter string) time.Duration {
	if stable {
		b.failures = 0
	}
	shift := min(b.failures, 6)
	b.failures++
	d := min(time.Second*time.Duration(1<<shift), 60*time.Second)
	if status == 401 || status == 403 {
		d = max(d, 60*time.Second)
	}
	if status == 429 {
		if n, err := strconv.Atoi(retryAfter); err == nil && n >= 0 {
			d = max(d, time.Duration(min(n, 3600))*time.Second)
		} else if date, err := http.ParseTime(retryAfter); err == nil {
			d = max(d, min(time.Until(date), time.Hour))
		}
	}
	return d + time.Duration(rand.Int64N(int64(d/5+1)))
}
func wait(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

type healthState struct {
	Role      string `json:"role"`
	Version   string `json:"version"`
	PID       int    `json:"pid"`
	Connected bool   `json:"connected"`
	Updated   int64  `json:"updated"`
	Detail    string `json:"detail"`
}

func statusPath(c Config, role string) string { return filepath.Join(c.StatusDir, role+".json") }
func setHealth(c Config, role string, connected bool, detail string) {
	if err := atomicJSON(statusPath(c, role), healthState{role, version, os.Getpid(), connected, time.Now().Unix(), detail}); err != nil {
		// 状态文件失败必须可见，但不能泄露配置。
		fmt.Fprintln(os.Stderr, "写入运行状态失败：", err)
	}
}
func readHealth(c Config, role string) error {
	data, err := os.ReadFile(statusPath(c, role))
	if err != nil {
		return fmt.Errorf("尚无%s连接状态", role)
	}
	var s healthState
	if err = json.Unmarshal(data, &s); err != nil {
		return err
	}
	if s.Version != version || !processAlive(s.PID) || !s.Connected || time.Since(time.Unix(s.Updated, 0)) > time.Duration(max(c.ReportInterval*3, 90))*time.Second {
		return fmt.Errorf("%s尚未连接或状态已过期：%s", role, s.Detail)
	}
	fmt.Printf("%s 已连接，版本 %s，进程 %d\n", role, s.Version, s.PID)
	return nil
}

func newHTTPClient() *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.MaxIdleConns = 8
	transport.MaxIdleConnsPerHost = 2
	transport.IdleConnTimeout = 90 * time.Second
	return &http.Client{
		Timeout: 12 * time.Second, Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			// 上报含凭据，不允许跳转到其它站点；探测使用同一安全策略。
			if len(via) > 2 || req.URL.Host != via[0].URL.Host || req.URL.Scheme != via[0].URL.Scheme {
				return fmt.Errorf("拒绝不安全的重定向")
			}
			return nil
		},
	}
}
