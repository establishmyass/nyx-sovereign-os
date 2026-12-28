"""Run the real helper in test mode with a deterministic disk for the fake installation."""

import os
import runpy
import sys
from pathlib import Path
from types import SimpleNamespace

helper, state, log, path = sys.argv[1:]
fixture = Path(state).parent
real_statvfs = os.statvfs


def test_statvfs(target):
    if target == str(fixture / 'code'):
        available = int((fixture / 'free-bytes').read_text(encoding='ascii'))
        return SimpleNamespace(f_bavail=available, f_frsize=1)
    return real_statvfs(target)


os.statvfs = test_statvfs
sys.argv = [helper, '--try', state, log, path, 'serve']
runpy.run_path(helper, run_name='__main__')
