package cliplan

import (
	"context"
	"os/exec"
	"syscall"
	"time"
)

// groupCommand prepares a CLI call whose whole process group dies with ctx. Vendor CLIs are often
// launchers: killing only the launcher would leave the real process running, and its copy of the
// output pipe would keep Wait from returning.
func groupCommand(ctx context.Context, bin string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return killGroup(cmd) }
	cmd.WaitDelay = 2 * time.Second
	return cmd
}

func killGroup(cmd *exec.Cmd) error {
	if cmd.Process == nil {
		return nil
	}
	return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
}
