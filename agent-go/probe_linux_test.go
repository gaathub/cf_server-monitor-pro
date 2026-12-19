//go:build linux

package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCollectorKeepsAllInterfacesUnlessConfigured(t *testing.T) {
	p := &collector{c: Config{}}
	for _, name := range []string{"lo", "eth0", "docker0", "veth-a", "tun0"} {
		if !p.selected(name) {
			t.Fatalf("默认不应过滤 %s", name)
		}
	}
	p.c.ExcludeInterfaces = []string{"docker*"}
	if p.selected("docker0") || !p.selected("lo") {
		t.Fatal("显式过滤范围错误")
	}
	p.c.IncludeInterfaces = []string{"eth*"}
	if !p.selected("eth0") || p.selected("tun0") {
		t.Fatal("显式包含范围错误")
	}
}
func TestLiveCollectorAndPTY(t *testing.T) {
	if err := platformSelfTest(); err != nil {
		t.Fatal(err)
	}
}
func TestProbeResponseReadIsBounded(t *testing.T) {
	// 服务端故意忽略 Range，并无限尝试发送正文；客户端必须很快停止读取。
	stopped := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(stopped)
		if r.Header.Get("Range") != "bytes=0-1023" {
			t.Error("缺少探测范围")
		}
		for i := 0; i < 4096; i++ {
			if _, err := io.WriteString(w, strings.Repeat("x", 4096)); err != nil {
				return
			}
		}
	}))
	defer srv.Close()
	p := &collector{http: newHTTPClient()}
	defer p.http.CloseIdleConnections()
	if p.probeHTTP(context.Background(), srv.URL) == "0" {
		t.Fatal("本机 HTTP 探测不应失败")
	}
	<-stopped
}
