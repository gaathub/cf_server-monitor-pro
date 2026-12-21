package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

type upgradeReply struct {
	Version   string `json:"version"`
	Installer string `json:"installer"`
	SHA256    string `json:"sha256"`
}

// runUpgrade 从现有 Worker 通过 HTTPS 获取已认证的安装脚本，校验摘要后复用原子安装/回滚流程。
func runUpgrade(configPath string) error {
	c, err := loadConfig(configPath, "probe")
	if err != nil {
		return err
	}
	requestBody, err := json.Marshal(map[string]string{"id": c.NodeID, "secret": c.Secret})
	if err != nil {
		return err
	}
	request, err := http.NewRequest(http.MethodPost, c.endpoint("/agent/upgrade-manifest", false), bytes.NewReader(requestBody))
	if err != nil {
		return errors.New("无法构造升级清单请求")
	}
	request.Header.Set("Content-Type", "application/json")
	client := &http.Client{
		Timeout: 30 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	response, err := client.Do(request)
	if err != nil {
		return fmt.Errorf("连接更新服务失败：%w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("更新服务返回 HTTP %d", response.StatusCode)
	}
	var reply upgradeReply
	if err := json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&reply); err != nil {
		return errors.New("升级清单格式无效")
	}
	if len(reply.Version) != 40 || strings.Trim(reply.Version, "0123456789abcdef") != "" || reply.Installer == "" || len(reply.SHA256) != 64 {
		return errors.New("升级清单字段无效")
	}
	digest := sha256.Sum256([]byte(reply.Installer))
	if hex.EncodeToString(digest[:]) != reply.SHA256 {
		return errors.New("安装脚本摘要不匹配，已拒绝执行")
	}
	if reply.Version == version {
		fmt.Println("当前已是最新正式 Release，无需升级。")
		return nil
	}
	root := filepath.Dir(configPath)
	if err := os.MkdirAll(root, 0700); err != nil {
		return errors.New("无法访问探针安装目录")
	}
	file, err := os.CreateTemp(root, ".upgrade-*.sh")
	if err != nil {
		return errors.New("无法暂存已校验的安装脚本")
	}
	path := file.Name()
	defer os.Remove(path)
	if err := file.Chmod(0600); err != nil {
		file.Close()
		return errors.New("无法保护升级暂存文件")
	}
	if _, err := file.WriteString(reply.Installer); err != nil {
		file.Close()
		return errors.New("无法写入升级暂存文件")
	}
	if err := file.Close(); err != nil {
		return errors.New("无法关闭升级暂存文件")
	}
	config, err := os.ReadFile(configPath)
	if err != nil {
		return errors.New("无法读取现有节点配置")
	}
	cmd := exec.Command("sh", path)
	cmd.Stdin = bytes.NewReader(config)
	cmd.Stdout, cmd.Stderr = log.Writer(), log.Writer()
	return cmd.Run()
}
