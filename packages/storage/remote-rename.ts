import { spawnSync } from 'node:child_process';
import { closeSync, constants, openSync, type BigIntStats } from 'node:fs';
import { constants as os } from 'node:os';
import { basename, dirname } from 'node:path';
import { check } from './common.js';

// Node's rename has no no-replace flag. A link followed by unlink leaves two
// names if the process crashes. Use a fixed, isolated system Python bridge to
// the native exclusive rename on the two supported worker platforms. Both
// directories are pinned while the helper starts. No shell or project imports.
const exclusive = `
import ctypes, errno, os, sys
libc = ctypes.CDLL(None, use_errno=True)
src, dst = map(os.fsencode, sys.argv[1:3])
st = os.stat(src, dir_fd=3, follow_symlinks=False)
if (st.st_dev, st.st_ino, st.st_ctime_ns) != tuple(map(int, sys.argv[3:])):
    sys.exit(errno.ESTALE)
if sys.platform == 'darwin':
    rc = libc.renameatx_np(3, src, 4, dst, 4)  # RENAME_EXCL
else:
    rc = libc.renameat2(3, src, 4, dst, 1)  # RENAME_NOREPLACE
if rc:
    sys.exit(ctypes.get_errno())
`;

export function renameExclusive(from: string, to: string, source: BigIntStats) {
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const src = openSync(dirname(from), flags);
  let dest;
  try {
    dest = openSync(dirname(to), flags);
    const args = [
      '-I',
      '-S',
      '-c',
      exclusive,
      basename(from),
      basename(to),
      String(source.dev),
      String(source.ino),
      String(source.ctimeNs),
    ];
    const { status, error } = spawnSync('/usr/bin/python3', args, {
      cwd: '/',
      env: {},
      stdio: ['ignore', 'ignore', 'ignore', src, dest],
      timeout: 5000,
    });
    if (status === os.errno.EEXIST || status === os.errno.ESTALE) throw Error('version_conflict');
    check(status !== os.errno.EXDEV, 'Cannot move across filesystems');
    check(
      !error && status === 0,
      'Atomic exclusive rename unavailable (requires system Python 3 and a supported filesystem)',
    );
  } finally {
    closeSync(src);
    if (dest !== undefined) closeSync(dest);
  }
}
