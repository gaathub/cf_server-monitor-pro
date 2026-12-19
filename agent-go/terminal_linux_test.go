//go:build linux

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestTerminalProtocolWithRealPTY(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	output := make(chan string, 1)
	failure := make(chan error, 4)
	opened := make(chan bool, 1)
	var peers sync.WaitGroup
	upgrader := websocket.Upgrader{}
	mux := http.NewServeMux()
	mux.HandleFunc("/api/term/agent", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Node-Id") != "node" || r.Header.Get("X-Node-Token") != "token" {
			http.Error(w, "拒绝", 401)
			return
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			failure <- err
			return
		}
		peers.Add(1)
		defer peers.Done()
		defer conn.Close()
		conn.SetReadDeadline(time.Now().Add(15 * time.Second))
		if err = conn.WriteJSON(map[string]string{"type": "hello"}); err != nil {
			failure <- err
			return
		}
		sent := false
		for {
			_, body, err := conn.ReadMessage()
			if err != nil {
				return
			}
			var m map[string]any
			if json.Unmarshal(body, &m) != nil {
				continue
			}
			if m["type"] == "ready" && !sent {
				sent = true
				conn.WriteJSON(map[string]any{"type": "term.open", "session_id": "session", "request_id": "req", "cols": 90, "rows": 30})
			}
			if m["type"] == "term.opened" {
				opened <- m["ok"] == true
			}
			if m["type"] == "ping" {
				conn.WriteJSON(map[string]string{"type": "pong"})
			}
		}
	})
	mux.HandleFunc("/api/term/stream", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("session") != "session" {
			http.Error(w, "会话错误", 404)
			return
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			failure <- err
			return
		}
		peers.Add(1)
		defer peers.Done()
		defer conn.Close()
		conn.SetReadDeadline(time.Now().Add(15 * time.Second))
		conn.WriteJSON(map[string]string{"type": "ready"})
		conn.WriteJSON(map[string]any{"type": "resize", "cols": 90, "rows": 30})
		// printf 的输出必须来自真实 Shell，命令回显本身不含完整期望标记。
		command := "printf 'CFMON_%s_中文\\n' 'PTY'; stty size\r"
		if err = conn.WriteMessage(websocket.BinaryMessage, []byte(command)); err != nil {
			failure <- err
			return
		}
		text := ""
		for {
			kind, body, err := conn.ReadMessage()
			if err != nil {
				return
			}
			if kind == websocket.BinaryMessage {
				text += string(body)
				if strings.Contains(text, "CFMON_PTY_中文") && strings.Contains(text, "30 90") {
					output <- text
					conn.WriteJSON(map[string]string{"type": "terminate"})
					return
				}
			} else {
				var m map[string]any
				json.Unmarshal(body, &m)
				if m["type"] == "ping" {
					conn.WriteJSON(map[string]string{"type": "pong"})
				}
			}
		}
	})
	srv := httptest.NewServer(mux)
	c := Config{WorkerURL: srv.URL, NodeID: "node", Token: "token", StatusDir: t.TempDir(), ReportInterval: 5}
	done := make(chan error, 1)
	go func() { done <- runTerminal(ctx, c) }()
	defer func() {
		cancel()
		select {
		case err := <-done:
			if err != nil {
				t.Error(err)
			}
		case <-time.After(5 * time.Second):
			t.Error("终端取消后未退出")
		}
		srv.Close()
		peers.Wait()
	}()
	select {
	case ok := <-opened:
		if !ok {
			t.Fatal("没有确认真实 PTY")
		}
	case err := <-failure:
		t.Fatal(err)
	case <-time.After(15 * time.Second):
		t.Fatal("打开终端超时")
	}
	select {
	case <-output:
	case err := <-failure:
		t.Fatal(err)
	case <-time.After(15 * time.Second):
		t.Fatal(fmt.Errorf("没有收到真实 Shell 中文和尺寸输出"))
	}
}
