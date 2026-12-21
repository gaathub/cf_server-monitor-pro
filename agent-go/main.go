package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"runtime/debug"
	"syscall"
)

// 正式构建由 -ldflags 注入固定版本；开发版本不会伪装成已发布版本。
var version = "development"

func main() {
	log.SetFlags(log.Ldate | log.Ltime)
	if err := run(os.Args[1:]); err != nil {
		log.Printf("运行失败：%s", err)
		os.Exit(1)
	}
}
func run(args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("请选择 probe、terminal、health、configure、environment、service、supervise、background、upgrade、self-test 或 version")
	}
	mode := args[0]
	if mode == "version" || mode == "--version" {
		fmt.Println(version)
		return nil
	}
	flags := flag.NewFlagSet("cfmonitor "+mode, flag.ContinueOnError)
	path := flags.String("config", defaultConfig, "配置文件")
	role := flags.String("role", "probe", "health 查询的服务：probe 或 terminal")
	once := flags.Bool("once", false, "仅运行一次指标采样并确认上报")
	scope := flags.String("scope", "", "指标范围：host 或 container")
	action := flags.String("action", "status", "容器服务操作：start、stop、restart 或 status")
	task := flags.String("task", "upgrade", "独立后台任务：upgrade、restart 或 uninstall")
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	if mode == "configure" {
		var c Config
		if data, err := os.ReadFile(*path); err == nil {
			if err := json.Unmarshal(data, &c); err != nil {
				return fmt.Errorf("原配置损坏，拒绝覆盖")
			}
		} else if !os.IsNotExist(err) {
			return fmt.Errorf("无法读取原配置")
		}
		decoder := json.NewDecoder(io.LimitReader(os.Stdin, 64*1024))
		if err := decoder.Decode(&c); err != nil {
			return fmt.Errorf("无法读取配置 JSON")
		}
		if *scope != "" {
			c.MetricsScope = *scope
		}
		memory := c.MemoryMiB
		if err := c.validate("probe"); err != nil {
			return err
		}
		if err := c.validate("terminal"); err != nil {
			return err
		}
		c.MemoryMiB = memory // 未指定时保留每个角色自己的默认软目标
		if err := atomicJSON(*path, c); err != nil {
			return err
		}
		fmt.Println("配置已保存，权限为 0600")
		return nil
	}
	if mode == "self-test" {
		return platformSelfTest()
	}
	if mode == "environment" {
		return printEnvironment()
	}
	if mode == "upgrade" {
		return runUpgrade(*path)
	}
	if mode == "service" || mode == "supervise" || mode == "background" || mode == "maintenance" {
		return runManaged(mode, *path, *role, *action, *task)
	}
	if mode != "probe" && mode != "terminal" && mode != "health" && mode != "limits" {
		return fmt.Errorf("未知运行模式")
	}
	if *role != "probe" && *role != "terminal" {
		return fmt.Errorf("无效的服务名称")
	}
	configRole := mode
	if mode == "health" || mode == "limits" {
		configRole = *role
	}
	c, err := loadConfig(*path, configRole)
	if err != nil {
		return err
	}
	if mode == "limits" {
		fmt.Printf("%d %d\n", c.ProbeHardMiB, c.TerminalHardMiB)
		return nil
	}
	if mode == "health" {
		return readHealth(c, *role)
	}
	debug.SetMemoryLimit(int64(c.MemoryMiB) * 1024 * 1024)
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	unlock, err := instanceLock(c.NodeID, mode)
	if err != nil {
		return err
	}
	defer unlock()
	setHealth(c, mode, false, "正在连接")
	defer setHealth(c, mode, false, "服务已停止")
	if mode == "probe" {
		return runProbe(ctx, c, *once)
	}
	return runTerminal(ctx, c)
}
