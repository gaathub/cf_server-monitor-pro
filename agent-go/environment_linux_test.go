//go:build linux

package main

import (
	"os"
	"testing"
)

func TestContainerEnvironmentEvidence(t *testing.T) {
	const overlay = "1 0 0:1 / / rw - overlay overlay rw\n"
	const cgroup = "2 1 0:2 / /sys/fs/cgroup ro - cgroup2 cgroup rw\n"
	const hosts = "3 1 0:3 /sandbox/hosts /etc/hosts rw - ext4 /dev/vda rw\n"
	const hostname = "4 1 0:3 /sandbox/hostname /etc/hostname rw - ext4 /dev/vda rw\n"
	for _, item := range []struct {
		name, env, expected string
		files               map[string]string
	}{
		{name: "普通主机", files: map[string]string{"/proc/1/cgroup": "0::/init.scope\n"}},
		{name: "Docker 标记", files: map[string]string{"/.dockerenv": ""}, expected: "容器运行时标记"},
		{name: "Podman 标记", files: map[string]string{"/run/.containerenv": ""}, expected: "容器运行时标记"},
		{name: "systemd 容器标记", files: map[string]string{"/run/systemd/container": "lxc\n"}, expected: "容器运行时标记"},
		{name: "当前进程标记", env: "oci", expected: "当前进程的容器标记"},
		{name: "仅 PID 1 具有标记", files: map[string]string{"/proc/1/environ": "BUSINESS_SECRET=不可输出\x00container=oci\x00"}, expected: "PID 1 的容器标记"},
		{name: "业务变量不能误判", files: map[string]string{"/proc/1/environ": "BUSINESS_CONTAINER=docker\x00container=\x00"}},
		{name: "Kubernetes 路径", files: map[string]string{"/proc/1/cgroup": "0::/kubepods.slice/pod\n"}, expected: "容器 cgroup 路径"},
		{name: "隔离 cgroup 子树", files: map[string]string{"/proc/self/mountinfo": "2 1 0:2 /sandbox/group /sys/fs/cgroup ro - cgroup2 cgroup rw\n"}, expected: "隔离的 cgroup 子树挂载"},
		{name: "Docker 配置挂载", files: map[string]string{"/proc/self/mountinfo": "3 1 0:3 /var/lib/docker/containers/id/hosts /etc/hosts rw - ext4 /dev/vda rw\n"}, expected: "容器运行时配置挂载"},
		{name: "Debian 沙盒无传统标记", files: map[string]string{"/proc/1/cgroup": "0::/\n", "/proc/self/mountinfo": overlay + cgroup + hosts + hostname}, expected: "隔离根文件系统、配置与 cgroup 组合挂载"},
		{name: "overlay 主机不能误判", files: map[string]string{"/proc/self/mountinfo": overlay + cgroup}},
		{name: "主机配置挂载不能误判", files: map[string]string{"/proc/self/mountinfo": cgroup + hosts + hostname}},
		{name: "主机 Docker 数据挂载不能误判", files: map[string]string{"/proc/self/mountinfo": "5 1 0:4 / /var/lib/docker/overlay2/id/merged rw - overlay overlay rw\n" + cgroup}},
		{name: "主机额外挂载子树不能误判", files: map[string]string{"/proc/self/mountinfo": "5 1 0:4 /docker/id /mnt/monitoring rw - cgroup2 cgroup rw\n" + cgroup}},
		{name: "缺少或损坏 proc 信息", files: map[string]string{"/proc/self/mountinfo": "invalid\n"}},
	} {
		t.Run(item.name, func(t *testing.T) {
			readFile := func(path string) ([]byte, error) {
				if value, ok := item.files[path]; ok {
					return []byte(value), nil
				}
				return nil, os.ErrNotExist
			}
			evidence := containerEvidence(readFile, func(key string) string {
				if key != "container" {
					t.Fatalf("不应读取其他业务环境变量：%s", key)
				}
				return item.env
			})
			if evidence != item.expected {
				t.Fatalf("识别依据=%q，期望=%q", evidence, item.expected)
			}
		})
	}
}
