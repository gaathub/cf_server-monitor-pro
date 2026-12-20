package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestRunUpgradeAuthenticatesAndVerifiesInstaller(t *testing.T) {
	root := t.TempDir()
	marker := filepath.Join(root, "completed")
	installer := "#!/bin/sh\nsleep 1\nprintf done > " + marker + "\n"
	digest := sha256.Sum256([]byte(installer))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/agent/upgrade-manifest" || r.Method != http.MethodPost {
			t.Fatalf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		var request map[string]string
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil || request["id"] != "node" || request["secret"] != "node-secret" {
			t.Fatalf("upgrade request did not use saved node identity: %#v, %v", request, err)
		}
		json.NewEncoder(w).Encode(upgradeReply{Version: "0123456789abcdef0123456789abcdef01234567", Installer: installer, SHA256: hex.EncodeToString(digest[:])})
	}))
	defer server.Close()
	configPath := filepath.Join(root, "config.json")
	if err := atomicJSON(configPath, Config{WorkerURL: server.URL, NodeID: "node", Secret: "node-secret", Token: "term-token"}); err != nil {
		t.Fatal(err)
	}
	if err := runUpgrade(configPath); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(marker); err != nil || string(data) != "done" {
		t.Fatalf("verified upgrade installer did not finish: %q, %v", data, err)
	}
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 2 {
		t.Fatalf("temporary installer was not removed: %v, %v", entries, err)
	}
}
