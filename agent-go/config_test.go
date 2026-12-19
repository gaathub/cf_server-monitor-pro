package main

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func TestConfigRejectsUnsafeEndpoints(t *testing.T) {
	for _, address := range []string{"http://example.com", "https://user:pass@example.com", "https://example.com/path", "https://example.com?token=x"} {
		c := Config{WorkerURL: address, NodeID: "node", Secret: "s", Token: "t"}
		if c.validate("probe") == nil {
			t.Fatalf("错误接受了不安全地址 %s", address)
		}
	}
	c := Config{WorkerURL: "https://example.com", NodeID: "node", Secret: "s", Token: "t"}
	if err := c.validate("terminal"); err != nil {
		t.Fatal(err)
	}
	if got := c.endpoint("/api/term/stream?session=a", true); got != "wss://example.com/api/term/stream?session=a" {
		t.Fatal(got)
	}
}
func TestHealthCannotPretendConnected(t *testing.T) {
	c := Config{StatusDir: t.TempDir(), ReportInterval: 5}
	if readHealth(c, "terminal") == nil {
		t.Fatal("不存在的连接状态不应成功")
	}
	setHealth(c, "terminal", false, "断开")
	if readHealth(c, "terminal") == nil {
		t.Fatal("断开不能成功")
	}
	if err := atomicJSON(statusPath(c, "terminal"), healthState{Connected: true, Updated: time.Now().Add(-2 * time.Minute).Unix()}); err != nil {
		t.Fatal(err)
	}
	if readHealth(c, "terminal") == nil {
		t.Fatal("过期状态不能成功")
	}
}
func TestAtomicConfigAndEnvironment(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.json")
	c := Config{WorkerURL: "https://example.com", NodeID: "node", Token: "token", Secret: "secret"}
	if err := atomicJSON(path, c); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CFMON_NODE_ID", "override")
	loaded, err := loadConfig(path, "probe")
	if err != nil {
		t.Fatal(err)
	}
	if loaded.NodeID != "override" || loaded.Secret != "secret" {
		t.Fatal("配置兼容失败")
	}
	info, _ := os.Stat(path)
	if info.Size() == 0 {
		t.Fatal("配置为空")
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0600 {
		t.Fatal("配置权限必须为 0600")
	}
}
func TestRetrySlowsAndOnlyResetsAfterStable(t *testing.T) {
	var b backoff
	prev := time.Duration(0)
	for i := 0; i < 6; i++ {
		d := b.delay(false, 503, "")
		if d <= prev {
			t.Fatal("退避没有增长")
		}
		prev = d
	}
	if d := b.delay(false, 401, ""); d < time.Minute {
		t.Fatal("凭据错误重试过快")
	}
	if d := b.delay(false, 429, "120"); d < 2*time.Minute {
		t.Fatal("未尊重 Retry-After")
	}
	if d := b.delay(true, 0, ""); d > 2*time.Second {
		t.Fatal("稳定后未重置")
	}
}
