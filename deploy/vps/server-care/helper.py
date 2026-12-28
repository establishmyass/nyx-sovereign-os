#!/usr/bin/python3 -I
"""Optional, allowlisted host management for the Nyx app.

The helper runs as root and accepts requests over a Unix socket only from
the app UID and container cgroup. Reads are logged. Each change requires a
paired device to sign the exact server-generated description and a recent
timestamp. The signature is consumed once. The app itself still displays
the description, so a compromised app could misrepresent an approval.

Logs are /var/log/nyx-server-care.log and /var/log/nyx-server-care-looks.log.
This file uses the Python standard library only.
"""

import base64
import fcntl
import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timezone

STATE = '/var/lib/nyx-server-care'
LOG = '/var/log/nyx-server-care.log'
LOOKS_LOG = '/var/log/nyx-server-care-looks.log'
PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

# How a job of the system starts this program again.
SELF = [sys.executable, '-I', os.path.abspath(__file__)]

HER_UID = 10001
MAX_REQUEST = 16_384
MAX_TEXT = 3_600
MAX_PLANS = 20
PLAN_SECONDS = 86_400 + 600
CODE_SECONDS = 900
# How old a yes may be, with room for a clock that isn't quite right.
YES_SECONDS = 300
CODE_TRIES = 5
# Letters and digits that nobody mixes up. 16 of them can't be found by trying.
CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
P256_PREFIX = bytes.fromhex('3059301306072a8648ce3d020106082a8648ce3d030107034200')

# What she calls her own containers, and their names.
HERS = {'nyx': 'sovereign-agent', 'workspace': 'sovereign-workspace', 'browser': 'sovereign-browser-vault', 'desktop': 'sovereign-desktop', 'web': 'sovereign-caddy'}

# Services that decide who gets into the server, or that the server can't be without.
PROTECTED = re.compile(
    r'^(?:snap\.)?(ssh|autossh|sslh|dropbear|telnet|teleport|cockpit|webmin|ufw|nftables|iptables|ip6tables|netfilter|'
    r'firewalld|fail2ban|crowdsec|shorewall|csf|lfd|pve-|proxmox|libvirt|virt|lxc|lxd|incus|'
    r'systemd-|dbus|polkit|network|ifup|ifdown|netplan|wpa_supplicant|dhcp|connman|wicked|resolvconf|'
    r'cloud-|getty|serial-getty|console-getty|container-getty|user@|user-runtime-dir@|sssd|nscd|nslcd|winbind|pam|krb5|'
    r'tailscale|wg-quick|wireguard|openvpn|strongswan|zerotier|cloudflared|'
    r'netbird|nebula|frp|rathole|ngrok|stunnel|ipsec|charon|openconnect|ocserv|headscale|iscsi|open-iscsi|multipath|rc-local|'
    r'named|bind9|unbound|dnsmasq|pdns|'
    r'auditd|rsyslog|syslog|apparmor|selinux|'
    r'keepalived|corosync|pacemaker|docker|podman|containerd|emergency|rescue|reboot|poweroff|halt|kexec|initrd|plymouth|lvm|dm-|mdadm|cryptsetup|'
    r'qemu-guest|google-|gce-|walinuxagent|waagent|amazon-|hv-|open-vm|vmtoolsd|nyx-)', re.I)

PRIVATE = [
    (re.compile(r'\bAGE-SECRET-KEY-[\w-]+', re.I), '[hidden]'),
    (re.compile(r'(#claim=)[\w-]+', re.I), r'\1[hidden]'),
    (re.compile(r'-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?(-----END [A-Z0-9 ]*PRIVATE KEY-----|\Z)', re.S), '[hidden]'),
    (re.compile(r'\b(sk-[\w-]{16,}|gh[pousr]_\w{20,}|xox[baprs]-[\w-]{16,}|AKIA[0-9A-Z]{16}|\d{8,12}:[\w-]{30,}|eyJ[\w-]{10,3000}\.[\w-]{1,3000}\.[\w-]{1,1000}|github_pat_\w{20,200})'), '[hidden]'),
    (re.compile(r'(://)[^\s/@]{1,300}@'), r'\1[hidden]@'),
    (re.compile(r'\b((?:set-)?cookie["\']?\s*[:=]).{1,4000}', re.I), r'\1 [hidden]'),
    (re.compile(r'(/(?:reset|verify|confirm|activate|invite|magic|login|share)[\w-]{0,40}/)[\w.~-]{8,300}', re.I), r'\1[hidden]'),
    (re.compile(r'((?:pass(?:wd|word|phrase|code)?|pwd|secret[\w-]{0,30}|credentials?|token|api[_-]?key|access[_-]?key|private[_-]?key|authorization|otp)["\']?\s{0,5}[:=]\s{0,5}(?:bearer |basic )?)("[^"\n]{0,4000}"?|\'[^\'\n]{0,4000}\'?|[^\s"\']{1,4000})', re.I), r'\1[hidden]'),
    (re.compile(r'([?&](?:code|key|sig|signature|auth|session)=)[^\s&"\']{1,2000}', re.I), r'\1[hidden]'),
    (re.compile(r'(--?(?:pass(?:wd|word|phrase)?|pwd|secret|token|api-?key)\s{1,5})[^\s-]\S{0,300}', re.I), r'\1[hidden]'),
]


class Refused(Exception):
    """A no, in words that the owner can read."""


# ── Small tools ──────────────────────────────────────────────────────────────

def clean(text, limit=200):
    """One line of plain letters. Nothing from outside can break a line, turn it around or hide in it."""
    text = ''.join(c if c.isprintable() and c not in '\u2800\u3164\u115f\u1160\uffa0' else ' ' for c in str(text))
    text = ' '.join(text.split())
    return text if len(text) <= limit else text[:limit - 1] + '…'


def clean_lines(text, limit):
    # Cut first, so that a very long text costs little.
    text = '\n'.join(line[:4000] for line in text[-200_000:].splitlines())
    lines = [clean(line, 1000) for line in hide(re.sub(r'\x1b\[[0-9;?]{0,20}[A-Za-z]', '', text)).splitlines()]
    text = '\n'.join(line for line in lines if line)
    return text if len(text) <= limit else '…' + text[1 - limit:]


def hide(text):
    for pattern, instead in PRIVATE:
        text = pattern.sub(instead, text)
    return text


def environment(**more):
    return {'PATH': PATH, 'LC_ALL': 'C.UTF-8', 'HOME': '/root', 'DEBIAN_FRONTEND': 'noninteractive', **more}


def run(argv, seconds=30, **more):
    """Start a program without a shell, and give back its exit code and what it printed."""
    try:
        program = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                   env=environment(**more), cwd='/', start_new_session=True, umask=0o022)
    except FileNotFoundError:
        return 127, f'{argv[0]} is not installed.'
    with program:
        code = None
        # A program that takes too long gets the chance to tidy up, and so do those that it started.
        for sign, wait in ((None, seconds), (signal.SIGTERM, 30), (signal.SIGKILL, 10)):
            try:
                if sign is not None:
                    code = 124
                    os.killpg(program.pid, sign)
                out, _ = program.communicate(timeout=wait)
                break
            except ProcessLookupError:
                out = b''
            except subprocess.TimeoutExpired as late:
                out = late.stdout or b''
        return program.returncode if code is None else code, out.decode('utf-8', 'replace')


def outside(argv, seconds=120):
    """The same, but as a job of the system. This program itself may not write to the server or use the internet."""
    return run(['systemd-run', '--quiet', '--wait', '--pipe', '--collect', f'--property=RuntimeMaxSec={seconds}', '--property=MemoryMax=1G',
                f'--setenv=PATH={PATH}', '--setenv=LC_ALL=C.UTF-8', '--setenv=DEBIAN_FRONTEND=noninteractive', '--setenv=HOME=/root',
                '--', *argv], seconds + 15)


def read_json(name, instead):
    try:
        with open(os.path.join(STATE, name), encoding='utf-8') as file:
            return json.load(file)
    except (OSError, ValueError):
        return instead


def write_json(name, value):
    path = os.path.join(STATE, name)
    descriptor, new = tempfile.mkstemp(dir=os.path.dirname(path))
    try:
        with os.fdopen(descriptor, 'w', encoding='utf-8') as file:
            json.dump(value, file)
            file.flush()
            os.fsync(file.fileno())
        os.replace(new, path)
    except OSError:
        # A full disk, for example. Leave nothing behind.
        os.unlink(new)
        raise


def saved(folder):
    """The names of the steps in a folder, newest first. Files that another thread is writing or taking away don't count."""
    found = []
    for entry in os.scandir(os.path.join(STATE, folder)):
        if re.fullmatch(r'[0-9a-f]{32}\.json', entry.name):
            try:
                found.append((entry.stat().st_mtime, entry.name[:-5]))
            except FileNotFoundError:
                pass
    return [name for _, name in sorted(found, reverse=True)]


def forget(folder, names):
    for name in names:
        try:
            os.unlink(os.path.join(STATE, folder, f'{name}.json'))
        except FileNotFoundError:
            pass


LOG_LOCK = threading.Lock()


def log(words, place=None):
    place = place or LOG
    line = f'{datetime.now(timezone.utc):%Y-%m-%d %H:%M:%S} UTC  {clean(hide(words), 600)}\n'
    with LOG_LOCK:
        try:
            if os.path.getsize(place) > 5_000_000:
                for number in (3, 2, 1, 0):
                    old = f'{place}.{number}' if number else place
                    if os.path.exists(old):
                        os.replace(old, f'{place}.{number + 1}')
        except OSError:
            pass
        try:
            descriptor = os.open(place, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o600)
            try:
                os.write(descriptor, line.encode())
            finally:
                os.close(descriptor)
        except OSError as problem:
            # With a full disk, cleaning it up must still work. The system's own log gets the line then.
            print(f'{line.strip()} (not in the log: {problem})', file=sys.stderr, flush=True)


LAST_LOGGED = {}


def log_once(kind, words):
    """What a program could do a thousand times a minute, so that it can't push the rest out of the log."""
    if time.monotonic() - LAST_LOGGED.get(kind, -60) >= 60:
        LAST_LOGGED[kind] = time.monotonic()
        log(words)


LOOKED = {'minute': 0, 'lines': 0}


def log_look(words):
    """Looks have a file of their own, so that many of them can't push a change out of sight."""
    with LOOKED_LOCK:
        minute = int(time.monotonic() / 60)
        if LOOKED['minute'] != minute:
            LOOKED.update(minute=minute, lines=0)
        LOOKED['lines'] += 1
        if LOOKED['lines'] < 60:
            log(words, LOOKS_LOG)
        elif LOOKED['lines'] == 60:
            log('And more looks in this minute.', LOOKS_LOG)


LOOKED_LOCK = threading.Lock()


def size(amount):
    for unit in ('B', 'KB', 'MB'):
        if amount < 1000:
            return f'{amount:.0f} {unit}'
        amount /= 1000
    return f'{amount:.1f} GB'


def folder_size(folder):
    total = 0
    for place, _, files in os.walk(folder):
        for name in files:
            try:
                total += os.lstat(os.path.join(place, name)).st_size
            except OSError:
                pass
    return total


def ago(moment):
    minutes = max(0, int((time.time() - moment) / 60))
    if minutes < 120:
        return f'{minutes} minutes ago'
    return f'{minutes // 60} hours ago' if minutes < 2880 else f'{minutes // 1440} days ago'


def host_name():
    return clean(socket.gethostname(), 60)


def config():
    return read_json('config.json', {})


def home():
    """The installer records the source path. The app cannot change it."""
    folder = config().get('dir', '')
    if not os.path.isfile(os.path.join(folder, 'deploy/vps/sovereignctl')):
        raise Refused('The installation directory is unavailable.')
    return folder


# ── Looking ──────────────────────────────────────────────────────────────────

def memory():
    found = {}
    with open('/proc/meminfo', encoding='ascii') as file:
        for line in file:
            name, _, value = line.partition(':')
            found[name] = int(value.split()[0]) * 1024
    return found


def disks():
    seen, result = set(), []
    with open('/proc/mounts', encoding='utf-8') as file:
        for line in file:
            device, place, kind = line.split()[:3]
            if (kind not in ('ext4', 'ext3', 'xfs', 'btrfs', 'zfs', 'f2fs', 'vfat') and place != '/') or not os.path.isdir(place):
                continue
            try:
                facts = os.statvfs(place)
            except OSError:
                continue
            key = (device, facts.f_blocks)
            if facts.f_blocks == 0 or key in seen:
                continue
            seen.add(key)
            total = facts.f_blocks * facts.f_frsize
            used = total - facts.f_bfree * facts.f_frsize
            result.append({'place': clean(place, 80), 'size': size(total), 'free': size(facts.f_bavail * facts.f_frsize), 'used': f'{100 * used / total:.0f}%'})
    return result[:8]


def os_name():
    try:
        with open('/etc/os-release', encoding='utf-8') as file:
            return clean(re.search(r'^PRETTY_NAME="?([^"\n]+)', file.read(), re.M).group(1), 80)
    except (OSError, AttributeError):
        return 'unknown'


def needs_restart():
    return os.path.exists('/run/reboot-required') or os.path.exists('/var/run/reboot-required')


def planned_restart():
    """When the server restarts by itself, if the owner said yes to that."""
    _, state = run(['systemctl', 'is-active', 'nyx-care-reboot.timer', 'nyx-care-reboot.service'])
    return read_json('reboot.json', {}).get('when', '') if {'active', 'activating'} & set(state.split()) else ''


def services():
    _, out = run(['systemctl', 'list-units', '--type=service', '--all', '--no-legend', '--plain', '--no-pager'])
    running, failed = [], []
    for line in out.splitlines():
        part = line.split(None, 4)
        if len(part) < 4 or not part[0].endswith('.service'):
            continue
        name = clean(part[0][:-8], 80)
        if part[2] == 'failed':
            failed.append(name)
        elif part[3] == 'running':
            running.append(name)
    return {'running': running[:150], 'failed': failed[:50]}


def engine_argv(*args):
    """Only fixed host-side commands. No API socket in any container."""
    cfg = config()
    if cfg.get('runtime', 'docker') == 'docker':
        return ['docker', *args]
    uid = cfg.get('account')
    if cfg.get('runtime') != 'podman' or not isinstance(uid, int) or uid <= 0:
        raise Refused('Unknown container engine.')
    runtime = f'/run/user/{uid}'
    return ['/usr/sbin/runuser', '-u', 'nyx-podman', '--', '/usr/bin/env', '-i',
            'HOME=/var/lib/nyx-podman', 'USER=nyx-podman', 'LOGNAME=nyx-podman', 'PATH=/usr/local/bin:/usr/bin:/bin',
            f'XDG_RUNTIME_DIR={runtime}', f'DBUS_SESSION_BUS_ADDRESS=unix:path={runtime}/bus',
            '/usr/bin/podman', *args]


def engine_read(*args):
    argv = engine_argv(*args)
    # The read-only service itself may not create namespaces or write to
    # container storage. Run the fixed Podman query as the runtime account.
    return run(argv) if argv[0] == 'docker' else outside(argv, 30)


def containers():
    code, out = engine_read('ps', '-a', '--format', '{{.Names}}\t{{.Image}}\t{{.State}}\t{{.Status}}')
    if code != 0:
        raise Refused('The container engine is unavailable. Check nyx doctor and nyx status.')
    _, usage = engine_read('stats', '--no-stream', '--format', '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}')
    used = dict(line.split('\t', 1) for line in usage.splitlines() if '\t' in line)
    result = []
    for line in out.splitlines():
        part = line.split('\t')
        if len(part) != 4:
            continue
        cpu, _, held = used.get(part[0], '').partition('\t')
        own = next((short for short, name in HERS.items() if name == part[0]), '')
        result.append({'name': clean(part[0], 80), 'image': clean(part[1], 100), 'state': clean(part[2], 30), 'since': clean(part[3], 60),
                       **({'cpu': clean(cpu, 12), 'memory': clean(held.split('/')[0], 20)} if held else {}), **({'hers': own} if own else {})})
    return result[:60]


def last_backup():
    folder = os.path.join(home(), 'deploy/vps/backups')
    try:
        files = [entry for entry in os.scandir(folder) if entry.is_file(follow_symlinks=False) and entry.name.endswith(('.tar.gz', '.tar.gz.age'))]
    except OSError:
        files = []
    if not files:
        return {'count': 0}
    newest = max(files, key=lambda entry: entry.stat().st_mtime)
    return {'count': len(files), 'newest': ago(newest.stat().st_mtime), 'size': size(sum(entry.stat().st_size for entry in files))}


UPDATES_LOCK = threading.Lock()


def refresh_lists():
    """Ask where the packages come from what is new, at most every three hours."""
    with UPDATES_LOCK:
        last = read_json('lists.json', {})
        if time.time() - last.get('at', 0) < 10_800:
            return
        if time.time() - last.get('tried', 0) < 300:
            raise Refused('The list of updates couldn\'t be fetched a moment ago. Try again in five minutes.')
        write_json('lists.json', {'tried': time.time()})
        code, out = outside(['apt-get', '-q', '-o', 'DPkg::Lock::Timeout=60', '-o', 'APT::Update::Error-Mode=any', 'update'], 150)
        if code != 0:
            last = [line for line in out.splitlines() if line.startswith(('E:', 'W:'))]
            raise Refused(f'The list of updates can\'t be fetched right now. {clean(hide(last[-1] if last else ""), 200)}')
        write_json('lists.json', {'at': time.time()})


UPGRADE = ['--with-new-pkgs', 'upgrade']


def waiting_updates():
    """What an update would bring, as apt itself says. It never removes a package."""
    code, out = run(['apt-get', '-s', '-q', *UPGRADE], 90)
    if code != 0:
        raise Refused(f'apt has a problem that needs you on the server. {clean(out.splitlines()[-1] if out else "", 200)}')
    found = []
    for line in out.splitlines():
        if line.startswith('Remv '):
            raise Refused('This update would remove packages, so it needs you on the server.')
        match = re.match(r'Inst (\S+) (?:\[([^\]]+)\] )?\((\S+) (.*)\)', line)
        if match:
            name, old, new, source = match.groups()
            found.append({'name': clean(name, 80), 'from': clean(old or '', 60), 'to': clean(new, 60), 'security': 'security' in source.lower()})
    return sorted(found, key=lambda item: (not item['security'], item['name']))


def look_overview(_):
    held, load = memory(), os.getloadavg()
    with open('/proc/uptime', encoding='ascii') as file:
        up = float(file.read().split()[0])
    state = services()
    try:
        updates = len(waiting_updates())
    except Refused as problem:
        updates = str(problem)
    return {
        'server': host_name(), 'system': os_name(), 'kernel': clean(os.uname().release, 60),
        'runningFor': f'{int(up // 86400)} days, {int(up % 86400 // 3600)} hours',
        'load': [round(value, 2) for value in load], 'processors': os.cpu_count(),
        'memory': {'size': size(held['MemTotal']), 'free': size(held['MemAvailable']), 'swapUsed': size(held.get('SwapTotal', 0) - held.get('SwapFree', 0))},
        'disks': disks(), 'updatesWaiting': updates, 'needsRestart': needs_restart(), 'plannedRestart': planned_restart(),
        'failedServices': state['failed'], 'containers': [{key: item[key] for key in ('name', 'state', 'since')} for item in containers()],
        'backupsOnServer': last_backup(),
    }


def look_updates(_):
    refresh_lists()
    found = waiting_updates()
    return {'count': len(found), 'security': sum(item['security'] for item in found), 'updates': found[:150], 'needsRestart': needs_restart()}


def look_disk(_):
    _, journal = run(['journalctl', '--disk-usage'])
    _, docker = engine_read('system', 'df', '--format', '{{.Type}}: {{.Size}}, of that not in use {{.Reclaimable}}')
    used = re.search(r'take up ([\d.]+\s?\w+)', journal)
    return {'disks': disks(), 'packagesKept': size(folder_size('/var/cache/apt/archives')), 'systemLogs': used.group(1) if used else 'unknown',
            config().get('runtime', 'docker'): [clean(line, 120) for line in docker.splitlines()][:6], 'backupsOnServer': last_backup()}


def look_services(_):
    return services()


def look_containers(_):
    return {'containers': containers()}


def look_logs(request):
    lines = request.get('lines', 60)
    if not isinstance(lines, int) or isinstance(lines, bool) or not 1 <= lines <= 200:
        raise Refused('Between 1 and 200 lines.')
    name = request.get('name', '')
    if name in HERS:
        code, out = engine_read('logs', '--timestamps', '--tail', str(lines), HERS[name])
    else:
        facts = service(name)
        unit = facts['Id']
        if any(PROTECTED.match(known) for known in [unit, *facts.get('Names', '').split()]):
            raise Refused('Raw logs of protected services are private. Use sign_ins for SSH activity.')
        code, out = run(['journalctl', '--no-pager', '--no-hostname', '-o', 'short-iso', '-n', str(lines), '-u', unit])
    if code != 0:
        raise Refused(f'There is no log of {clean(name, 80)}.')
    return {'name': clean(name, 80), 'log': clean_lines(out, 24_000)}


def look_firewall(_):
    code, out = outside(['bash', os.path.join(home(), 'deploy/vps/sovereignctl'), 'firewall'], 60)
    return {'isGuarded': code == 0, 'says': clean_lines(out, 8000)}


def look_sign_ins(_):
    """Who got in with SSH in the last week, and how many tried. Names that strangers typed stay out."""
    read = ['journalctl', '--no-pager', '-q', '--since', '-7d', '-o', 'json', '--output-fields=MESSAGE', '-t', 'sshd', '-t', 'sshd-session']
    code, out = run([*read, '-n', '50000'], 60)
    if code != 0:
        raise Refused('The log of SSH can\'t be read.')
    was_cut = out.count('\n') >= 50_000
    if was_cut:
        # Many tries can't push somebody who got in out of this list.
        out += run([*read, '-n', '500', '-g', '^Accepted '], 60)[1]
    entered, tries, sources, seen = [], 0, {}, set()
    for line in out.splitlines():
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        message = entry.get('MESSAGE')
        if not isinstance(message, str):
            continue
        good = re.match(r'Accepted ([\w/-]{1,40}) for ([\w.@-]{1,64}) from (\S{1,60}) port \d+', message)
        if good:
            entry_key = (entry['__REALTIME_TIMESTAMP'], message)
            if entry_key in seen:
                continue
            seen.add(entry_key)
            entered.append({'user': good.group(2), 'from': address(good.group(3)), 'with': good.group(1),
                            'at': f'{datetime.fromtimestamp(int(entry["__REALTIME_TIMESTAMP"]) / 1e6, timezone.utc):%Y-%m-%d %H:%M} UTC'})
        elif re.match(r'(Failed \w+ for|Invalid user|Connection closed by (authenticating|invalid) user)', message):
            tries += 1
            # The last one is SSH's own. A name that somebody typed could hold another one before it.
            place = re.findall(r' (?:from )?([0-9a-fA-F.:]{3,45}) port \d+', message)
            if place and address(place[-1]):
                sources[address(place[-1])] = sources.get(address(place[-1]), 0) + 1
    most = sorted(sources.items(), key=lambda item: -item[1])[:5]
    entered.sort(key=lambda item: item['at'])
    return {'days': 7, 'signedIn': entered[-40:], 'triesAreOnlyTheNewest': was_cut, 'failedTries': tries, 'mostTriesFrom': [{'from': place, 'tries': count} for place, count in most]}


def address(text):
    try:
        return str(ipaddress.ip_address(text.split('%')[0]))
    except ValueError:
        return ''


def look_changes(_):
    return {'changes': [show_job(name) for name in jobs()[:15]], 'plannedRestart': planned_restart()}


LOOKS = {
    'overview': look_overview, 'updates': look_updates, 'disk': look_disk, 'services': look_services, 'containers': look_containers,
    'logs': look_logs, 'firewall': look_firewall, 'sign_ins': look_sign_ins, 'changes': look_changes,
}


# ── What may be changed ──────────────────────────────────────────────────────

def service(name):
    """What systemd knows about a service, under all of its names."""
    if not isinstance(name, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9@_.:-]{0,120}', name):
        raise Refused('Say the name of a service, such as nginx.')
    unit = name if name.endswith('.service') else f'{name}.service'
    _, out = run(['systemctl', 'show', '--no-pager', '-p', 'Id,Names,LoadState,ActiveState,SubState,Type,Description,RefuseManualStop,RefuseManualStart', '--', unit])
    facts = dict(line.split('=', 1) for line in out.splitlines() if '=' in line)
    if facts.get('LoadState') != 'loaded':
        raise Refused(f'This server has no service {clean(name, 80)}.')
    return facts


def check_service(name):
    facts = service(name)
    for known in [facts['Id'], *facts.get('Names', '').split()]:
        if PROTECTED.match(known):
            raise Refused(f'{clean(known, 80)} decides who gets into this server, or the server can\'t be without it. Nyx may not touch it. You can do it yourself with SSH.')
    if facts.get('RefuseManualStop') == 'yes' or facts.get('RefuseManualStart') == 'yes' or facts.get('Type') == 'oneshot':
        raise Refused(f'{clean(facts["Id"], 80)} is no program that keeps running, so there is nothing to restart.')
    if facts.get('ActiveState') not in ('active', 'failed', 'activating', 'reloading'):
        raise Refused(f'{clean(facts["Id"], 80)} doesn\'t run now, and only active services may be restarted.')
    along = restarts_along(facts['Id'])
    if any(PROTECTED.match(unit) or not unit.endswith(('.service', '.socket', '.timer', '.path')) for unit in along):
        raise Refused(f'{clean(facts["Id"], 80)} would take a part of the server with it that decides who gets in, or that it needs to run.')
    return facts, along


def restarts_along(unit):
    """Everything that stops when this one does, and what stops with that, to the end."""
    known, waiting = set(), [unit]
    while waiting:
        _, out = run(['systemctl', 'show', '--no-pager', '-p', 'RequiredBy,BoundBy,ConsistsOf,PropagatesStopTo', '--', waiting.pop()])
        for name in ' '.join(re.findall(r'^(?:RequiredBy|BoundBy|ConsistsOf|PropagatesStopTo)=(.*)$', out, re.M)).split():
            if name not in known and name != unit:
                known.add(name)
                waiting.append(name)
        if len(known) > 40:
            raise Refused('Too much of the server depends on this one.')
    return sorted(known)


def only(args, *names):
    more = set(args) - set(names)
    if more:
        raise Refused(f'This action takes no {clean(sorted(more)[0], 40)}.')


def plan_updates(args):
    only(args)
    refresh_lists()
    found = waiting_updates()
    if not found:
        raise Refused('Everything is up to date.')
    secure = sum(item['security'] for item in found)
    lines = [f'- {item["name"]} {item["from"]} → {item["to"]}{", security" if item["security"] else ""}' if item['from'] else f'- {item["name"]} {item["to"]}, new because another one needs it' for item in found]
    shown, room = [], 2400
    for line in lines:
        if len(line) + 1 > room:
            break
        shown.append(line)
        room -= len(line) + 1
    if len(shown) < len(lines):
        shown.append(f'and {len(lines) - len(shown)} more. All of them are on the list that apt shows on the server.')
    notes = ['They come from the sources that this server already uses. Nothing is removed, and settings that were changed by hand stay.']
    names = {item['name'] for item in found}
    if names & {'docker-ce', 'docker.io', 'containerd.io', 'containerd'}:
        notes.append('Docker is among them, so all containers restart, and Nyx is away for a moment.')
    if names & {'podman', 'crun', 'aardvark-dns', 'netavark', 'passt'}:
        notes.append('This updates the container runtime or networking. Running tasks may be interrupted.')
    if any(name.startswith('openssh-server') for name in names):
        notes.append('SSH is among them. It keeps its port and its keys.')
    if any(name.startswith('linux-image') for name in names):
        notes.append('The new kernel counts after the next restart of the server.')
    title = f'Install {len(found)} update{"" if len(found) == 1 else "s"}' + (f', {secure} of them for security' if secure else '')
    return title, [*shown, '', *notes], {'updates': [[item['name'], item['to']] for item in found]}


def plan_service(args):
    only(args, 'name')
    facts, along = check_service(args.get('name'))
    name = clean(facts['Id'], 80)
    lines = [clean(facts.get('Description', ''), 120), 'It is away for a moment, and so is what depends on it.']
    if along:
        lines.append(f'This restarts with it: {clean(", ".join(along), 400)}.')
    return f'Restart the service {name}', lines, {'unit': facts['Id']}


def plan_container(args):
    only(args, 'name')
    name = args.get('name')
    if name not in HERS:
        raise Refused(f'Nyx can restart only these containers: {", ".join(HERS)}.')
    about = {'nyx': 'Nyx may be offline for a minute. This chat will resume.', 'workspace': 'Running programs will stop. Files stay in the workspace.', 'browser': 'Open browser tabs will close.',
             'desktop': 'Open desktop applications will close. Anything that isn\'t saved there is lost.',
             'web': 'The web interface will be offline briefly.'}
    return f'Restart {HERS[name]}', [about[name]], {'container': HERS[name]}


def plan_clean(args):
    only(args)
    return 'Clean up the disk', [
        f'- Downloaded packages that are installed already: {size(folder_size("/var/cache/apt/archives"))}',
        '- System logs that are older than 30 days',
        '- Unused, untagged container images',
        *(['- Docker build cache older than a week'] if config().get('runtime', 'docker') == 'docker' else []),
        '', 'No data, no backup, no program and no volume is deleted.'], {}


def git(folder, *words):
    return ['git', '-c', f'safe.directory={folder}', '-C', folder, *words]


FETCH_LOCK = threading.Lock()


def newest_version(folder):
    branch = config().get('branch', 'main')
    with FETCH_LOCK:
        if time.time() - read_json('fetched.json', {}).get('at', 0) < 20:
            time.sleep(10)
        write_json('fetched.json', {'at': time.time()})
        code, out = outside(git(folder, 'fetch', '-q', 'origin', branch), 120)
    if code != 0:
        raise Refused(f'The source code can\'t be fetched right now. {clean(hide(out), 200)}')
    _, now = run(git(folder, 'rev-parse', 'HEAD'))
    _, new = run(git(folder, 'rev-parse', 'FETCH_HEAD'))
    if not re.fullmatch(r'[0-9a-f]{40}', now.strip()) or not re.fullmatch(r'[0-9a-f]{40}', new.strip()):
        raise Refused('The source code can\'t be read.')
    return now.strip(), new.strip()


def plan_nyx(args):
    only(args)
    folder = home()
    now, new = newest_version(folder)
    # Her code is there already when the building failed. Then the same version gets another try.
    was_cut_off = read_json('update.json', {}).get('to') == new
    if now == new and not was_cut_off:
        raise Refused('Nyx is up to date.')
    if run(git(folder, 'merge-base', '--is-ancestor', now, new))[0] != 0:
        raise Refused('The local checkout was changed by hand, so this update needs you: nyx update')
    if run(git(folder, 'status', '--porcelain', '--untracked-files=no'))[1].strip():
        raise Refused('Nyx files were changed by hand on this server, so this update needs you: nyx update')
    if os.statvfs(folder).f_bavail * os.statvfs(folder).f_frsize < 3_000_000_000:
        raise Refused('Less than 3 GB of the disk are free. Clean it up first.')
    _, origin = run(git(folder, 'remote', 'get-url', 'origin'))
    _, titles = run(git(folder, 'log', '--no-merges', '--format=%s', '-n', '10', f'{now}..{new}'))
    titles = titles.splitlines()
    more = int('0' + run(git(folder, 'rev-list', '--count', '--no-merges', f'{now}..{new}'))[1].strip()) - len(titles)
    if was_cut_off and now == new:
        return 'Update Nyx once more', [f'The update to {new[:10]} didn\'t come to its end last time. This builds and starts it again, after a backup.'], {'from': now, 'to': new}
    return 'Update Nyx', [
        f'From {now[:10]} to {new[:10]}, from {clean(hide(origin), 120)}, {clean(config().get("branch", "main"), 60)}:', *[f'- {clean(hide(title), 110)}' for title in titles],
        *([f'and {more} more changes'] if more > 0 else []),
        '', 'A backup runs first. The update takes a few minutes, including a brief restart. Memory, chats and settings are preserved. The management service will also update.'], {'from': now, 'to': new}


def plan_backup(args):
    only(args)
    folder = home()
    free = os.statvfs(folder).f_bavail * os.statvfs(folder).f_frsize
    if free < 1_500_000_000:
        raise Refused(f'Only {size(free)} of the disk are free. Clean it up first.')
    return 'Make a backup of Nyx on the server', ['Memory, chats, keys and settings are encrypted in deploy/vps/backups. Keep the recovery key in /root/.config/nyx/server.agekey separately. Nyx pauses briefly.'], {}


def check_restart():
    """A server that doesn't let the owner in after a restart is worse than one that waits for it."""
    _, broken = run(['dpkg', '--audit'])
    if broken.strip():
        raise Refused('Some packages are only half installed, so a restart is risky. Look at "dpkg --audit" on the server first.')
    for unit in ('ssh.socket', 'ssh.service', 'sshd.service', 'sshd.socket', 'dropbear.service'):
        if run(['systemctl', 'is-enabled', unit])[1].strip() in ('enabled', 'enabled-runtime', 'alias', 'static'):
            return
    raise Refused('SSH doesn\'t start by itself on this server, so a restart could lock you out.')


def show_time(moment, zone):
    """In the owner's time zone, so that they can check it."""
    try:
        from zoneinfo import ZoneInfo
        if not isinstance(zone, str) or not re.fullmatch(r'[A-Za-z][\w+/-]{0,60}', zone):
            raise ValueError(zone)
        there = datetime.fromtimestamp(moment, ZoneInfo(zone))
    except Exception:  # pylint: disable=broad-except
        zone, there = 'UTC', datetime.fromtimestamp(moment, timezone.utc)
    return f'{there:%A, %d %B %Y, %H:%M} ({zone})'


def plan_restart(args):
    only(args, 'at', 'zone')
    check_restart()
    at = args.get('at')
    earlier = planned_restart()
    lines = ['Everything on it is away for a minute or two. Nyx and the services that start by themselves come back.']
    if earlier:
        lines.append(f'This takes the place of the restart that is planned for {earlier}.')
    if at is None:
        return 'Restart the server now', ['It starts about 10 seconds after your yes.', *lines], {}
    if not isinstance(at, int) or isinstance(at, bool) or not time.time() - 60 < at < time.time() + 7 * 86_400:
        raise Refused('Choose a time within the next 7 days.')
    when = show_time(at, args.get('zone'))
    return f'Restart the server on {when}', lines, {'at': at, 'when': when}


def plan_no_restart(args):
    only(args)
    when = planned_restart()
    if not when:
        raise Refused('No restart is planned.')
    return f'Call off the restart on {when}', ['The server goes on running.'], {'when': when}


PLANS = {
    'install_updates': plan_updates, 'restart_service': plan_service, 'restart_container': plan_container, 'clean_disk': plan_clean,
    'update_nyx': plan_nyx, 'backup': plan_backup, 'restart_server': plan_restart, 'cancel_restart': plan_no_restart,
}


def make_plan(action, args):
    if action not in PLANS:
        raise Refused(f'Available actions: {", ".join(PLANS)}.')
    if not isinstance(args, dict):
        raise Refused('That can\'t be read.')
    title, lines, facts = PLANS[action](args)
    name = secrets.token_hex(16)
    body = '\n'.join(lines).strip('\n')
    text = f'{title}\n\n{body}\n\nOn {host_name()}, number {name}'
    if len(text) > MAX_TEXT:
        raise Refused('That is too much for one step.')
    forget('plans', saved('plans')[MAX_PLANS - 1:])
    write_json(f'plans/{name}.json', {'id': name, 'action': action, 'title': title, 'text': text, 'facts': facts, 'made': time.time()})
    return {'id': name, 'text': text}


# ── The owner's yes ──────────────────────────────────────────────────────────

def pem(key):
    return '-----BEGIN PUBLIC KEY-----\n' + '\n'.join(re.findall('.{1,64}', base64.b64encode(key).decode())) + '\n-----END PUBLIC KEY-----\n'


def is_signed(key, message, signature):
    """Whether this key signed this text: ECDSA with P-256 and SHA-256, checked by OpenSSL."""
    if len(signature) != 64:
        return False
    parts = b''
    for number in (signature[:32], signature[32:]):
        number = number.lstrip(b'\0')
        if not number:
            return False
        if number[0] & 0x80:
            number = b'\0' + number
        parts += b'\x02' + bytes([len(number)]) + number
    # In memory, so that a full disk doesn't stand in the way of cleaning it up.
    with tempfile.TemporaryDirectory(dir='/dev/shm' if os.path.isdir('/dev/shm') else None) as folder:
        for name, content in (('key', pem(key).encode()), ('signature', b'\x30' + bytes([len(parts)]) + parts), ('text', message)):
            with open(os.path.join(folder, name), 'wb') as file:
                file.write(content)
        code, out = run(['openssl', 'dgst', '-sha256', '-verify', f'{folder}/key', '-signature', f'{folder}/signature', f'{folder}/text'])
    return code == 0 and out.strip() == 'Verified OK'


def decode(value, limit):
    if not isinstance(value, str) or len(value) > limit:
        raise Refused('That can\'t be read.')
    try:
        return base64.b64decode(value, validate=True)
    except ValueError:
        raise Refused('That can\'t be read.') from None


@contextmanager
def devices_lock():
    # Both the socket server and separate administrative commands change these files.
    with open(os.path.join(STATE, 'devices.lock'), 'a', encoding='ascii') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def new_code():
    code = ''.join(secrets.choice(CODE_LETTERS) for _ in range(16))
    with devices_lock():
        write_json('code.json', {'code': code, 'until': time.time() + CODE_SECONDS, 'tries': CODE_TRIES})
    return '-'.join(re.findall('....', code))


def open_code():
    code = read_json('code.json', {})
    return code if code.get('tries', 0) > 0 and time.time() < code.get('until', 0) else None


def pair(request):
    """Connect a device. It proves that the owner typed the code there, without telling the code to anybody in between."""
    name = clean(request.get('name', ''), 40) or 'A device'
    key = decode(request.get('key'), 200)
    proof = decode(request.get('proof'), 100)
    if len(key) != 91 or not key.startswith(P256_PREFIX):
        raise Refused('That can\'t be read.')
    with devices_lock():
        code = open_code()
        if code is None:
            raise Refused('There is no code to connect with, or it is too old. Make a new one on the server: nyx server-care device')
        message = f'nyx-server-care device v1\n{request.get("name", "")}\n{request["key"]}'.encode()
        if not hmac.compare_digest(hmac.new(code['code'].encode(), message, hashlib.sha256).digest(), proof):
            code['tries'] -= 1
            write_json('code.json', code)
            log(f'Refused to connect "{name}": wrong code, {code["tries"]} tries left.')
            raise Refused('That code is wrong.' if code['tries'] > 0 else 'That was wrong too often. Make a new code on the server: nyx server-care device')
        devices = read_json('devices.json', {})
        if len(devices) >= 10:
            raise Refused('Ten devices are connected already. Remove one on the server: nyx server-care devices')
        identity = hashlib.sha256(key).hexdigest()[:16]
        devices[identity] = {'name': name, 'key': base64.b64encode(key).decode(), 'added': time.time()}
        write_json('devices.json', devices)
        os.unlink(os.path.join(STATE, 'code.json'))
    log(f'Connected the device "{name}" ({identity}). It can say yes to changes now.')
    return {'device': identity}


START_LOCK = threading.Lock()


def start(request):
    name = request.get('plan')
    if not isinstance(name, str) or not re.fullmatch(r'[0-9a-f]{32}', name):
        raise Refused('There is no such step.')
    plan = read_json(f'plans/{name}.json', None)
    if plan is None or time.time() - plan['made'] > PLAN_SECONDS:
        raise Refused('This step was done already, or it is too old. Prepare it again.')
    device = read_json('devices.json', {}).get(request.get('device')) if isinstance(request.get('device'), str) else None
    if device is None:
        log_once('device', f'Refused: {plan["title"]}. The yes came from no device that is connected.')
        raise Refused('The yes didn\'t come from a device that is connected with this server.')
    at = request.get('at')
    if not isinstance(at, int) or isinstance(at, bool) or not is_signed(
            base64.b64decode(device['key']), f'nyx-server-care yes v1\n{at}\n{plan["text"]}'.encode(), decode(request.get('signature'), 100)):
        log_once('signature', f'Refused: {plan["title"]}. The signature doesn\'t fit.')
        raise Refused('The yes doesn\'t belong to this step.')
    # Nobody can keep a yes and use it later.
    if abs(time.time() - at) > YES_SECONDS:
        raise Refused('This yes came too late, or the clock of the device is wrong. Ask again.')
    with START_LOCK, devices_lock():
        # A removal during the signature check takes effect before a plan can be consumed.
        if read_json('devices.json', {}).get(request['device']) != device:
            raise Refused('This device is no longer connected.')
        plan.update(device=device['name'], state='waiting', started=time.time())
        # From here on it counts as used, whatever happens next.
        try:
            os.unlink(os.path.join(STATE, f'plans/{name}.json'))
        except FileNotFoundError:
            raise Refused('This step was done already. Prepare it again.') from None
        write_json(f'jobs/{name}.json', plan)
        log(f'Yes from "{device["name"]}": {plan["title"]} ({name[:8]})')
        code, out = run(['systemd-run', '--quiet', '--collect', f'--unit={job_unit(name)}', '--property=RuntimeMaxSec=10000', '--property=KillMode=mixed',
                         '--', *SELF, 'job', name])
        if code != 0:
            finish(plan, 'failed', f'It could not be started. {out}')
            raise Refused(f'It could not be started. {clean(out, 200)}')
        forget('jobs', jobs()[50:])
    return {'job': name}


# ── Doing it ─────────────────────────────────────────────────────────────────

def job_unit(name):
    return f'nyx-care-job-{name[:12]}'


def jobs():
    return saved('jobs')


def is_alive(name):
    # While systemd updates itself it gives no answer for a moment. That is no sign of an end.
    return run(['systemctl', 'is-active', job_unit(name)])[1].strip() not in ('inactive', 'failed', 'unknown')


def show_job(name):
    job = read_json(f'jobs/{name}.json', None)
    if job is None:
        raise Refused('There is no such step.')
    state = job['state']
    # A job writes its end before it goes, so look again after the unit is gone.
    if state in ('waiting', 'running') and not is_alive(name):
        time.sleep(1)
        job = read_json(f'jobs/{name}.json', job)
        state = job['state']
        if state in ('waiting', 'running') and time.time() - job['started'] > 5 and not is_alive(name):
            state = 'cut off'
    return {'what': job['title'], 'state': state, 'yesFrom': job['device'], 'at': f'{datetime.fromtimestamp(job["started"], timezone.utc):%Y-%m-%d %H:%M} UTC',
            'said': clean_lines(job.get('output', ''), 3000)}


def finish(job, state, output):
    job.update(state=state, output=hide(output)[-12_000:], ended=time.time())
    try:
        write_json(f'jobs/{job["id"]}.json', job)
    except OSError:
        pass  # The owner turned server care off meanwhile. The log stays.
    log(f'{"Done" if state == "done" else "Did not work"}: {job["title"]} ({job["id"][:8]})')


def must(argv, seconds=600, **more):
    code, out = run(argv, seconds, **more)
    if code != 0:
        raise Refused(f'{out[-6000:]}\n{" ".join(argv[:2])} ended with {code}.')
    return out


def do_updates(facts):
    now = [[item['name'], item['to']] for item in waiting_updates()]
    if sorted(now) != sorted(facts['updates']):
        raise Refused('The list of updates changed since your yes, so nothing was installed. Ask for it again.')
    out = must(['apt-get', '-y', '-q', '-o', 'Dpkg::Use-Pty=0', '-o', 'Dpkg::Options::=--force-confdef', '-o', 'Dpkg::Options::=--force-confold', '-o', 'DPkg::Lock::Timeout=600', *UPGRADE],
               4800, NEEDRESTART_MODE='l', APT_LISTCHANGES_FRONTEND='none', UCF_FORCE_CONFFOLD='1')
    return f'{out}\nInstalled.{" The server needs a restart to use all of it." if needs_restart() else ""}'


def do_service(facts):
    check_service(facts['unit'])
    must(['systemctl', 'restart', '--', facts['unit']], 180)
    time.sleep(2)
    state = run(['systemctl', 'is-active', '--', facts['unit']])[1].strip()
    if state != 'active':
        raise Refused(f'It was restarted, but it is {clean(state, 40)} now. Its log says why.')
    return 'It runs again.'


def do_container(facts):
    if facts['container'] not in HERS.values():
        raise Refused('Unknown Nyx container.')
    if facts['container'] == HERS['web'] and config().get('runtime') == 'podman':
        must(['systemctl', 'restart', 'nyx-web.service'], 180)
    else:
        must(engine_argv('restart', facts['container']), 180)
    return 'It runs again.'


def do_clean(_):
    before = os.statvfs('/var')
    out = [must(['apt-get', 'clean'])]
    tasks = [['journalctl', '--vacuum-time=30d'], engine_argv('image', 'prune', '-f')]
    if config().get('runtime', 'docker') == 'docker':
        tasks.append(['docker', 'builder', 'prune', '-f', '--filter', 'until=168h'])
    for argv in tasks:
        out.append(run(argv, 900)[1][-1500:])
    after = os.statvfs('/var')
    return '\n'.join(out) + f'\nFreed about {size(max(0, (after.f_bavail - before.f_bavail) * after.f_frsize))}. {size(after.f_bavail * after.f_frsize)} are free now.'


def do_nyx(facts):
    folder = home()
    write_json('update.json', {'to': facts['to']})
    try:
        out = must(['bash', os.path.join(folder, 'deploy/vps/sovereignctl'), 'update'], 5000,
                   NYX_DIR=folder, NYX_BRANCH=config().get('branch', 'main'), NYX_COMMIT=facts['to'], NYX_KEEP_FIREWALL='1')
    finally:
        wake_her()
    os.unlink(os.path.join(STATE, 'update.json'))
    return out


def do_backup(_):
    try:
        return must(['bash', os.path.join(home(), 'deploy/vps/sovereignctl'), 'backup'], 1800)
    finally:
        wake_her()


def wake_her():
    """A failed backup should never leave Nyx paused."""
    if run(engine_argv('inspect', '-f', '{{.State.Paused}}', HERS['nyx']))[1].strip() == 'true':
        run(engine_argv('unpause', HERS['nyx']))


def stop_restart():
    """Also one whose time has come already, and that waits for another step to end."""
    run(['systemctl', 'stop', 'nyx-care-reboot.timer', 'nyx-care-reboot.service'])


def do_restart(facts):
    check_restart()
    stop_restart()
    at = facts.get('at')
    if at is not None and at < time.time() - 60:
        raise Refused('That time is over, so nothing was planned.')
    when = '--on-active=10' if at is None else f'--on-calendar={datetime.fromtimestamp(at, timezone.utc):%Y-%m-%d %H:%M:%S} UTC'
    if at is not None and at < time.time() + 10:
        when = '--on-active=10'
    must(['systemd-run', '--quiet', '--collect', '--unit=nyx-care-reboot', when, '--timer-property=AccuracySec=1s', '--', *SELF, 'restart'])
    write_json('reboot.json', {'when': facts.get('when', 'now')})
    return f'The server restarts {"in a few seconds" if at is None else "on " + facts["when"]}.'


def do_no_restart(facts):
    if planned_restart() != facts['when']:
        raise Refused('Another restart is planned now, so nothing was called off.')
    stop_restart()
    return 'No restart is planned any more.'


DOES = {
    'install_updates': do_updates, 'restart_service': do_service, 'restart_container': do_container, 'clean_disk': do_clean,
    'update_nyx': do_nyx, 'backup': do_backup, 'restart_server': do_restart, 'cancel_restart': do_no_restart,
}


def one_at_a_time(seconds):
    file = open(os.path.join(STATE, 'job.lock'), 'w', encoding='ascii')  # pylint: disable=consider-using-with
    for _ in range(seconds):
        try:
            fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return file
        except BlockingIOError:
            time.sleep(1)
    raise Refused('Something else takes too long.')


def do_job(name):
    job = read_json(f'jobs/{name}.json', None) if re.fullmatch(r'[0-9a-f]{32}', name) else None
    if job is None or job['state'] != 'waiting':
        sys.exit('There is no such job.')
    # When the system ends this job, what stands below under "finally" still has to happen.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit('Stopped.'))
    try:
        # One step after the other.
        with one_at_a_time(3600):
            job['state'] = 'running'
            write_json(f'jobs/{name}.json', job)
            finish(job, 'done', DOES[job['action']](job['facts']))
    except Refused as problem:
        finish(job, 'failed', str(problem))
    except SystemExit:
        finish(job, 'failed', 'The system stopped this step before its end.')
    except Exception as problem:  # pylint: disable=broad-except
        finish(job, 'failed', f'{type(problem).__name__}: {problem}')


def do_restart_now():
    try:
        with one_at_a_time(3600):
            check_restart()
            log('Restarting the server.')
            run(['systemctl', 'reboot'])
    except Refused as problem:
        log(f'The server wasn\'t restarted. {problem}')


# ── Talking with her ─────────────────────────────────────────────────────────

def answer(request):
    if not isinstance(request, dict):
        raise Refused('That can\'t be read.')
    kind = request.get('do')
    if kind == 'status':
        devices = read_json('devices.json', {})
        return {'server': host_name(), 'canConnect': open_code() is not None,
                'devices': [{'id': key, 'name': item['name'], 'added': int(item['added'])} for key, item in devices.items()]}
    if kind == 'look':
        what = request.get('what')
        if what not in LOOKS:
            raise Refused(f'Available checks: {", ".join(LOOKS)}.')
        found = LOOKS[what](request)
        log_look(f'Looked at {what}{" of " + found["name"] if what == "logs" else ""}.')
        return {'found': found}
    if kind == 'plan':
        return make_plan(request.get('action'), request.get('with', {}))
    if kind == 'pair':
        return pair(request)
    if kind == 'start':
        return start(request)
    if kind == 'job':
        name = request.get('job')
        if not isinstance(name, str) or not re.fullmatch(r'[0-9a-f]{32}', name):
            raise Refused('There is no such step.')
        return show_job(name)
    raise Refused('That can\'t be read.')


def is_hers(connection):
    """Verify the peer UID and cgroup in addition to socket permissions."""
    pid, uid, _ = struct.unpack('3i', connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    settings = config()
    # Without its settings it can't know her, so it talks to nobody.
    if 'container' not in settings or uid != settings.get('uid'):
        return False
    container = settings['container']
    if container is None:
        return True
    try:
        with open(f'/proc/{pid}/cgroup', encoding='ascii') as file:
            here = set(re.findall(r'[0-9a-f]{64}', file.read()))
    except OSError:
        return False
    field = '{{.ID}}' if settings.get('runtime') == 'podman' else '{{.Id}}'
    code, found = engine_read('inspect', '-f', field, container)
    return code == 0 and found.strip() in here


PLACES = threading.BoundedSemaphore(6)


def talk(connection):
    try:
        with connection:
            connection.settimeout(5)
            if not is_hers(connection):
                log_once('stranger', 'Refused a program that isn\'t Nyx.')
                return
            data = b''
            end = time.monotonic() + 10
            while not data.endswith(b'\n'):
                if time.monotonic() > end:
                    return
                part = connection.recv(4096)
                data += part
                if part == b'' or len(data) > MAX_REQUEST:
                    return
            try:
                reply = {'ok': True, **answer(json.loads(data))}
            except Refused as problem:
                reply = {'ok': False, 'error': str(problem)}
            except (ValueError, RecursionError):
                reply = {'ok': False, 'error': 'That can\'t be read.'}
            except Exception as problem:  # pylint: disable=broad-except
                print(f'{type(problem).__name__}: {problem}', file=sys.stderr, flush=True)
                reply = {'ok': False, 'error': 'Something went wrong on the server. "journalctl -u nyx-server-care" says more.'}
            connection.settimeout(10)
            connection.sendall(json.dumps(reply).encode() + b'\n')
    except OSError:
        pass
    finally:
        PLACES.release()


def serve():
    door = os.path.join(STATE, 'door')
    settings = config()
    for folder in ('plans', 'jobs'):
        os.makedirs(os.path.join(STATE, folder), mode=0o700, exist_ok=True)
    path = os.path.join(door, 'care.sock')
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    os.umask(0o177)
    listener.bind(path)
    os.chown(path, 0, settings.get('gid', settings.get('uid', HER_UID))) if os.getuid() == 0 else None
    os.chmod(path, 0o660)
    os.umask(0o077)
    listener.listen(16)
    signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
    print('Ready.', flush=True)
    while True:
        connection, _ = listener.accept()
        PLACES.acquire()  # pylint: disable=consider-using-with
        threading.Thread(target=talk, args=(connection,), daemon=True).start()


# ── For the owner, on the server ─────────────────────────────────────────────

def main(words):
    os.umask(0o077)
    command, *rest = words or ['']
    if command == 'serve':
        serve()
    elif command == 'job' and len(rest) == 1:
        do_job(rest[0])
    elif command == 'restart':
        do_restart_now()
    elif command == 'code':
        print(new_code())
    elif command == 'note' and rest:
        log(' '.join(rest))
    elif command == 'devices':
        for key, item in read_json('devices.json', {}).items():
            print(f'  {key}  {item["name"]}, since {datetime.fromtimestamp(item["added"], timezone.utc):%Y-%m-%d}')
    elif command == 'remove-device' and len(rest) == 1:
        with devices_lock():
            devices = read_json('devices.json', {})
            if rest[0] not in devices:
                sys.exit('There is no such device. "nyx server-care devices" lists them.')
            name = devices.pop(rest[0])['name']
            write_json('devices.json', devices)
        log(f'Removed the device "{name}".')
        print(f'{name} can no longer say yes to changes.')
    else:
        sys.exit('Use it through: nyx server-care')


if __name__ == '__main__':
    # For the tests, which have no server: another folder, another log and other programs.
    if len(sys.argv) > 4 and sys.argv[1] == '--try':
        STATE, LOG, PATH = sys.argv[2:5]
        LOOKS_LOG = f'{LOG}.looks'
        SELF += sys.argv[1:5]
        del sys.argv[1:5]
    main(sys.argv[1:])
