//go:build !windows

package ipc

import "syscall"

func umask(mask int) int { return syscall.Umask(mask) }
