//go:build linux

package main

import (
	"bytes"
	"context"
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
	containerMode := os.Getenv("CFMON_INSTALL_CONTAINER") == "1"
	serviceCommand := func(action, name string) *exec.Cmd {
		if containerMode {
			role := "probe"
			if name == "cfmon-term" {
				role = "terminal"
			}
			return exec.Command(goodPath, "service", "--action", action, "--role", role, "--config", defaultConfig)
		}
		if _, err := os.Stat("/etc/alpine-release"); err == nil {
			return exec.Command("rc-service", name, action)
		}
		if action == "status" {
			return exec.Command("systemctl", "is-active", "--quiet", name)
		}
		return exec.Command("systemctl", action, name)
	}
	t.Cleanup(func() {
		for _, name := range []string{"cfmon-term", "cf-probe"} {
			serviceCommand("stop", name).Run()
		}
	})
	var reports atomic.Int64
	var badDownload atomic.Bool
	var reportedMetrics atomic.Value
	upgradeMarker := "/var/lib/cfmonitor-ci/upgrade-independent"
	upgradeInstaller := "#!/bin/sh\nsleep 3\ntouch " + upgradeMarker + "\n"
	upgradeDigest := sha256.Sum256([]byte(upgradeInstaller))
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
	mux.HandleFunc("/agent/upgrade-manifest", func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			ID     string `json:"id"`
			Secret string `json:"secret"`
		}
		if json.NewDecoder(r.Body).Decode(&payload) != nil || payload.ID != "ci-install" || payload.Secret != "ci-only-secret" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		json.NewEncoder(w).Encode(upgradeReply{Version: "ffffffffffffffffffffffffffffffffffffffff", Installer: upgradeInstaller, SHA256: hex.EncodeToString(upgradeDigest[:])})
	})
	mux.HandleFunc("/update", func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			Secret  string            `json:"secret"`
			Metrics map[string]string `json:"metrics"`
		}
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&payload) != nil || payload.Secret != "ci-only-secret" {
			w.WriteHeader(401)
			return
		}
		reports.Add(1)
		reportedMetrics.Store(payload.Metrics)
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
	t.Cleanup(func() {
		if !t.Failed() {
			return
		}
		if containerMode {
			for _, name := range []string{"probe", "terminal"} {
				body, _ := os.ReadFile("/opt/cfmonitor/" + name + ".log")
				t.Log(string(body))
			}
		} else if _, err := os.Stat("/etc/alpine-release"); err == nil {
			for _, name := range []string{"cf-probe", "cfmon-term"} {
				output, _ := exec.Command("rc-service", name, "status").CombinedOutput()
				t.Log(string(output))
			}
		} else {
			output, _ := exec.Command("journalctl", "-u", "cf-probe", "-u", "cfmon-term", "--no-pager", "-n", "40").CombinedOutput()
			t.Log("隔离测试服务诊断：", string(output))
		}
	})
	config, _ := json.Marshal(Config{WorkerURL: server.URL, NodeID: "ci-install", Secret: "ci-only-secret", Token: "ci-only-token", ReportInterval: 2})
	runInstall := func(binary []byte, input []byte, wrongHash bool, interrupt ...bool) (bool, string) {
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
		ctx, cancel := context.WithTimeout(context.Background(), 150*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, "sh", path)
		cmd.WaitDelay = 3 * time.Second
		cmd.Env = append(os.Environ(), "CURL_CA_BUNDLE="+ca, "SSL_CERT_FILE="+ca)
		cmd.Stdin = bytes.NewReader(input)
		if len(interrupt) == 0 {
			output, err := cmd.CombinedOutput()
			if ctx.Err() != nil {
				states, _ := filepath.Glob("/proc/[0-9]*/status")
				for _, statePath := range states {
					state, _ := os.ReadFile(statePath)
					for _, line := range strings.Split(string(state), "\n") {
						if strings.HasPrefix(line, "Name:") || strings.HasPrefix(line, "State:") || strings.HasPrefix(line, "Pid:") || strings.HasPrefix(line, "PPid:") {
							output = append(output, []byte(line+" ")...)
						}
					}
					output = append(output, '\n')
				}
			}
			return err == nil, string(output)
		}
		// 只强杀本测试启动的安装进程，模拟事务落盘后断电；不发送可触发 trap 的信号。
		var output bytes.Buffer
		cmd.Stdout, cmd.Stderr = &output, &output
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(20 * time.Second)
		interrupted := false
		for time.Now().Before(deadline) {
			installed, _ := os.ReadFile("/opt/cfmonitor/cfmonitor")
			_, pending := os.Stat("/opt/cfmonitor/pending-upgrade")
			if pending == nil && bytes.Equal(installed, binary) {
				interrupted = true
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
		cmd.Process.Kill()
		cmd.Wait()
		if !interrupted {
			t.Fatal("未抵达升级切换阶段，不能声称验证了中断恢复：", output.String())
		}
		return false, output.String()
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
		if containerMode {
			var installedConfig Config
			data, err := os.ReadFile(defaultConfig)
			if err != nil || json.Unmarshal(data, &installedConfig) != nil || installedConfig.MetricsScope != "container" {
				t.Fatal("安装器未使用统一环境检测结果配置容器范围")
			}
			if evidence, err := exec.Command(goodPath, "environment").CombinedOutput(); err != nil || !strings.HasPrefix(string(evidence), "container|") {
				t.Fatalf("探针环境判断与安装器不一致：%s %v", evidence, err)
			}
			metrics := reportedMetrics.Load().(map[string]string)
			if metrics["metrics_scope"] != "container" || metrics["ram_total"] != "384" || metrics["cpu_info"] != "容器配额：0.50 核" {
				t.Fatalf("未按 Docker 384MiB/半核配额采集：%v", metrics)
			}
			if !strings.Contains(output, "容器重启自启需") {
				t.Fatal("安装器未说明重启自启条件")
			}
		}
		checkFile("/opt/cfmonitor/cfmonitor", good)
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
	if containerMode {
		t.Run("容器启动入口恢复服务且探针异常不阻断业务", func(t *testing.T) {
			for _, name := range []string{"cf-probe", "cfmon-term"} {
				if out, err := serviceCommand("stop", name).CombinedOutput(); err != nil {
					t.Fatalf("停止失败：%s", out)
				}
			}
			entry := "/opt/cfmonitor/container-start"
			if out, err := exec.Command("sh", entry).CombinedOutput(); err != nil {
				t.Fatalf("启动入口失败：%s", out)
			}
			deadline := time.Now().Add(30 * time.Second)
			for exec.Command(goodPath, "health", "--role", "probe").Run() != nil || exec.Command(goodPath, "health", "--role", "terminal").Run() != nil {
				if time.Now().After(deadline) {
					t.Fatal("启动入口没有恢复双握手")
				}
				time.Sleep(200 * time.Millisecond)
			}
			service := "/opt/cfmonitor/services/cf-probe"
			if err := os.Rename(service, service+".disabled"); err != nil {
				t.Fatal(err)
			}
			defer os.Rename(service+".disabled", service)
			marker := filepath.Join(directory, "business-started")
			out, err := exec.Command("sh", entry, "touch", marker).CombinedOutput()
			if err != nil || !strings.Contains(string(out), "业务启动继续") {
				t.Fatalf("探针启动失败后业务没有继续：%s %v", out, err)
			}
			if _, err := os.Stat(marker); err != nil {
				t.Fatal("业务启动命令未执行")
			}
		})
	}
	t.Run("损坏下载不触碰原服务", func(t *testing.T) {
		ok, _ := runInstall(good, []byte("{}"), true)
		if ok {
			t.Fatal("摘要错误仍安装成功")
		}
		checkFile("/opt/cfmonitor/cfmonitor", good)
		checkFile(defaultConfig, savedConfig)
	})
	t.Run("终端停止不影响指标", func(t *testing.T) {
		stop, start := serviceCommand("stop", "cfmon-term"), serviceCommand("start", "cfmon-term")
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
		deadline = time.Now().Add(20 * time.Second)
		for exec.Command(goodPath, "health", "--role", "terminal", "--config", defaultConfig).Run() != nil {
			if time.Now().After(deadline) {
				t.Fatal("终端重新启动后没有恢复实际控制握手")
			}
			time.Sleep(200 * time.Millisecond)
		}
	})
	t.Run("网页终端服务停止后独立升级任务仍继续", func(t *testing.T) {
		os.Remove(upgradeMarker)
		var launch *exec.Cmd
		if containerMode {
			launch = exec.Command(goodPath, "background", "--task", "upgrade", "--config", defaultConfig)
		} else if _, err := os.Stat("/etc/alpine-release"); err == nil {
			launch = exec.Command("start-stop-daemon", "--start", "--background", "--make-pidfile", "--pidfile", "/run/cfmonitor-upgrade-test.pid", "--exec", goodPath, "--", "upgrade", "--config", defaultConfig)
		} else {
			launch = exec.Command("systemd-run", "--unit=cfmonitor-upgrade-test", "--collect", "--no-block", goodPath, "upgrade", "--config", defaultConfig)
		}
		if output, err := launch.CombinedOutput(); err != nil {
			t.Fatalf("独立后台任务未启动：%s", output)
		}
		time.Sleep(500 * time.Millisecond)
		stop, start := serviceCommand("stop", "cfmon-term"), serviceCommand("start", "cfmon-term")
		if output, err := stop.CombinedOutput(); err != nil {
			t.Fatal(string(output))
		}
		deadline := time.Now().Add(12 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := os.Stat(upgradeMarker); err == nil {
				break
			}
			time.Sleep(100 * time.Millisecond)
		}
		if _, err := os.Stat(upgradeMarker); err != nil {
			t.Fatal("终端服务停止后升级任务没有完成")
		}
		if output, err := start.CombinedOutput(); err != nil {
			t.Fatal(string(output))
		}
		deadline = time.Now().Add(20 * time.Second)
		for exec.Command(goodPath, "health", "--role", "terminal", "--config", defaultConfig).Run() != nil {
			if time.Now().After(deadline) {
				t.Fatal("独立升级任务完成后，终端服务未恢复健康状态")
			}
			time.Sleep(200 * time.Millisecond)
		}
	})
	t.Run("短时空闲资源观测并保留原始证据", func(t *testing.T) {
		// 此处仅记录新服务的十秒观测，不能冒充新旧对照或全天压力验收。
		startReports := reports.Load()
		for sample := 0; sample < 2; sample++ {
			if sample != 0 {
				time.Sleep(10 * time.Second)
			}
			for _, role := range []string{"probe", "terminal"} {
				data, err := os.ReadFile(filepath.Join("/run/cfmonitor", role+".json"))
				if err != nil {
					t.Fatal(err)
				}
				var state healthState
				if err := json.Unmarshal(data, &state); err != nil {
					t.Fatal(err)
				}
				status, err := os.ReadFile(fmt.Sprintf("/proc/%d/status", state.PID))
				if err != nil {
					t.Fatal(err)
				}
				var rss string
				for _, line := range strings.Split(string(status), "\n") {
					if strings.HasPrefix(line, "VmRSS:") {
						rss = line
					}
				}
				ioStats, err := os.ReadFile(fmt.Sprintf("/proc/%d/io", state.PID))
				if err != nil {
					t.Fatal(err)
				}
				t.Logf("资源样本=%d；角色=%s；PID=%d；%s；IO=%s", sample, role, state.PID, rss, strings.ReplaceAll(string(ioStats), "\n", ";"))
			}
		}
		if reports.Load() <= startReports {
			t.Fatal("资源观测期间没有实际指标上报")
		}
		t.Logf("十秒指标上报次数：%d；测试服务端指示间隔为两秒", reports.Load()-startReports)
	})
	t.Run("核对实际服务进程的内存硬上限", func(t *testing.T) {
		if containerMode {
			t.Skip("容器模式复用业务容器配额，不设置独立服务硬上限")
		}
		for _, item := range []struct{ role, limit string }{{"probe", "134217728"}, {"terminal", "536870912"}} {
			t.Run(item.role, func(t *testing.T) {
				data, err := os.ReadFile(filepath.Join("/run/cfmonitor", item.role+".json"))
				if err != nil {
					t.Fatal(err)
				}
				var state healthState
				if err := json.Unmarshal(data, &state); err != nil {
					t.Fatal(err)
				}
				groups, err := os.ReadFile(fmt.Sprintf("/proc/%d/cgroup", state.PID))
				if err != nil {
					t.Fatal(err)
				}
				var group string
				for _, line := range strings.Split(string(groups), "\n") {
					if strings.HasPrefix(line, "0::") {
						group = strings.TrimPrefix(line, "0::")
					}
				}
				if group == "" {
					t.Skip("隔离环境没有 cgroup v2，未验收硬上限")
				}
				limit, err := os.ReadFile(filepath.Join("/sys/fs/cgroup", group, "memory.max"))
				if err != nil {
					t.Skip("隔离环境未开放 memory 控制器，未验收硬上限")
				}
				if strings.TrimSpace(string(limit)) != item.limit {
					t.Fatalf("真实进程所在 %s 的内存限制为 %q，预期 %s", group, limit, item.limit)
				}
				t.Logf("真实进程 PID=%d；cgroup=%s；memory.max=%s 字节", state.PID, group, item.limit)
			})
		}
	})
	t.Run("两个独立进程崩溃后自动重启", func(t *testing.T) {
		for _, role := range []string{"probe", "terminal"} {
			path := filepath.Join("/run/cfmonitor", role+".json")
			data, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			var previous healthState
			if err := json.Unmarshal(data, &previous); err != nil {
				t.Fatal(err)
			}
			process, err := os.FindProcess(previous.PID)
			if err != nil {
				t.Fatal(err)
			}
			if err := process.Kill(); err != nil {
				t.Fatal(err)
			}
			deadline := time.Now().Add(35 * time.Second)
			recovered := false
			for time.Now().Before(deadline) {
				data, _ = os.ReadFile(path)
				var current healthState
				if json.Unmarshal(data, &current) == nil && current.PID != previous.PID && current.Connected && processAlive(current.PID) {
					recovered = true
					break
				}
				time.Sleep(200 * time.Millisecond)
			}
			if !recovered {
				t.Fatalf("%s 强杀后没有恢复真实后端连接", role)
			}
		}
	})
	t.Run("切换时强杀安装器后下次命令恢复事务", func(t *testing.T) {
		badDownload.Store(true)
		runInstall(broken, []byte("{}"), false, true)
		badDownload.Store(false)
		if _, err := os.Stat("/opt/cfmonitor/pending-upgrade"); err != nil {
			t.Fatal("强杀后未保留待恢复事务")
		}
		ok, output := runInstall(good, []byte("{}"), false)
		if !ok || !strings.Contains(output, "发现上次中断的切换") {
			t.Fatal(output)
		}
		checkFile("/opt/cfmonitor/cfmonitor", good)
		checkFile(defaultConfig, savedConfig)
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
		checkFile("/opt/cfmonitor/cfmonitor", good)
		checkFile(defaultConfig, savedConfig)
	})
	t.Run("修复后只保留三份变更备份", func(t *testing.T) {
		ok, output := runInstall(good, []byte("{}"), false)
		if !ok {
			t.Fatal(output)
		}
		entries, err := os.ReadDir("/opt/cfmonitor/backups")
		if err != nil || len(entries) > 3 {
			t.Fatalf("备份数量不正确：%d", len(entries))
		}
		if _, err := os.Stat("/opt/cfmonitor/pending-upgrade"); !os.IsNotExist(err) {
			t.Fatal("成功后仍遗留中断事务")
		}
		staging, err := filepath.Glob("/opt/cfmonitor/.install.*")
		if err != nil || len(staging) != 0 {
			t.Fatalf("恢复后遗留私有暂存：%v", staging)
		}
	})
	t.Run("卸载清除集中目录及双服务", func(t *testing.T) {
		cmd := exec.Command("sh", filepath.Join(directory, "install.sh"), "--uninstall")
		output, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatal(string(output))
		}
		if _, err := os.Stat("/opt/cfmonitor"); !os.IsNotExist(err) {
			t.Fatal("卸载后仍有程序文件")
		}
		if _, err := os.Stat(defaultConfig); !os.IsNotExist(err) {
			t.Fatal("卸载后探针配置未随集中目录清理")
		}
		for _, command := range []string{"/usr/local/bin/cfmonitor", "/usr/local/bin/starmt"} {
			if _, err := os.Lstat(command); !os.IsNotExist(err) {
				t.Fatalf("卸载后仍有命令入口：%s", command)
			}
		}
		for _, service := range []string{"cf-probe", "cfmon-term"} {
			status := serviceCommand("status", service)
			if status.Run() == nil {
				t.Fatalf("卸载后服务 %s 仍在运行", service)
			}
		}
	})
	t.Logf("真实安装生命周期架构：%s；第三方后端由本机 HTTPS/WS fixture 提供", runtime.GOARCH)
}
