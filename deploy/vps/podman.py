"""Nyx's fixed VPS operations with the native, rootless Podman CLI.

Share the pinned images, network membership, volumes and security limits with
the legacy Compose deployment. No external compose provider or API socket.
Only systemd owns the public sockets. All Podman processes drop privileges
before exec, including builds, one-off setup jobs and volume operations.
"""
import ipaddress
import json
import os
from pathlib import Path
import pwd
import re
import subprocess
import sys
import tempfile
import time

import yaml

HERE = Path(__file__).resolve().parent
ACCOUNT = 'nyx-podman'
HOME = '/var/lib/nyx-podman'
PREFIX = 'sovereign_'
# Netavark on Podman 4 invokes iptables from /usr/sbin, including rootless networks.
PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'


class Loader(yaml.SafeLoader):
    pass


Loader.add_constructor('!override', Loader.construct_sequence)


def manifest(routed):
    def load(file):
        return yaml.load((HERE / file).read_text(), Loader=Loader)
    base = load('docker-compose.yml')
    if routed:
        extra = load('docker-compose.egress.yml')
        for name, changes in extra['services'].items():
            service = base['services'].setdefault(name, {})
            for key, value in changes.items():
                if key == 'volumes':
                    service.setdefault(key, []).extend(value)
                elif key == 'environment':
                    service.setdefault(key, {}).update(value)
                else:
                    service[key] = value
        base['networks'].update(extra['networks'])
    return base


def settings():
    # Never source .env in the host shell. Hand the original values to Podman
    # separately for the app only, exactly as in the template.
    result = {}
    for line in (HERE / '.env').read_text().splitlines():
        key, sep, value = line.strip().partition('=')
        if sep and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', key):
            if value[:1] in ('"', "'") and value.endswith(value[0]):
                value = value[1:-1]
            result[key] = value
    for key in ('NYX_SERVER_ADDRESSES', 'NYX_WORKSPACE_MEMORY', 'COMPOSE_PROFILES'):
        if key in os.environ:
            result[key] = os.environ[key]
    return result


def expand(text, env):
    # Evaluate only the parameter forms used by the checked-in manifests.
    # Never expand placeholders from a password or another user value.
    if text.startswith('${NYX_PUBLIC_URL:'):
        return env.get('NYX_PUBLIC_URL') or 'https://' + (env.get('SOVEREIGN_DOMAIN') or 'localhost')
    return re.sub(r'\$\{([A-Z_]+):-(.*?)\}', lambda m: env.get(m[1]) or m[2], text)


def podman(*args, capture=False, check=True, variables=None):
    account = pwd.getpwnam(ACCOUNT)
    if not account.pw_uid or not account.pw_gid or account.pw_dir != HOME:
        raise SystemExit('Expected a dedicated non-root Nyx account.')
    runtime = f'/run/user/{account.pw_uid}'
    env = dict(USER=ACCOUNT, LOGNAME=ACCOUNT, HOME=HOME, PATH=PATH,
               XDG_RUNTIME_DIR=runtime, DBUS_SESSION_BUS_ADDRESS='unix:path=' + runtime + '/bus')
    # No keys on the command line, in a build context, or in systemd units.
    with tempfile.NamedTemporaryFile(mode='w', dir='/run', prefix='nyx.') if variables else open(os.devnull, 'w') as file:
        if variables:
            for name, value in variables.items():
                if '\n' in value or '\r' in value:
                    raise SystemExit('Invalid multiline container environment value.')
                file.write(f'{name}={value}\n')
            file.flush()
            os.fchown(file.fileno(), 0, account.pw_gid)
            os.fchmod(file.fileno(), 0o640)
            args = (args[0], '--env-file', file.name, *args[1:])
        return subprocess.run(['/usr/bin/podman', *args], check=check, env=env, cwd=HOME,
                              user=account.pw_uid, group=account.pw_gid, extra_groups=[],
                              stdout=subprocess.PIPE if capture else None, text=capture)


def ensure_networks(config):
    for name, options in config['networks'].items():
        closed = bool((options or {}).get('internal'))
        network = PREFIX + name
        if podman('network', 'exists', network, check=False).returncode:
            podman('network', 'create', *(['--internal'] if closed else []), network, capture=True)
        facts = json.loads(podman('network', 'inspect', network, capture=True).stdout)[0]
        if facts['internal'] != closed or facts['driver'] != 'bridge' or not facts['dns_enabled']:
            raise SystemExit(f'Check {network} and aardvark-dns. Refusing to use a mismatched network.')


def image(service):
    if 'build' in service:
        return 'localhost/nyx-' + service['build']['target']
    base = 'docker.io/library/' if '/' not in service['image'] else 'docker.io/'
    # Older containers/image parsers reject a tag alongside a digest.
    return base + re.sub(r':[^/:@]+@sha256:', '@sha256:', service['image'])


def options(name, service, env):
    args = ['--security-opt=no-new-privileges', '--cap-drop=ALL']
    for cap in service.get('cap_add', []):
        args.append('--cap-add=' + cap)
    for option in service['security_opt']:
        if option.startswith('seccomp:'):
            args.append('--security-opt=seccomp=' + str(HERE / option.split(':')[1]))
    if service.get('init'):
        args.append('--init')
    if service.get('read_only'):
        args.append('--read-only')
    for mount in service.get('tmpfs', []):
        if name == 'sovereign' and mount.startswith('/run/nyx-claim:'):
            # Podman 4 and early 5 reject literal uid/gid on tmpfs. U takes the
            # runtime image's USER (10001:10001). Never apply U to a bind mount.
            if mount != '/run/nyx-claim:size=64k,uid=10001,gid=10001,mode=0700,noexec,nosuid,nodev':
                raise SystemExit('Unexpected claim mount options.')
            mount = mount.replace('uid=10001,gid=10001', 'U')
        args.extend(['--tmpfs', mount])
    for key, flag in [('mem_limit', '--memory'), ('pids_limit', '--pids-limit'), ('cpu_shares', '--cpu-shares'),
                      ('oom_score_adj', '--oom-score-adj'), ('shm_size', '--shm-size'), ('hostname', '--hostname')]:
        if key in service:
            args.extend([flag, expand(str(service[key]), env)])
    if service.get('network_mode') == 'none':
        args.append('--network=none')
    else:
        networks = service['networks']
        for network in networks:
            entry = networks[network] if isinstance(networks, dict) else None
            aliases = (entry or {}).get('aliases', [name])
            args.append('--network=' + PREFIX + network + ':alias=' + aliases[0])
    for mount in service['volumes']:
        path, target = expand(mount, env).split(':', 1)
        if path == './Caddyfile':
            path = str(HERE / 'Caddyfile.podman')
        elif path == './server-care/closed':
            path = str(HERE / path)
        elif path != '/var/lib/nyx-server-care/door':
            if not re.fullmatch(r'[a-z_]+', path):
                raise SystemExit('Unexpected volume source.')
            path = PREFIX + path
        args.extend(['--volume', path + ':' + target])
    return args


def web_units(uid, public, args):
    listen = '' if public else '127.0.0.1:'
    sockets = f"""[Unit]
Description=Nyx HTTP, HTTPS and local health check

[Socket]
ListenStream={listen}80
ListenStream={listen}443
ListenStream=127.0.0.1:3080
BindIPv6Only=both

[Install]
WantedBy=sockets.target
"""
    # LISTEN_FDS goes directly from systemd to Podman, then Caddy. No sysctl,
    # setcap, untrusted socket proxy or shared host networking.
    def quote(word):
        return '"' + word.replace('\\', '\\\\').replace('"', '\\"').replace('%', '%%').replace('$', '$$') + '"'
    service = f"""[Unit]
Description=Nyx Caddy (rootless)
Requires=nyx-web.socket user@{uid}.service
After=nyx-web.socket user@{uid}.service network-online.target
Wants=network-online.target

[Service]
User={ACCOUNT}
Group={ACCOUNT}
Environment=HOME={HOME} PATH={PATH} XDG_RUNTIME_DIR=/run/user/{uid} DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/{uid}/bus
# Let the user's restart units bring up the shared rootless network first.
# A socket-activated Caddy must not own the lifetime of the network helper.
# A degraded user manager can still have successfully restored the app.
ExecStartPre=-/usr/bin/systemctl --user is-system-running --wait
ExecStart=/usr/bin/podman run --replace --rm --name sovereign-caddy {' '.join(map(quote, args))}
ExecStop=-/usr/bin/podman stop --ignore sovereign-caddy
Restart=on-failure
RestartSec=3
"""
    return sockets, service


def start_web(service, env):
    args = options('caddy', service, env) + [image(service)]
    uid = pwd.getpwnam(ACCOUNT).pw_uid
    sockets, unit = web_units(uid, env.get('NYX_WEB_LISTEN') == '', args)
    system('stop', 'nyx-web.socket', 'nyx-web.service', required=False)
    for suffix, data in [('socket', sockets), ('service', unit)]:
        dest = Path('/etc/systemd/system/nyx-web.' + suffix)
        with tempfile.NamedTemporaryFile('w', dir=dest.parent, delete=False) as file:
            file.write(data)
            os.fchmod(file.fileno(), 0o644)
        os.replace(file.name, dest)
    system('daemon-reload')
    system('enable', '--now', 'nyx-web.socket')
    system('start', 'nyx-web.service')


def system(*args, required=True):
    subprocess.run(['/usr/bin/systemctl', '-q', *args], check=required)


def variables(name, service, env):
    values = env.copy() if name == 'sovereign' else {}
    for key, value in service['environment'].items():
        values[key] = expand(str(value), env)
    if name in ('browser-vault', 'workspace'):
        values['NYX_NETAVARK_DNS'] = '1'
    return values


def router_hosts(args, name, values, persistent):
    """Use stable addresses on the three private proxy networks.

    A manual restart or a host reboot must not change the address pinned in
    another container's /etc/hosts or workspace firewall. No DNS needed there.
    """
    for role, client in (('app', 'sovereign'), ('browser', 'browser-vault'), ('workspace', 'workspace')):
        if name not in ('egress', client):
            continue
        network = PREFIX + 'egress_' + role
        facts = json.loads(podman('network', 'inspect', network, capture=True).stdout)[0]
        if not facts['internal']:
            raise SystemExit('The proxy requires an isolated bridge.')
        subnet = facts['subnets'][0]
        zone = ipaddress.IPv4Network(subnet['subnet'])
        if not zone.is_private or zone.prefixlen > 29 or str(zone[1]) != subnet['gateway']:
            raise SystemExit('Unexpected private network addressing.')
        ip = str(zone[2])
        if name == 'egress':
            pos = args.index('--network=' + network + ':alias=door-' + role)
            args[pos] += ',ip=' + ip
        else:
            if persistent:
                # A client may start before the router after a reboot. Leave
                # the router address reserved even in that order.
                pos = args.index('--network=' + network + ':alias=' + name)
                args[pos] += ',ip=' + str(zone[3])
            if role != 'app':
                values['NYX_NETAVARK_ROUTER'] = ip
        args.append('--add-host=door-' + role + ':' + ip)


def run_service(name, service, env, once=None, command=None):
    args = options(name, service, env)
    values = variables(name, service, env)
    if once is not None:
        # A one-shot command must not advertise itself as the live service.
        args = [arg.partition(':alias=')[0] if arg.startswith('--network=') else arg for arg in args]
        args.extend(once)
    else:
        args.extend(['--name', service['container_name'], '--replace', '--restart=always', '--detach'])
        if 'healthcheck' in service:
            health = service['healthcheck']
            args.extend(['--health-cmd', json.dumps(health['test'][1:]), '--health-interval', health['interval'],
                         '--health-start-period', health['start_period'], '--health-timeout', health['timeout']])
    if name == 'egress' or 'NYX_EGRESS' in service['environment']:
        router_hosts(args, name, values, once is None)
    if once and '--restore-secret' in once:
        args.remove('--restore-secret')
        values['NYX_BACKUP_PASSPHRASE'] = os.environ.get('NYX_BACKUP_PASSPHRASE', '')
    if once is None:
        # Allow SQLite, Chromium and workspace processes to flush their
        # state before replacing a running container.
        podman('stop', '--ignore', service['container_name'], capture=True)
    podman('run', *args, image(service), *(command or []), variables=values, capture=once is None)


def wait_for(name, timeout):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if not podman('healthcheck', 'run', name, check=False, capture=True).returncode:
            return
        time.sleep(2)
    raise SystemExit(f'Health check failed for {name}. See nyx logs.')


def main(routed, args):
    config, env = manifest(routed), settings()
    services = config['services']
    profiles = env.get('COMPOSE_PROFILES', '').split(',')
    while args[0] in ('--profile', '--progress'):
        del args[:2]
    op = args.pop(0)
    if op in ('run', 'exec'):
        if op == 'run':
            ensure_networks(config)
        flags = ['-i']
        while args[0].startswith('-'):
            flag = args.pop(0)
            if flag in ('--rm', '--user'):
                flags.append(flag)
                if flag == '--user':
                    flags.append(args.pop(0))
            elif flag == '-e' and args.pop(0) == 'NYX_BACKUP_PASSPHRASE':
                flags.append('--restore-secret')
            elif flag not in ('-T', '--no-deps'):
                raise SystemExit('Unknown container option.')
        if sys.stdin.isatty() and sys.stdout.isatty() and '-T' not in sys.argv:
            flags.append('-t')
        name = args.pop(0)
        service = services[name]
        if op == 'exec':
            podman('exec', *flags, service['container_name'], *args)
        else:
            run_service(name, service, env, flags, args)
        return

    selected = [arg for arg in args if arg in services]
    active = selected or [name for name, s in services.items() if not s.get('profiles') or set(s['profiles']) & set(profiles)]
    containers = [services[name]['container_name'] for name in active]
    if op == 'build':
        ensure_networks(config)
        for name in active:
            service = services[name]
            if 'build' in service:
                podman('build', '--quiet', '--layers', '--target', service['build']['target'], '-f', str(HERE / 'Dockerfile'),
                       '-t', image(service), str(HERE.parent.parent), capture=True)
            elif podman('image', 'exists', image(service), check=False).returncode:
                podman('pull', '--quiet', image(service), capture=True)
    elif op == 'up':
        ensure_networks(config)
        for name in active:
            service = services[name]
            if name == 'caddy':
                if selected:
                    start_web(service, env)
                continue  # sovereignctl reloads the edge after the other services
            if name == 'egress' and not selected:
                continue  # always started and health checked first by egress_start
            run_service(name, service, env)
            if '--wait' in args:
                wait_for(service['container_name'], int(args[args.index('--wait-timeout')+1]))
    elif op == 'down':
        system('disable', '--now', 'nyx-web.socket')
        system('stop', 'nyx-web.service')
        names = [s['container_name'] for s in services.values()]
        podman('stop', '--ignore', *names)
        podman('rm', '--ignore', *names)
    elif op == 'rm':
        podman('stop', '--ignore', *containers)
        podman('rm', '--ignore', *containers)
    elif op == 'ps' and '--services' in args:
        running = podman('ps', '--filter', 'status=running', '--format', '{{.Names}}', capture=True).stdout.splitlines()
        for name in active:
            if services[name]['container_name'] in running:
                print(name)
    elif op == 'ps':
        podman('ps', *args)
    elif op == 'logs':
        podman('logs', '--tail=100', '-f', *[c for c in containers if not podman('container', 'exists', c, check=False).returncode])
    elif op in ('start', 'stop', 'restart', 'pause', 'unpause'):
        podman(op, *containers)
    else:
        raise SystemExit('Unsupported VPS operation.')


if __name__ == '__main__':
    try:
        main(sys.argv[1] == 'yes', sys.argv[2:])
    except subprocess.CalledProcessError as error:
        # Arguments may contain user data. The program's stderr is inherited.
        sys.exit(error.returncode)
