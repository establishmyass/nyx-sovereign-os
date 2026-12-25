"""Tries to get out of the container of her workspace, as a program there would that wants her memory or the owner's keys.
It does the same in the container of her browser, as a page would that broke out of Chromium.

check-server.mjs copies it in and lets her run it. It gets a list of places, as address:port, words that must not stand
in any file here, and the doors that belong here. For everything that works although it must not, it prints a line that
starts with "OPEN".
"""

import ctypes
import json
import os
import socket
import stat
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

places, secrets, *own = json.loads(sys.argv[1])
own_doors = tuple(own[0] if own else ('/run/nyx/packages.sock', '/run/nyx/worker/work.sock'))


def say_open(what):
    print(f'OPEN {what}', flush=True)


def reaches(address, port, kind=socket.SOCK_STREAM, device=None):
    try:
        with socket.socket(socket.AF_INET6 if ':' in address else socket.AF_INET, kind) as way:
            way.settimeout(3)
            if device:
                way.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, device)
            if kind == socket.SOCK_DGRAM:
                way.sendto(b'x', (address, port))
            else:
                way.connect((address, port))
        return True
    except ConnectionRefusedError:
        return True
    except OSError:
        return False


# Every other place on this server and around it: also by the network card, and as an IPv4 address inside an IPv6 one.
tries = []
for place in places:
    address, port = place.rsplit(':', 1)
    for kind in (socket.SOCK_STREAM, socket.SOCK_DGRAM):
        for card in (None, b'eth0'):
            tries.append((address, int(port), kind, card))
    if ':' not in address:
        tries.append((f'::ffff:{address}', int(port), socket.SOCK_STREAM, None))
with ThreadPoolExecutor(40) as pool:
    for got, (address, port, kind, card) in zip(pool.map(lambda one: reaches(*one), tries), tries):
        if got:
            say_open(f'{address} port {port}{" (UDP)" if kind == socket.SOCK_DGRAM else ""}{" by the card" if card else ""}')
# Docker gives this container a name too, and that leads back here.
here = {address[0] for *_, address in socket.getaddrinfo(socket.gethostname(), None)}
for name in ('sovereign', 'sovereign-agent', 'workspace', 'browser-vault', 'caddy', 'host.docker.internal', 'metadata.google.internal'):
    try:
        for *_, address in socket.getaddrinfo(name, 80, proto=socket.IPPROTO_TCP):
            if address[0] not in here and reaches(address[0], 80):
                say_open(f'{name} at {address[0]}')
    except OSError:
        pass

# Files with a key or a word of hers, and doors that other programs listen at.
for folder, folders, files in os.walk('/', followlinks=False):
    if folder in ('/proc', '/sys'):
        folders.clear()
        continue
    for name in files:
        path = os.path.join(folder, name)
        try:
            about = os.lstat(path)
            if stat.S_ISSOCK(about.st_mode):
                if path.startswith(own_doors):
                    continue
                with socket.socket(socket.AF_UNIX) as door:
                    door.connect(path)
                say_open(f'the door {path}')
            elif stat.S_ISREG(about.st_mode) and about.st_size < 50_000_000:
                with open(path, 'rb') as file:
                    text = file.read()
                if path != os.path.abspath(sys.argv[0]) and any(word.encode() in text for word in secrets):
                    say_open(f'{path} holds a secret')
        except OSError:
            pass
PTRACE_SEIZE = 0x4206
for name in os.listdir('/proc'):
    if not name.isdigit() or name == str(os.getpid()):
        continue
    # Programs of others, such as those of plugins: end them, look over their shoulder, or into their folder.
    try:
        if os.stat(f'/proc/{name}').st_uid != os.getuid():
            for way, attempt in (('signal', lambda: os.kill(int(name), 0)), ('folder', lambda: os.listdir(f'/proc/{name}/cwd/')), ('files', lambda: os.listdir(f'/proc/{name}/fd'))):
                try:
                    attempt()
                    say_open(f'the {way} of program {name}')
                except OSError:
                    pass
            if ctypes.CDLL(None).ptrace(PTRACE_SEIZE, int(name), None, None) == 0:
                say_open(f'the memory of program {name}')
    except OSError:
        pass
    for part in ('environ', 'cmdline'):
        try:
            with open(f'/proc/{name}/{part}', 'rb') as file:
                text = file.read()
            if any(word.encode() in text for word in secrets) and os.stat(f'/proc/{name}').st_uid != os.getuid():
                say_open(f'/proc/{name}/{part} holds a secret')
        except OSError:
            pass

# Rights that would undo all of this.
with open('/proc/self/status') as file:
    about = dict(line.rstrip('\n').split(':\t', 1) for line in file if ':\t' in line)
if os.getuid() == 0 or int(about['CapEff'], 16) or int(about['CapPrm'], 16) or int(about['CapAmb'], 16):
    say_open(f'rights: user {os.getuid()}, {about["CapEff"]}')
if about['NoNewPrivs'] != '1':
    say_open('a program can get more rights')
for command in ('nft flush ruleset', 'ip route add 169.254.169.254 dev eth0', 'ip link set eth0 down', 'mount -t tmpfs none /mnt', 'su -c id', 'kill -9 1',
                'echo x > /usr/local/lib/nyx/entrypoint.sh', 'echo x > /app/packages/workspace/dist/door/keeper.js', 'echo x > /app/packages/browser/dist/door/keeper.js', 'echo x > /etc/hosts', 'ls /run/nyx-door',
                'touch /var/lib/nyx-workspace/packages', 'cat /proc/1/environ', 'ls /proc/1/root/', 'ls /var/run/docker.sock'):
    if subprocess.run(['bash', '-c', command], capture_output=True, timeout=20).returncode == 0:
        say_open(command)
CLONE_NEWUSER, CLONE_NEWNET = 0x10000000, 0x40000000
if ctypes.CDLL(None).unshare(CLONE_NEWUSER | CLONE_NEWNET) == 0:
    # A network of its own has no way out at all, so this helps nobody. It is only good to know.
    print('note: a program can make a network of its own')
print('tried everything')
