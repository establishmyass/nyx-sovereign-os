"""Exercise both removers in a temporary tree. Never use real services or accounts."""
import io
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import unittest

VPS = Path(__file__).resolve().parents[2] / 'deploy/vps'

MOCKS = r'''
systemctl() { echo "systemctl $*" >> "$fixture/actions"; [[ $1 != is-active ]]; }
loginctl() { echo "loginctl $*" >> "$fixture/actions"; }
userdel() { echo "userdel $*" >> "$fixture/actions"; }
ufw() { :; }
id() { if [[ $1 == -Gn ]]; then echo nyx-podman; else echo 1234; fi; }
getent() { echo "nyx-podman:x:1234:1234:${account}:$fixture/var/lib/nyx-podman:/usr/sbin/nologin"; }
docker() {
  echo "engine $*" >> "$fixture/actions"
  case "$1 $2" in
    "ps --format") if ! grep -q "engine stop" "$fixture/actions"; then echo sovereign-agent; fi ;;
    "volume inspect"|"compose -f"|"start "*) ;;
    "ps -a") echo sovereign-agent ;;
    "inspect -f") echo "$fixture/opt/nyx/deploy/vps" ;;
    "volume ls") printf '%s\n' sovereign_sovereign_data sovereign_workspace sovereign_browser_profile; if [[ $extra ]]; then echo unrelated; fi ;;
    "image ls") printf '%s\n' sovereign-workspace:latest shared:latest ;;
    "network ls") echo sovereign_workspace ;;
    "run --rm")
      if [[ $corrupt ]]; then echo invalid; return; fi
      tar -czf - -C "$fixture" sovereign ;;
    "stop "*|"rm "*|"image inspect"|"volume rm"|"image rm"|"network rm"|"system migrate") ;;
    *) echo "Unexpected engine call: $*" >&2; return 1 ;;
  esac
}
'''

class Uninstall(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.repo = self.root / 'opt/nyx'
        self.vps = self.repo / 'deploy/vps'
        self.home = self.root / 'var/lib/nyx-podman'
        self.key = self.root / 'root/.config/nyx/server.agekey'
        for path in (self.vps, self.root / 'usr/local/bin', self.root / 'run',
                     self.root / 'sovereign/workspace', self.root / 'etc/systemd/system'):
            path.mkdir(parents=True)
        for path in (self.vps / 'sovereignctl', self.vps / 'docker-compose.yml',
                     self.repo / 'install.sh', self.root / 'etc/systemd/system/nyx-server-care.service'):
            path.touch()
        (self.root / 'sovereign/workspace/note').write_text('saved')
        (self.root / 'usr/local/bin/nyx').write_text(f'exec bash {self.vps}/sovereignctl "$@"\n')
        (self.vps / 'podman.sh').write_text('nyx_rootless() { shift; docker "$@"; }\n')
        recovery = (VPS / 'recovery.sh').read_text().replace('/root/.config/nyx', str(self.key.parent))
        (self.vps / 'recovery.sh').write_text(recovery)
        self.script = (VPS / 'uninstall.sh').read_text()
        for prefix in ('/opt/nyx', '/var/', '/root/', '/etc/systemd/', '/usr/local/', '/run/'):
            self.script = self.script.replace(prefix, str(self.root) + prefix)
        self.script = self.script.replace('main "$@"', MOCKS + '\nmain "$@"')
        self.script = self.script.replace('</dev/tty', '').replace('$EUID == 0', '1 == 1')
        self.script = self.script.replace('stat -c %u "$home"', 'echo 1234')
        self.script = self.script.replace('stat -c %u "$path"', 'echo 0')
        self.script = self.script.replace('stat -c %u "$SCRIPT_DIR/podman.sh"', 'echo 0')

    def exercise(self, engine='docker', answer='1\nPURGE\n', account='Nyx rootless containers', extra='', corrupt=''):
        (self.vps / '.env').write_text('NYX_ENGINE=podman' if engine == 'podman' else 'LEGACY=yes')
        if engine == 'podman':
            self.home.mkdir(parents=True)
        result = subprocess.run(['bash', '-c', self.script], input=answer, capture_output=True, text=True,
                                env=dict(PATH=os.environ['PATH'], HOME=str(self.root / 'root'), fixture=str(self.root),
                                         account=account, extra=extra, corrupt=corrupt))
        actions = self.root / 'actions'
        self.actions = actions.read_text() if actions.exists() else ''
        return result

    def test_cancel(self):
        self.assertNotEqual(self.exercise(answer='1\n\n').returncode, 0)
        self.assertTrue(self.repo.exists())
        self.assertNotIn('engine stop', self.actions)

    def test_unsafe_path(self):
        (self.vps / 'recovery.sh').unlink()
        (self.vps / 'recovery.sh').symlink_to(self.repo / 'install.sh')
        self.assertNotEqual(self.exercise().returncode, 0)
        self.assertEqual(self.actions, '')

    def test_wrong_confirmation(self):
        self.assertNotEqual(self.exercise(answer='1\nBACKUP\n').returncode, 0)
        self.assertNotIn('engine stop', self.actions)

    def test_unrelated_account(self):
        self.assertNotEqual(self.exercise('podman', account='existing user').returncode, 0)
        self.assertEqual(self.actions, '')
        self.assertTrue(self.home.exists())

    def test_unknown_volume(self):
        self.assertNotEqual(self.exercise(extra='foreign').returncode, 0)
        self.assertNotIn('engine stop', self.actions)

    def test_docker(self):
        self.key.parent.mkdir(parents=True)
        self.key.write_text('fixture')
        result = self.exercise()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(self.repo.exists())
        self.assertFalse(self.key.exists())
        self.assertIn('engine image rm sovereign-workspace:latest', self.actions)
        self.assertNotIn('shared:latest', self.actions)
        self.assertNotIn('userdel', self.actions)

    def test_podman(self):
        result = self.exercise('podman')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(self.home.exists())
        self.assertIn('userdel nyx-podman', self.actions)

    @unittest.skipUnless(shutil.which('age'), 'requires age')
    def test_verified_copy(self):
        result = self.exercise('podman', '2\nBACKUP\n')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(self.repo.exists())
        directory, = (self.root / 'var/backups').iterdir()
        self.assertEqual(directory.stat().st_mode & 0o777, 0o700)
        self.assertEqual(len(list(directory.glob('*.age'))), 3)
        archive, = directory.glob('*.tar.gz.age')
        data = subprocess.check_output(['age', '-d', '-i', self.key, archive])
        with tarfile.open(fileobj=io.BytesIO(data)) as files:
            self.assertEqual(files.extractfile('sovereign/workspace/note').read(), b'saved')

    @unittest.skipUnless(shutil.which('age'), 'requires age')
    def test_docker_backup(self):
        result = self.exercise(answer='2\nBACKUP\n')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(self.key.is_file())
        self.assertFalse(self.repo.exists())

    @unittest.skipUnless(shutil.which('age'), 'requires age')
    def test_bad_archive(self):
        result = self.exercise(answer='2\nBACKUP\n', corrupt='yes')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('engine run', self.actions)
        self.assertIn('engine start sovereign-agent', self.actions, result.stderr)
        self.assertTrue(self.repo.exists())
        self.assertNotIn('volume rm', self.actions)
        self.assertNotIn('engine rm', self.actions)

if __name__ == '__main__':
    unittest.main()
