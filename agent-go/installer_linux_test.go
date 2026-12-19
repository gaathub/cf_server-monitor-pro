//go:build linux

package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// 此测试写系统服务，仅允许在显式开启的 GitHub Actions 隔离容器中运行。
// 普通 go test、开发电脑和生产 VPS 都不会执行。
func TestInstallerLifecycle(t *testing.T) {
	if os.Getenv("CFMON_INSTALL_INTEGRATION") != "1" || os.Getenv("GITHUB_ACTIONS") != "true" {
		t.Skip("安装生命周期仅在 CI 隔离系统显式执行")
	}
	if os.Geteuid() != 0 {
		t.Fatal("隔离系统测试需要 root")
	}
	goodPath := os.Getenv("CFMON_INSTALL_BINARY")
	templatePath := os.Getenv("CFMON_INSTALL_TEMPLATE")
	good, err := os.ReadFile(goodPath)
	if err != nil {
		t.Fatal(err)
	}
	releaseOutput, err := exec.Command(goodPath, "version").Output()
	if err != nil {
		t.Fatal(err)
	}
	releaseVersion := strings.TrimSpace(string(releaseOutput))
	template, err := os.ReadFile(templatePath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := os.Stat("/etc/alpine-release"); err == nil {
			exec.Command("rc-service", "cfmon-term", "stop").Run()
			exec.Command("rc-service", "cf-probe", "stop").Run()
		} else {
			exec.Command("systemctl", "stop", "cf-probe", "cfmon-term").Run()
		}
	})
	var reports atomic.Int64
	var badDownload atomic.Bool
	// 失败制品的摘要正确且本地自检正常，但常驻服务无法启动，用来验证真正的启动回滚。
	broken := []byte("#!/bin/sh\ncase \"$1\" in probe|terminal) exit 42;; *) exec '" + goodPath + "' \"$@\";; esac\n")
	mux := http.NewServeMux()
	mux.HandleFunc("/binary", func(w http.ResponseWriter, r *http.Request) {
		if badDownload.Load() {
			w.Write(broken)
		} else {
			w.Write(good)
		}
	})
	mux.HandleFunc("/update", func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			Secret string `json:"secret"`
		}
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&payload) != nil || payload.Secret != "ci-only-secret" {
			w.WriteHeader(401)
			return
		}
		reports.Add(1)
		fmt.Fprint(w, "INTERVAL=2|CT=default|CU=default|CM=default")
	})
	upgrader := websocket.Upgrader{}
	mux.HandleFunc("/api/term/agent", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Node-Token") != "ci-only-token" {
			w.WriteHeader(401)
			return
		}
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		ws.WriteJSON(map[string]string{"type": "hello"})
		for {
			var msg wsMessage
			if ws.ReadJSON(&msg) != nil {
				return
			}
			if msg.Type == "ping" {
				ws.WriteJSON(map[string]string{"type": "pong"})
			}
		}
	})
	server := httptest.NewTLSServer(mux)
	defer server.Close()
	// systemd 启动阶段的 tmpfiles 可能清理 /tmp；fixture 和生产暂存均使用私有目录。
	if err := os.MkdirAll("/var/lib/cfmonitor-ci", 0700); err != nil {
		t.Fatal(err)
	}
	directory, err := os.MkdirTemp("/var/lib/cfmonitor-ci", "fixture-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(directory) })
	cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
	ca := filepath.Join(directory, "ca.pem")
	if err := os.WriteFile(ca, cert, 0600); err != nil {
		t.Fatal(err)
	}
	// 只信任本隔离容器中的测试 CA，不绕过 curl 或 Agent 的证书验证。
	trusted := filepath.Join("/usr/local/share/ca-certificates", filepath.Base(directory)+".crt")
	if err := os.WriteFile(trusted, cert, 0644); err != nil {
		t.Fatal(err)
	}
	if output, err := exec.Command("update-ca-certificates").CombinedOutput(); err != nil {
		t.Fatal(string(output))
	}
	t.Cleanup(func() { os.Remove(trusted); exec.Command("update-ca-certificates").Run() })
	config, _ := json.Marshal(Config{WorkerURL: server.URL, NodeID: "ci-install", Secret: "ci-only-secret", Token: "ci-only-token", ReportInterval: 2})
	runInstall := func(binary []byte, input []byte, wrongHash bool) (bool, string) {
		sum := sha256.Sum256(binary)
		digest := hex.EncodeToString(sum[:])
		if wrongHash {
			digest = strings.Repeat("0", 64)
		}
		script := strings.NewReplacer(
			"@VERSION@", "'"+releaseVersion+"'", "@URL_AMD64@", "'"+server.URL+"/binary'", "@URL_ARM64@", "'"+server.URL+"/binary'",
			"@SHA_AMD64@", "'"+digest+"'", "@SHA_ARM64@", "'"+digest+"'",
		).Replace(string(template))
		path := filepath.Join(directory, "install.sh")
		if err := os.WriteFile(path, []byte(script), 0700); err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command("sh", "-x", path)
		cmd.Env = append(os.Environ(), "CURL_CA_BUNDLE="+ca, "SSL_CERT_FILE="+ca)
		cmd.Stdin = bytes.NewReader(input)
		output, err := cmd.CombinedOutput()
		return err == nil, string(output)
	}
	checkFile := func(path string, expected []byte) {
		t.Helper()
		actual, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(actual, expected) {
			t.Fatalf("文件未保持原值：%s", path)
		}
	}
	t.Run("首次安装且实际双握手", func(t *testing.T) {
		ok, output := runInstall(good, config, false)
		if !ok {
			t.Fatal(output)
		}
		t.Log(output)
		if reports.Load() == 0 {
			t.Fatal("没有实际指标上报")
		}
		checkFile("/usr/local/bin/cfmonitor", good)
		info, _ := os.Stat(defaultConfig)
		if info == nil || info.Mode().Perm() != 0600 {
			t.Fatal("配置权限未收紧")
		}
	})
	if t.Failed() {
		return
	}
	savedConfig, _ := os.ReadFile(defaultConfig)
	t.Run("重复安装和配置保留", func(t *testing.T) {
		ok, output := runInstall(good, []byte("{}"), false)
		if !ok {
			t.Fatal(output)
		}
		checkFile(defaultConfig, savedConfig)
	})
	t.Run("损坏下载不触碰原服务", func(t *testing.T) {
		ok, _ := runInstall(good, []byte("{}"), true)
		if ok {
			t.Fatal("摘要错误仍安装成功")
		}
		checkFile("/usr/local/bin/cfmonitor", good)
		checkFile(defaultConfig, savedConfig)
	})
	t.Run("终端停止不影响指标", func(t *testing.T) {
		var stop, start *exec.Cmd
		if _, err := os.Stat("/etc/alpine-release"); err == nil {
			stop = exec.Command("rc-service", "cfmon-term", "stop")
			start = exec.Command("rc-service", "cfmon-term", "start")
		} else {
			stop = exec.Command("systemctl", "stop", "cfmon-term")
			start = exec.Command("systemctl", "start", "cfmon-term")
		}
		if output, err := stop.CombinedOutput(); err != nil {
			t.Fatal(string(output))
		}
		before := reports.Load()
		deadline := time.Now().Add(15 * time.Second)
		for reports.Load() <= before && time.Now().Before(deadline) {
			time.Sleep(200 * time.Millisecond)
		}
		if reports.Load() <= before {
			t.Fatal("终端停止后指标没有继续到达")
		}
		if output, err := start.CombinedOutput(); err != nil {
			t.Fatal(string(output))
		}
	})
	t.Run("服务无法启动自动恢复旧版及真实握手", func(t *testing.T) {
		badDownload.Store(true)
		ok, output := runInstall(broken, []byte("{}"), false)
		badDownload.Store(false)
		if ok {
			t.Fatal("启动失败被误报升级成功")
		}
		if !strings.Contains(output, "旧版本文件、服务和后端握手已恢复") {
			t.Fatal(output)
		}
		checkFile("/usr/local/bin/cfmonitor", good)
		checkFile(defaultConfig, savedConfig)
	})
	t.Run("修复后只保留三份变更备份", func(t *testing.T) {
		ok, output := runInstall(good, []byte("{}"), false)
		if !ok {
			t.Fatal(output)
		}
		entries, err := os.ReadDir("/var/lib/cfmonitor/backups")
		if err != nil || len(entries) > 3 {
			t.Fatalf("备份数量不正确：%d", len(entries))
		}
		if _, err := os.Stat("/var/lib/cfmonitor/pending-upgrade"); !os.IsNotExist(err) {
			t.Fatal("成功后仍遗留中断事务")
		}
	})
	t.Logf("真实安装生命周期架构：%s；第三方后端由本机 HTTPS/WS fixture 提供", runtime.GOARCH)
}
