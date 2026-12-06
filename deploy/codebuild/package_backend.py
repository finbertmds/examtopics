"""Build the backend Lambda ZIP from an allowlist. No AWS calls.

One package serves both functions (lambda.handler and bulkWorker.handler).
Only allowlisted files that git would commit (tracked or new, never
gitignored) are copied, and production dependencies are installed into that
temporary copy with lifecycle scripts disabled. Gitignored files (a local .env,
keys, diagnostics) are never packaged; on a clean CodeBuild checkout the file
list is exactly the released commit.

Usage: python3 deploy/codebuild/package_backend.py <output.zip> [backend-dir]
"""
import base64
import fnmatch
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile

SOURCE_FILES = ['package.json', 'package-lock.json', 'app.js', 'lambda.js', 'bulkWorker.js']
SOURCE_DIRS = ['config', 'controllers', 'middleware', 'models', 'routes', 'services', 'utils']
# Never shipped. In application code they stop the build; inside node_modules
# they are left out (some packages publish example files with these names).
FORBIDDEN = ['.env', '.env.*', '*.env', '*.pem', '*.key', '*.p12', '*.pfx', '*.gpg', 'id_rsa*',
             'client_secret_*', '*service-account*.json', '*.tfvars', '*.tfstate*',
             'verified-question-ownership*.json', 'ownership-diagnostics*.json']
MAX_ZIPPED = 50 * 1024 * 1024
MAX_UNZIPPED = 250 * 1024 * 1024
# Fixed timestamp and modes make the archive reproducible for the same inputs.
FIXED_TIME = (1980, 1, 1, 0, 0, 0)


def forbidden(name):
    return any(fnmatch.fnmatch(name.lower(), pattern) for pattern in FORBIDDEN)


def tracked_files(backend):
    """Allowlisted files git would commit: tracked or new, never gitignored.

    Ignored files (.env, keys, local diagnostics) never ship, and files deleted
    in the working tree are skipped. A CodeBuild checkout is clean, so there
    this is exactly the commit being released.
    """
    output = subprocess.check_output(
        ['git', '-C', str(backend), 'ls-files', '-z', '--cached', '--others', '--exclude-standard',
         '--', *SOURCE_FILES, *SOURCE_DIRS])
    names = {name for name in output.decode().split('\0') if name}
    return sorted(name for name in names if os.path.lexists(Path(backend) / name))


def stage_sources(backend, staging, files):
    allowed = set(SOURCE_FILES)
    for relative in files:
        parts = Path(relative).parts
        if '..' in parts or not (relative in allowed or parts[0] in SOURCE_DIRS):
            raise ValueError(f'Not in the package allowlist: {relative}')
        source = backend / relative
        # Check every path component, so a symlinked file or directory is refused.
        for depth in range(1, len(parts) + 1):
            if (backend.joinpath(*parts[:depth])).is_symlink():
                raise ValueError(f'Symlink in application code: {relative}')
        if forbidden(source.name):
            raise ValueError(f'Forbidden file in application code: {relative}')
        target = staging / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target, follow_symlinks=False)
    missing = [name for name in SOURCE_FILES if name not in files]
    if missing:
        raise ValueError(f'Missing package files: {missing}')


def install_dependencies(staging):
    subprocess.run(['npm', 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'],
                   cwd=staging, check=True, stdout=subprocess.DEVNULL)


def package_files(staging):
    files = []
    for root, directories, names in os.walk(staging):
        directories.sort()
        for name in sorted(names):
            path = Path(root) / name
            relative = path.relative_to(staging)
            # .bin holds symlinks to CLIs that Lambda never runs.
            if path.is_symlink() or relative.parts[:2] == ('node_modules', '.bin'):
                continue
            if forbidden(name):
                if relative.parts[0] != 'node_modules':
                    raise ValueError(f'Forbidden file in package: {relative}')
                continue
            files.append((path, relative.as_posix()))
    return files


def write_zip(files, output):
    unzipped = 0
    with zipfile.ZipFile(output, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for path, name in files:
            info = zipfile.ZipInfo(name, FIXED_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            data = path.read_bytes()
            unzipped += len(data)
            archive.writestr(info, data)
    return unzipped


def build_package(output, backend='examtopics-backend', install=install_dependencies,
                  sources=tracked_files):
    backend, output = Path(backend), Path(output)
    with tempfile.TemporaryDirectory() as directory:
        staging = Path(directory) / 'package'
        staging.mkdir()
        stage_sources(backend, staging, sources(backend))
        install(staging)
        unzipped = write_zip(package_files(staging), output)
    zipped = output.stat().st_size
    if zipped > MAX_ZIPPED or unzipped > MAX_UNZIPPED:
        output.unlink()
        raise ValueError(f'Package too large: {zipped} bytes zipped, {unzipped} unzipped '
                         f'(limits {MAX_ZIPPED} and {MAX_UNZIPPED})')
    digest = hashlib.sha256(output.read_bytes()).digest()
    return {'path': str(output), 'zipped': zipped, 'unzipped': unzipped,
            'sha256': base64.b64encode(digest).decode()}


if __name__ == '__main__':
    if len(sys.argv) not in (2, 3):
        raise SystemExit(__doc__)
    result = build_package(*sys.argv[1:])
    print(f"{result['path']}: {result['zipped']} bytes zipped, {result['unzipped']} unzipped")
    print(f"lambda_package_sha256 = \"{result['sha256']}\"")
