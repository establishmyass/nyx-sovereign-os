"""Runtime contract tests. These never install packages, alter accounts or require a daemon."""
from importlib.util import module_from_spec, spec_from_file_location
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import mock_open, patch

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[2]
VPS = ROOT / 'deploy/vps'


def load(name, path):
    spec = spec_from_file_location(name, path)
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


pod = load('runtime', VPS / 'podman.py')
care = load('care', VPS / 'server-care/helper.py')


class Runtime(unittest.TestCase):
    def test_offline_worker_has_no_network_or_secrets_even_with_egress_enabled(self):
        for routed in (False, True):
            services = pod.manifest(routed)['services']
            offline = services['offline']
            opts = pod.options('offline', offline, {})
            self.assertEqual([arg for arg in opts if arg.startswith('--network')], ['--network=none'])
            self.assertIn('--read-only', opts)
            self.assertIn('--cap-drop=ALL', opts)
            self.assertNotIn('--cap-add=NET_ADMIN', opts)
            self.assertEqual(set(offline['volumes']), {'workspace:/workspace', 'offline_door:/run/nyx-offline'})
            self.assertEqual(set(pod.variables('offline', offline, {'DEEPSEEK_API_KEY':'test'})), {'TZ'})
            self.assertIn('offline_door:/run/nyx-offline:ro', services['sovereign']['volumes'])
            self.assertNotIn('offline_door:/run/nyx-offline', services['workspace']['volumes'])

    def test_legacy_network_mountpoint(self):
        # Exercise the bootstrap in a disposable directory. Never use system package managers.
        src = (ROOT / 'install.sh').read_text()
        body = src[src.index('nyx_install_podman() {'):].split('\n}', 1)[0] + '\n}'
        script = body.replace('/var/lib/cni', './cni') + '''
nyx_apt() { echo "$*"; }
dpkg-query() { echo "$PODMAN_VERSION"; }
command() { if [ "$1" = -v ]; then return 1; fi; return 2; }
umask 077
nyx_install_podman
'''
        with tempfile.TemporaryDirectory() as folder:
            mountpoint = Path(folder) / 'cni'
            def bootstrap(version):
                return subprocess.run(['bash', '-eu', '-c', script], cwd=folder, check=True,
                                      env=dict(PATH='/usr/bin:/bin', PODMAN_VERSION=version),
                                      capture_output=True, text=True).stdout
            self.assertIn('passt', bootstrap('5.4.2+ds1-2'))
            self.assertFalse(mountpoint.exists())
            self.assertIn('iptables', bootstrap('4.9.3+ds1-1ubuntu0.1'))
            self.assertEqual(mountpoint.stat().st_mode & 0o777, 0o755)
            mountpoint.chmod(0o700)
            bootstrap('1:4.9.3')
            self.assertEqual(mountpoint.stat().st_mode & 0o777, 0o700)

    def firewall(self, values, interface='10.90.1.3/24', fallback=False):
        """Capture the actual rules for a simulated container without touching the host firewall."""
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            capture = root / 'rules'
            commands = {
                'ip': 'if [ "$*" = "-o -4 addr show scope global" ]; then echo "2: eth0 inet $INTERFACE scope global"; fi',
                'nft': 'cat >"$CAPTURE"\nif [ "$FALLBACK" = 1 ] && grep -q "reject with" "$CAPTURE"; then exit 1; fi',
            }
            for command, body in commands.items():
                target = root / command
                target.write_text('#!/bin/sh\nset -eu\n' + body + '\n')
                target.chmod(0o700)
            env = dict(values, PATH=folder + ':/usr/bin:/bin', CAPTURE=str(capture),
                       INTERFACE=interface, FALLBACK=str(int(fallback)))
            result = subprocess.run(['/bin/sh', VPS / 'workspace/close-network'], env=env,
                                    text=True, capture_output=True, check=True, timeout=10)
            self.assertEqual(result.stderr, '')
            rules = [line.strip() for line in capture.read_text().splitlines()]
            return rules, result.stdout

    def test_private_router_only(self):
        for role, segment in [('workspace', 1), ('browser', 2)]:
            for fallback in (False, True):
                pin = f'10.90.{segment}.2'
                env = dict(NYX_NETAVARK_DNS='1', NYX_NETAVARK_ROUTER=pin, NYX_EGRESS=f'http://door-{role}:3128')
                rules, problem = self.firewall(env, f'10.90.{segment}.3/24', fallback)
                self.assertEqual(problem, '')
                self.assertEqual([line for line in rules if 'dport' in line],
                                 [f'ip daddr {pin} tcp dport 3128 accept', f'ip daddr {pin} tcp dport 18100-18999 accept'])
                self.assertEqual(rules[-3], 'drop' if fallback else 'reject with icmpx type admin-prohibited')

    def test_bad_pin_cannot_open_a_subnet_or_fall_back_to_direct(self):
        env = dict(NYX_NETAVARK_DNS='1', NYX_NETAVARK_ROUTER='10.90.1.2', NYX_EGRESS='http://door-workspace:3128')
        for change in [dict(NYX_NETAVARK_ROUTER=pin) for pin in (
                '', '10.90.1.1', '10.90.1.3', '10.90.1.4', '10.90.2.2', '10.90.1.2/24', '10.90.1.2\naccept', '8.8.8.8')
        ] + [dict(NYX_EGRESS=''), dict(NYX_EGRESS='http://door-workspace:0'), dict(NYX_NETAVARK_DNS='')]:
            with self.subTest(change=change):
                rules, problem = self.firewall({**env, **change})
                self.assertIn('missing or invalid', problem)
                self.assertFalse(any('dport' in line for line in rules))
                self.assertEqual(rules[-3], 'reject with icmpx type admin-prohibited')

    def test_profile_ports_stay_closed_without_pinned_routing(self):
        rules, problem = self.firewall(dict(NYX_NETAVARK_DNS='1'))
        self.assertEqual(problem, '')
        self.assertIn('ip daddr @inside4 reject with icmpx type admin-prohibited', rules)
        self.assertFalse(any('18100' in line for line in rules))
        rules, problem = self.firewall(dict(NYX_EGRESS='http://door-browser:3128'))
        self.assertEqual(problem, '')
        self.assertEqual([line for line in rules if 'dport' in line],
                         ['ip daddr { 10.90.1.3/24 } tcp dport 3128 accept'])

    def test_only_unprivileged_processes(self):
        account = SimpleNamespace(pw_uid=1234, pw_gid=2345, pw_dir='/var/lib/nyx-podman')
        with patch.object(pod.pwd, 'getpwnam', return_value=account), patch.object(subprocess, 'run') as run:
            pod.podman('ps')
            args, values = run.call_args
            self.assertEqual(args[0], ['/usr/bin/podman', 'ps'])
            self.assertEqual(values['user'], 1234)
            self.assertEqual(values['group'], 2345)
            self.assertEqual(values['extra_groups'], [])
            self.assertEqual(values['env']['XDG_RUNTIME_DIR'], '/run/user/1234')
            self.assertIn('/usr/sbin', values['env']['PATH'].split(':'))
            self.assertNotIn('DOCKER_HOST', values['env'])
            account.pw_uid = 0
            with self.assertRaises(SystemExit):
                pod.podman('ps')
            run.assert_called_once()

    def test_ephemeral_env_file_is_private_and_removed(self):
        account = SimpleNamespace(pw_uid=1234, pw_gid=2345, pw_dir='/var/lib/nyx-podman')
        seen = []
        actual = tempfile.NamedTemporaryFile

        def inspect(argv, **kwargs):
            path = Path(argv[argv.index('--env-file') + 1])
            seen.append(path)
            self.assertEqual(path.stat().st_mode & 0o777, 0o640)
            self.assertEqual(path.read_text(), 'TEST_KEY=a:b=c\n')
            self.assertNotIn('a:b=c', str((argv, kwargs)))
            return SimpleNamespace(returncode=0)

        with tempfile.TemporaryDirectory() as tmp, patch.object(pod.pwd, 'getpwnam', return_value=account), \
             patch.object(tempfile, 'NamedTemporaryFile', side_effect=lambda **kw: actual(**{**kw, 'dir': tmp})), \
             patch.object(os, 'fchown') as chown, patch.object(subprocess, 'run', side_effect=inspect):
            pod.podman('run', 'app', variables={'TEST_KEY': 'a:b=c'})
            self.assertEqual(chown.call_args.args[1:], (0, 2345))
            self.assertFalse(seen[0].exists())
            with self.assertRaises(SystemExit):
                pod.podman('run', 'app', variables={'TEST_KEY': 'a\nINJECTED=value'})
            self.assertEqual(len(seen), 1)

    def test_direct_and_routed_services(self):
        direct, routed = pod.manifest(False), pod.manifest(True)
        for name in ('sovereign', 'workspace', 'browser-vault'):
            self.assertTrue(any(not (direct['networks'][key] or {}).get('internal') for key in direct['services'][name]['networks']))
            networks = routed['services'][name]['networks']
            self.assertTrue(networks)
            self.assertTrue(all(routed['networks'][key]['internal'] for key in networks))
        for name, data in routed['services'].items():
            flags = pod.options(name, data, {})
            self.assertIn('--cap-drop=ALL', flags)
            self.assertIn('--security-opt=no-new-privileges', flags)
            for bad in ('--privileged', '--network=host', '/podman.sock', '/docker.sock', '--publish'):
                self.assertNotIn(bad, str(flags))
            if name != 'sovereign':
                self.assertNotIn('sovereign_sovereign_data', str(flags))
            if name != 'egress':
                self.assertNotIn('egress_settings', str(flags))
            if name == 'browser-vault':
                self.assertIn('--security-opt=seccomp=', str(flags))
            if name == 'desktop':
                self.assertIn('--network=none', flags)
            if name == 'sovereign':
                self.assertIn('/run/nyx-claim:size=64k,U,mode=0700,noexec,nosuid,nodev', flags)
                self.assertEqual(sum(',U,' in arg for arg in flags), 1)
                self.assertNotIn('uid=10001', str(flags))
                wrong = {**data, 'tmpfs': ['/run/nyx-claim:size=64k,mode=0755']}
                with self.assertRaises(SystemExit):
                    pod.options(name, wrong, {})
                self.assertNotIn('--cap-add=', str(flags))
            if 'image' in data:
                self.assertRegex(pod.image(data), '^docker.io/[^:@]+@sha256:[a-f0-9]{64}$')

    def test_reject_open_or_missing_network(self):
        config = {'networks': {'private': {'internal': True}}}
        for details in (dict(internal=False, driver='bridge', dns_enabled=True),
                        dict(internal=True, driver='host', dns_enabled=True),
                        dict(internal=True, driver='bridge', dns_enabled=False)):
            with patch.object(pod, 'podman', return_value=SimpleNamespace(returncode=0, stdout=json.dumps([details]))):
                with self.assertRaises(SystemExit):
                    pod.ensure_networks(config)

    def test_only_app_receives_keys_and_care_mount(self):
        env = dict(OPENAI_API_KEY='sample-private-value', NYX_SERVER_CARE_DOOR='/var/lib/nyx-server-care/door')
        services = pod.manifest(True)['services']
        def fake(*args, **kwargs):
            if args[:2] == ('network', 'inspect'):
                segment = {'egress_workspace': 1, 'egress_browser': 2, 'egress_app': 3}[args[2].removeprefix('sovereign_')]
                subnet = {'subnet': f'10.90.{segment}.0/24', 'gateway': f'10.90.{segment}.1'}
                return SimpleNamespace(stdout=json.dumps([{'internal': True, 'subnets': [subnet]}]))
            return SimpleNamespace(returncode=0)
        with patch.object(pod, 'podman', side_effect=fake) as run:
            for name, data in services.items():
                if name == 'caddy':
                    continue
                pod.run_service(name, data, env)
                args, kwargs = run.call_args
                self.assertNotIn(env['OPENAI_API_KEY'], str(args))
                self.assertEqual(env['NYX_SERVER_CARE_DOOR'] + ':/run/nyx-server-care:ro' in args, name == 'sovereign')
                self.assertEqual('OPENAI_API_KEY' in kwargs['variables'], name == 'sovereign')
                if name == 'egress':
                    self.assertIn('--network=sovereign_egress_workspace:alias=door-workspace,ip=10.90.1.2', args)
                    self.assertIn('--network=sovereign_egress_browser:alias=door-browser,ip=10.90.2.2', args)
                    self.assertIn('--network=sovereign_egress_app:alias=door-app,ip=10.90.3.2', args)
                if name == 'sovereign':
                    self.assertIn('--network=sovereign_egress_app:alias=sovereign,ip=10.90.3.3', args)
                    self.assertIn('--add-host=door-app:10.90.3.2', args)
                    self.assertEqual(kwargs['variables']['NYX_EGRESS'], 'http://door-app:3128')
                if name in ('workspace', 'browser-vault'):
                    self.assertEqual(kwargs['variables']['NYX_NETAVARK_DNS'], '1')
                if name == 'workspace':
                    self.assertIn('--network=sovereign_egress_workspace:alias=workspace,ip=10.90.1.3', args)
                    self.assertIn('--add-host=door-workspace:10.90.1.2', args)
                    self.assertEqual(kwargs['variables']['NYX_NETAVARK_ROUTER'], '10.90.1.2')
                if name == 'browser-vault':
                    self.assertIn('--add-host=door-browser:10.90.2.2', args)
                    self.assertEqual(kwargs['variables']['NYX_NETAVARK_ROUTER'], '10.90.2.2')
            with self.assertRaises(SystemExit):
                pod.options('sovereign', services['sovereign'], {'NYX_SERVER_CARE_DOOR': '/var/run'})

    def test_caddy_inherits_only_three_tcp_listeners(self):
        cfg = pod.manifest(False)['services']['caddy']
        sockets, service = pod.web_units(1234, True, pod.options('caddy', cfg, {}) + [pod.image(cfg)])
        self.assertEqual([line for line in sockets.splitlines() if line.startswith('ListenStream=')],
                         ['ListenStream=80', 'ListenStream=443', 'ListenStream=127.0.0.1:3080'])
        self.assertIn('User=nyx-podman', service)
        self.assertLess(service.index('systemctl --user is-system-running --wait'), service.index('pin-bridges'))
        self.assertLess(service.index('pin-bridges'), service.index('ExecStart=/usr/bin/podman run'))
        self.assertNotIn('--publish', service)
        self.assertNotIn('--network=host', service)
        self.assertIn('Caddyfile.podman:', service)
        sockets, _ = pod.web_units(1234, False, [])
        self.assertEqual(sockets.count('ListenStream=127.0.0.1:'), 3)
        caddy = (VPS / 'Caddyfile.podman').read_text()
        for fd in (3, 4, 5):
            self.assertIn(f'bind fd/{fd}', caddy)
        self.assertIn('ask http://sovereign:3080/api/address/allowed', caddy)

    def test_legacy_netavark_bridge_pinning(self):
        mac1, mac2 = pod.bridge_mac('podman1'), pod.bridge_mac('podman2')
        self.assertNotEqual(mac1, mac2)
        self.assertRegex(mac2, r'^02:4e:79:[0-9a-f]{2}:[0-9a-f]{2}:[0-9a-f]{2}$')
        for version, expected in (('netavark 1.4.0', True), ('netavark 1.8.1', True),
                                  ('netavark 1.9.0', False), ('netavark 1.14.0', False)):
            pod._PIN_NEEDED = None
            with patch.object(pod, 'podman', return_value=SimpleNamespace(returncode=0, stdout=version)):
                self.assertEqual(pod.needs_bridge_pin(), expected)
        pod._PIN_NEEDED = None

        links = json.dumps([
            {'ifname': 'podman1', 'address': mac1},
            {'ifname': 'podman2', 'address': 'aa:bb:cc:dd:ee:ff'},
            {'ifname': '../bad', 'address': '00:11:22:33:44:55'},
        ])
        calls = []
        def fake_run(argv, **kwargs):
            calls.append(argv)
            return SimpleNamespace(returncode=0, stdout=links if argv[:2] == ['ip', '-j'] else '')
        with patch.object(subprocess, 'run', side_effect=fake_run):
            pod.pin_bridges_in_netns()
        self.assertEqual(calls, [
            ['ip', '-j', 'link', 'show', 'type', 'bridge'],
            ['ip', 'link', 'set', 'dev', 'podman2', 'address', mac2],
        ])

        account = SimpleNamespace(pw_uid=1234, pw_gid=2345, pw_dir='/var/lib/nyx-podman')
        with tempfile.TemporaryDirectory() as runtime, \
             patch.object(pod, 'needs_bridge_pin', return_value=True), \
             patch.object(pod, 'service_account', return_value=account), \
             patch.object(pod, 'Path', side_effect=lambda *p: Path(runtime, 'netns') if p == ('/run/user/1234/netns',) else Path(*p)), \
             patch.object(pod, 'podman') as run:
            # Missing rootless-netns must not spawn a new namespace.
            pod.pin_bridges()
            run.assert_not_called()
            netns = Path(runtime, 'netns')
            netns.mkdir()
            (netns / 'rootless-netns-abc').touch()
            pod.pin_bridges()
            run.assert_called_once()
            self.assertEqual(run.call_args.args[:4], ('unshare', '--rootless-netns', '/usr/bin/python3', '-I'))
            self.assertEqual(run.call_args.args[-1], '--pin-bridges-in-netns')

    def test_management_is_pinned_to_account(self):
        with patch.object(care, 'config', return_value=dict(runtime='podman', account=2020)):
            argv = care.engine_argv('inspect', 'sovereign-agent')
            self.assertEqual(argv[:3], ['/usr/sbin/runuser', '-u', 'nyx-podman'])
            self.assertIn('XDG_RUNTIME_DIR=/run/user/2020', argv)
            self.assertIn('PATH=' + care.PATH, argv)
            self.assertEqual(argv[-3:], ['/usr/bin/podman', 'inspect', 'sovereign-agent'])
        for account in (None, 0, -1, 'root'):
            with patch.object(care, 'config', return_value=dict(runtime='podman', account=account)):
                with self.assertRaises(care.Refused):
                    care.engine_argv('ps')

    def test_management_checks_both_mapped_uid_and_cgroup(self):
        app = 'e' * 64
        peer = SimpleNamespace(getsockopt=lambda *_: care.struct.pack('3i', 3456, 110000, 110000))
        settings = dict(runtime='podman', uid=110000, container='sovereign-agent')
        with patch.object(care, 'config', return_value=settings), \
             patch('builtins.open', mock_open(read_data=f'0::/user.slice/libpod-{app}.scope\n')), \
             patch.object(care, 'engine_read', return_value=(0, app)) as inspect:
            self.assertTrue(care.is_hers(peer))
            inspect.assert_called_once_with('inspect', '-f', '{{.ID}}', 'sovereign-agent')
            inspect.return_value = (0, 'a' * 64)
            self.assertFalse(care.is_hers(peer))
            settings['uid'] = 10001
            inspect.reset_mock()
            self.assertFalse(care.is_hers(peer))
            inspect.assert_not_called()

    def test_exec_without_tty_and_one_shot_password(self):
        with patch.object(pod, 'settings', return_value={}), patch.object(pod, 'ensure_networks'), \
             patch.object(pod, 'podman') as run, patch.dict('os.environ', NYX_BACKUP_PASSPHRASE='temporary-key'):
            pod.main(False, ['--progress', 'quiet', 'run', '--rm', '--no-deps', '-T', '-e', 'NYX_BACKUP_PASSPHRASE',
                             'sovereign', 'node', 'bin.js', 'restore'])
            args, kwargs = run.call_args
            self.assertEqual(args[-4:], ('localhost/nyx-runtime', 'node', 'bin.js', 'restore'))
            self.assertNotIn('temporary-key', str(args))
            self.assertEqual(kwargs['variables']['NYX_BACKUP_PASSPHRASE'], 'temporary-key')
            pod.main(False, ['exec', '-T', 'sovereign', 'node', 'bin.js', 'qr'])
            run.assert_called_with('exec', '-i', 'sovereign-agent', 'node', 'bin.js', 'qr')

    def test_docker_to_podman_migration_and_rollback(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            vps = root / 'deploy/vps'
            vps.mkdir(parents=True)
            for name in ('migrate-podman.sh', 'recovery.sh'):
                (vps / name).write_text((VPS / name).read_text())
            docker_vols = root / 'docker-vols'
            podman_vols = root / 'podman-vols'
            (docker_vols / 'sovereign_sovereign_data').mkdir(parents=True)
            (docker_vols / 'sovereign_sovereign_data/settings.json').write_text('{"domain":"nyx.example"}')
            (docker_vols / 'sovereign_browser_profile').mkdir(parents=True)
            (docker_vols / 'sovereign_browser_profile/cookie').write_text('kept')
            (docker_vols / 'unrelated_app').mkdir(parents=True)
            podman_vols.mkdir()
            env_file = vps / '.env'
            env_file.write_text('SOVEREIGN_DOMAIN=nyx.example\n')
            marker = root / 'migration-pending'
            log = root / 'actions.log'

            harness = f'''
set -euo pipefail
SCRIPT_DIR="{vps}"
COMPOSE_FILE="{vps}/docker-compose.yml"
ENV_FILE="{env_file}"
read_env() {{ sed -n "s|^$1=||p" "$ENV_FILE" | tail -n 1; }}
set_env() {{
  if grep -q "^$1=" "$ENV_FILE"; then sed -i "s|^$1=.*|$1=$2|" "$ENV_FILE"; else printf '%s=%s\\n' "$1" "$2" >>"$ENV_FILE"; fi
}}
egress_is_on() {{ return 1; }}
id() {{ echo 1234; }}
systemctl() {{ echo "systemctl $*" >> "{log}"; }}
docker() {{
  echo "docker $*" >> "{log}"
  case "$1" in
    info|pull) return 0 ;;
    image)
      if [ "$2" = inspect ]; then return 0; fi
      if [ "$2" = ls ]; then printf '%s\\n' sovereign-sovereign:latest unrelated:latest; return 0; fi
      ;;
    ps) echo sovereign-agent ;;
    inspect) echo "$SCRIPT_DIR" ;;
    stop|rm) return 0 ;;
    network)
      if [ "$2" = ls ]; then echo sovereign_sovereign_edge; return 0; fi
      ;;
    volume)
      if [ "$2" = ls ]; then ls -1 "{docker_vols}"; return 0; fi
      if [ "$2" = rm ]; then rm -rf "{docker_vols}/$3"; return 0; fi
      ;;
    run)
      local vol=""
      while [ "$#" -gt 0 ]; do
        if [ "$1" = -v ]; then vol="${{2%%:*}}"; shift 2; continue; fi
        if [ "$1" = tar ]; then tar -C "{docker_vols}/$vol" -cf - .; return 0; fi
        if [ "$1" = sh ]; then find "{docker_vols}/$vol" -type f | wc -l; return 0; fi
        shift
      done
      ;;
  esac
}}
nyx_rootless() {{
  if [ "$1" = touch ]; then touch "$2"; return 0; fi
  if [ "$1" = rm ]; then rm -f "$3"; return 0; fi
  shift # podman
  echo "podman $*" >> "{log}"
  case "$1" in
    image) return 0 ;;
    stop|rm) return 0 ;;
    volume)
      if [ "$2" = ls ]; then ls -1 "{podman_vols}"; return 0; fi
      if [ "$2" = create ]; then mkdir -p "{podman_vols}/$3"; return 0; fi
      if [ "$2" = rm ]; then shift 2; [ "$1" = -f ] && shift; rm -rf "{podman_vols}/$1"; return 0; fi
      ;;
    run)
      local vol=""
      while [ "$#" -gt 0 ]; do
        if [ "$1" = -v ]; then vol="${{2%%:*}}"; shift 2; continue; fi
        if [ "$1" = tar ]; then tar -C "{podman_vols}/$vol" -xpf -; return 0; fi
        if [ "$1" = sh ]; then find "{podman_vols}/$vol" -type f | wc -l; return 0; fi
        shift
      done
      ;;
  esac
}}
. "{vps}/migrate-podman.sh"
MIGRATE_MARKER="{marker}"
docker_local() {{ docker "$@"; }}
'''
            script = (VPS / 'migrate-podman.sh').read_text().replace('[ "$EUID" -eq 0 ]', 'true')
            (vps / 'migrate-podman.sh').write_text(script)

            # 1. Refuse to clobber a pre-existing non-migration Podman volume.
            (podman_vols / 'sovereign_sovereign_data').mkdir()
            refused = subprocess.run(['bash', '-c', harness + '\nmigrate_from_docker'], capture_output=True, text=True)
            self.assertNotEqual(refused.returncode, 0)
            self.assertIn('existing Podman data volume', refused.stderr)
            (podman_vols / 'sovereign_sovereign_data').rmdir()

            # 2. Successful migration copies persistent volumes and marks NYX_ENGINE=podman.
            ok = subprocess.run(['bash', '-c', harness + '\nmigrate_from_docker'], capture_output=True, text=True)
            self.assertEqual(ok.returncode, 0, ok.stderr)
            self.assertEqual((podman_vols / 'sovereign_sovereign_data/settings.json').read_text(), '{"domain":"nyx.example"}')
            self.assertEqual((podman_vols / 'sovereign_browser_profile/cookie').read_text(), 'kept')
            self.assertFalse((podman_vols / 'unrelated_app').exists())
            self.assertIn('NYX_ENGINE=podman', env_file.read_text())
            self.assertTrue(marker.exists())
            self.assertTrue((docker_vols / 'sovereign_sovereign_data').exists())

            # 3. Rollback removes migrated Podman volumes and switches .env back to docker, keeping Docker data intact.
            rb = subprocess.run(['bash', '-c', harness + '\nrollback_docker_migration'], capture_output=True, text=True)
            self.assertEqual(rb.returncode, 0, rb.stderr)
            self.assertFalse((podman_vols / 'sovereign_sovereign_data').exists())
            self.assertFalse(marker.exists())
            self.assertIn('NYX_ENGINE=docker', env_file.read_text())
            self.assertTrue((docker_vols / 'sovereign_sovereign_data/settings.json').exists())

            # 4. Re-migrate and run post-health cleanup: deletes only Nyx Docker volumes, leaves unrelated_app untouched.
            self.assertEqual(subprocess.run(['bash', '-c', harness + '\nmigrate_from_docker && cleanup_docker_migration'], capture_output=True, text=True).returncode, 0)
            self.assertFalse(marker.exists())
            self.assertFalse((docker_vols / 'sovereign_sovereign_data').exists())
            self.assertTrue((docker_vols / 'unrelated_app').exists())
            actions = log.read_text()
            self.assertIn('docker image rm sovereign-sovereign:latest', actions)
            self.assertNotIn('docker image rm unrelated:latest', actions)


if __name__ == '__main__':
    unittest.main()
