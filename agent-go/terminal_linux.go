//go:build linux

package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/creack/pty"
	"github.com/gorilla/websocket"
)

type wsMessage struct {
	Type     string `json:"type"`
	Session  string `json:"session_id,omitempty"`
	Request  string `json:"request_id,omitempty"`
	Expected string `json:"expected_instance,omitempty"`
	Resume   bool   `json:"resume,omitempty"`
	Cols     int    `json:"cols,omitempty"`
	Rows     int    `json:"rows,omitempty"`
}
type wire struct {
	*websocket.Conn
	mu sync.Mutex
}

func (w *wire) send(kind int, value []byte) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if err := w.SetWriteDeadline(time.Now().Add(10 * time.Second)); err != nil {
		return err
	}
	return w.WriteMessage(kind, value)
}
func (w *wire) json(value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return w.send(websocket.TextMessage, data)
}
func connectWS(ctx context.Context, c Config, path, instance string) (*wire, int, string, error) {
	h := http.Header{}
	h.Set("X-Node-Id", c.NodeID)
	h.Set("X-Node-Token", c.Token)
	h.Set("X-Agent-Instance", instance)
	dialer := *websocket.DefaultDialer
	dialer.HandshakeTimeout = 10 * time.Second
	// 不设置 InsecureSkipVerify，沿用系统信任根；仅接收固定 Worker 的握手响应。
	conn, response, err := dialer.DialContext(ctx, c.endpoint(path, true), h)
	status := 0
	retryAfter := ""
	if response != nil {
		status = response.StatusCode
		retryAfter = response.Header.Get("Retry-After")
		if err != nil && response.Body != nil {
			response.Body.Close()
		}
	}
	if err != nil {
		return nil, status, retryAfter, errors.New("WebSocket 连接失败；检查证书、网络或凭据")
	}
	conn.SetReadLimit(64 * 1024)
	return &wire{Conn: conn}, status, retryAfter, nil
}

// readMessages 只有一个读取协程；任意有效消息刷新超时，业务层心跳不再叠加第二套定时 Ping。
func readMessages(ctx context.Context, w *wire, handle func(int, []byte) error) error {
	stopped := make(chan struct{})
	go func() {
		ticker := time.NewTicker(20 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				w.Close()
				return
			case <-stopped:
				return
			case <-ticker.C:
				if err := w.json(map[string]string{"type": "ping"}); err != nil {
					w.Close()
					return
				}
			}
		}
	}()
	defer close(stopped)
	for {
		if err := w.SetReadDeadline(time.Now().Add(65 * time.Second)); err != nil {
			return err
		}
		kind, data, err := w.ReadMessage()
		if err != nil {
			return err
		}
		if err = handle(kind, data); err != nil {
			return err
		}
	}
}

type terminalAgent struct {
	ctx      context.Context
	c        Config
	instance string
	mu       sync.Mutex
	sessions map[string]*shellSession
}
type shellSession struct {
	agent       *terminalAgent
	id          string
	ctx         context.Context
	cancel      context.CancelFunc
	file        *os.File
	cmd         *exec.Cmd
	output      chan []byte
	input       chan []byte
	processDone chan struct{}
	closeOnce   sync.Once
	pending     []byte
}

func clampSize(cols, rows int) *pty.Winsize {
	return &pty.Winsize{Cols: uint16(max(2, min(500, cols))), Rows: uint16(max(2, min(300, rows)))}
}
func loginShell(configured string) (string, []string, error) {
	var candidates []string
	if configured != "" {
		candidates = []string{configured}
	} else {
		if f, err := os.Open("/etc/passwd"); err == nil {
			scanner := bufio.NewScanner(f)
			uid := strconv.Itoa(os.Getuid())
			for scanner.Scan() {
				fields := strings.Split(scanner.Text(), ":")
				if len(fields) >= 7 && fields[2] == uid {
					candidates = append(candidates, fields[6])
					break
				}
			}
			f.Close()
		}
		candidates = append(candidates, "/bin/bash", "/bin/sh")
	}
	for _, shell := range candidates {
		if !strings.HasPrefix(shell, "/") {
			continue
		}
		info, err := os.Stat(shell)
		if err != nil || info.IsDir() || info.Mode()&0111 == 0 {
			continue
		}
		args := []string{}
		name := shell[strings.LastIndex(shell, "/")+1:]
		if name == "bash" || name == "zsh" || name == "ksh" {
			args = append(args, "-l")
		}
		return shell, args, nil
	}
	return "", nil, errors.New("登录 Shell 不存在或不可执行")
}
func (a *terminalAgent) open(m wsMessage) (bool, string) {
	if m.Session == "" || len(m.Session) > 128 {
		return false, "session_lost"
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.ctx.Err() != nil {
		return false, "agent_stopping"
	}
	if m.Expected != "" && m.Expected != a.instance {
		return false, "session_lost"
	}
	if s, ok := a.sessions[m.Session]; ok {
		if s.ctx.Err() != nil {
			return false, "session_lost"
		}
		return true, ""
	}
	if m.Resume {
		return false, "session_lost"
	}
	if len(a.sessions) >= 20 {
		return false, "agent_limit"
	}
	shell, args, err := loginShell(a.c.Shell)
	if err != nil {
		return false, "pty_start_failed"
	}
	cmd := exec.Command(shell, args...)
	cmd.Env = append(os.Environ(), "TERM=xterm-256color", "COLORTERM=truecolor", "LANG=C.UTF-8", "LC_ALL=C.UTF-8")
	size := clampSize(m.Cols, m.Rows)
	file, err := pty.StartWithSize(cmd, size)
	if err != nil {
		log.Printf("创建终端失败：请检查 Shell、/dev/pts 和资源限制")
		return false, "pty_start_failed"
	}
	ctx, cancel := context.WithCancel(a.ctx)
	s := &shellSession{agent: a, id: m.Session, ctx: ctx, cancel: cancel, file: file, cmd: cmd, output: make(chan []byte, 8), input: make(chan []byte, 8), processDone: make(chan struct{})}
	a.sessions[m.Session] = s
	go func() { cmd.Wait(); close(s.processDone) }()
	go s.readPTY()
	go s.writePTY()
	go s.run()
	return true, ""
}
func (s *shellSession) close() {
	s.closeOnce.Do(func() {
		s.cancel()
		// 交互 Shell 的后台作业可能另有进程组；按 PTY 的会话 SID 清理，不只杀主 Shell。
		signalShellSession(s.cmd.Process.Pid, syscall.SIGHUP)
		select {
		case <-s.processDone:
		case <-time.After(2 * time.Second):
		}
		signalShellSession(s.cmd.Process.Pid, syscall.SIGKILL)
		s.file.Close()
		<-s.processDone
	})
}
func (a *terminalAgent) kill(id string) {
	a.mu.Lock()
	s := a.sessions[id]
	a.mu.Unlock()
	if s != nil {
		s.cancel()
	}
}

// 输入也有界；网络读取不能被一个不读取 stdin 的远端程序永久卡住。
func (s *shellSession) writePTY() {
	for {
		select {
		case <-s.ctx.Done():
			return
		case data := <-s.input:
			for len(data) > 0 {
				n, err := s.file.Write(data)
				if err != nil || n == 0 {
					s.cancel()
					return
				}
				data = data[n:]
			}
		}
	}
}
func (s *shellSession) readPTY() {
	defer close(s.output)
	defer s.file.Close()
	for {
		buffer := make([]byte, 65536)
		n, err := s.file.Read(buffer)
		if n > 0 {
			select {
			case s.output <- buffer[:n]:
			case <-s.ctx.Done():
				return
			}
		}
		if err != nil {
			return
		}
	}
}
func (s *shellSession) run() {
	defer func() {
		s.close()
		s.agent.mu.Lock()
		if s.agent.sessions[s.id] == s {
			delete(s.agent.sessions, s.id)
		}
		s.agent.mu.Unlock()
	}()
	var retry backoff
	deadline := time.Now().Add(5 * time.Minute)
	for s.ctx.Err() == nil && time.Now().Before(deadline) {
		attempt, cancel := context.WithTimeout(s.ctx, min(10*time.Second, time.Until(deadline)))
		w, status, after, err := connectWS(attempt, s.agent.c, "/api/term/stream?session="+url.QueryEscape(s.id), s.agent.instance)
		cancel()
		started := time.Now()
		if err == nil {
			terminal := s.pump(w)
			w.Close()
			if terminal {
				return
			}
			deadline = time.Now().Add(5 * time.Minute)
		} else if status == 401 || status == 403 || status == 404 || status == 410 {
			return
		}
		d := min(retry.delay(time.Since(started) >= time.Minute, status, after), time.Until(deadline))
		if !wait(s.ctx, d) {
			return
		}
	}
}
func (s *shellSession) pump(w *wire) bool {
	ctx, cancel := context.WithCancel(s.ctx)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- readMessages(ctx, w, func(kind int, data []byte) error {
			if kind == websocket.BinaryMessage {
				select {
				case s.input <- append([]byte(nil), data...):
				case <-ctx.Done():
					return ctx.Err()
				default:
					s.cancel()
					return errors.New("终端输入队列已满，会话已停止；请分段发送")
				}
				return nil
			}
			var m wsMessage
			if json.Unmarshal(data, &m) != nil {
				return nil
			}
			switch m.Type {
			case "resize":
				return pty.Setsize(s.file, clampSize(m.Cols, m.Rows))
			case "terminate":
				s.cancel()
				return context.Canceled
			case "ping":
				return w.json(map[string]string{"type": "pong"})
			}
			return nil
		})
	}()
	// pending 保留尚未发送成功的块，不在网络短断时重新启动 Shell。
	for {
		if len(s.pending) > 0 {
			if err := w.send(websocket.BinaryMessage, s.pending); err != nil {
				return false
			}
			s.pending = nil
		}
		select {
		case <-ctx.Done():
			return true
		case <-done:
			return s.ctx.Err() != nil
		case data, ok := <-s.output:
			if !ok {
				w.json(map[string]string{"type": "terminate"})
				return true
			}
			s.pending = data
		}
	}
}
func runTerminal(ctx context.Context, c Config) error {
	a := &terminalAgent{ctx: ctx, c: c, instance: randomID(), sessions: map[string]*shellSession{}}
	defer func() {
		a.mu.Lock()
		sessions := make([]*shellSession, 0, len(a.sessions))
		for _, s := range a.sessions {
			sessions = append(sessions, s)
		}
		a.mu.Unlock()
		for _, s := range sessions {
			s.close()
		}
	}()
	var retry backoff
	for ctx.Err() == nil {
		started := time.Now()
		w, status, after, err := connectWS(ctx, c, "/api/term/agent", a.instance)
		if err == nil {
			host, _ := os.Hostname()
			err = w.json(map[string]any{"type": "ready", "node_id": c.NodeID, "version": version, "os": "linux", "arch": runtime.GOARCH, "host": host, "pid": os.Getpid(), "instance": a.instance})
			if err == nil {
				log.Print("终端控制连接已建立")
				err = readMessages(ctx, w, func(kind int, data []byte) error {
					setHealth(c, "terminal", true, "终端控制连接已确认")
					if kind != websocket.TextMessage {
						return nil
					}
					var m wsMessage
					if json.Unmarshal(data, &m) != nil {
						return nil
					}
					switch m.Type {
					case "term.open":
						ok, reason := a.open(m)
						return w.json(map[string]any{"type": "term.opened", "session_id": m.Session, "request_id": m.Request, "ok": ok, "reason": reason})
					case "term.kill":
						a.kill(m.Session)
					case "ping":
						return w.json(map[string]string{"type": "pong"})
					}
					return nil
				})
			}
			w.Close()
		}
		if ctx.Err() != nil {
			return nil
		}
		setHealth(c, "terminal", false, fmt.Sprintf("终端控制连接中断，HTTP %d", status))
		d := retry.delay(time.Since(started) >= time.Minute, status, after)
		log.Printf("终端控制连接中断（HTTP %d），%.0f 秒后重试；检查网络、证书或节点凭据", status, d.Seconds())
		if !wait(ctx, d) {
			return nil
		}
	}
	return nil
}
func platformSelfTest() error {
	c := Config{ReportInterval: 5}
	p, err := newCollector(c)
	if err != nil {
		return err
	}
	defer p.http.CloseIdleConnections()
	if _, err = p.sample(); err != nil {
		return fmt.Errorf("指标自检失败：%w", err)
	}
	shell, args, err := loginShell("")
	if err != nil {
		return err
	}
	cmd := exec.Command(shell, append(args, "-c", "printf 'CFMON_PTY_OK'")...)
	file, err := pty.StartWithSize(cmd, clampSize(80, 24))
	if err != nil {
		return fmt.Errorf("PTY 自检失败：%w", err)
	}
	done := make(chan error, 1)
	go func() {
		defer file.Close()
		body, _ := io.ReadAll(io.LimitReader(file, 4096))
		cmd.Wait()
		if !strings.Contains(string(body), "CFMON_PTY_OK") {
			done <- errors.New("PTY 输出不完整")
		} else {
			done <- nil
		}
	}()
	select {
	case err := <-done:
		if err != nil {
			return err
		}
		fmt.Println("指标采集与真实 PTY 自检通过")
		return nil
	case <-time.After(5 * time.Second):
		syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		file.Close()
		return errors.New("PTY 自检超时")
	}
}
