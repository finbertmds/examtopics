import base64
import hashlib
import shutil
import subprocess
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).parent))
import package_backend


def backend_fixture(root):
    for name in package_backend.SOURCE_FILES:
        (root / name).write_text('{}' if name.endswith('.json') else '// fixture\n')
    for name in package_backend.SOURCE_DIRS:
        (root / name).mkdir()
        (root / name / 'index.js').write_text('// fixture\n')
    # Present in the working tree, never packaged.
    (root / '.env').write_text('MONGO_URI=fixture-secret\n')
    (root / 'index.js').write_text('// Render entry point\n')
    (root / 'service-account.json').write_text('{"private_key": "fixture-secret"}')
    for name in ['test', 'scripts', 'docs', 'node_modules']:
        (root / name).mkdir()
        (root / name / 'x.js').write_text('// not packaged\n')


def fixture_sources(untracked=()):
    """Stand-in for git ls-files over the allowlist in a fixture tree."""
    def sources(backend):
        names = [name for name in package_backend.SOURCE_FILES if (backend / name).exists()]
        for directory in package_backend.SOURCE_DIRS:
            names += [path.relative_to(backend).as_posix() for path in sorted((backend / directory).rglob('*'))
                      if path.is_file() or path.is_symlink()]
        return [name for name in names if name not in untracked]
    return sources


def fake_install(staging):
    modules = staging / 'node_modules'
    (modules / 'dep').mkdir(parents=True)
    (modules / 'dep' / 'index.js').write_text('module.exports = 1;\n')
    (modules / 'dep' / '.env.example').write_text('EXAMPLE=1\n')
    (modules / '.bin').mkdir()
    (modules / '.bin' / 'tool').symlink_to('../dep/index.js')


class PackageTests(unittest.TestCase):
    def build(self, prepare=None, install=fake_install, sources=None):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        backend = root / 'backend'
        backend.mkdir()
        backend_fixture(backend)
        if prepare:
            prepare(backend)
        return package_backend.build_package(root / 'out.zip', backend, install=install,
                                             sources=sources or fixture_sources())

    def test_package_contains_only_the_allowlist_and_installed_dependencies(self):
        result = self.build()
        with zipfile.ZipFile(result['path']) as archive:
            names = set(archive.namelist())
            body = b''.join(archive.read(name) for name in names)
        self.assertIn('lambda.js', names)
        self.assertIn('bulkWorker.js', names)
        self.assertIn('app.js', names)
        self.assertIn('services/index.js', names)
        self.assertIn('node_modules/dep/index.js', names)
        for excluded in ['.env', 'index.js', 'service-account.json', 'test/x.js', 'scripts/x.js',
                         'docs/x.js', 'node_modules/x.js', 'node_modules/dep/.env.example',
                         'node_modules/.bin/tool']:
            self.assertNotIn(excluded, names)
        self.assertNotIn(b'fixture-secret', body)

    def test_digest_matches_the_archive_and_builds_are_reproducible(self):
        first = self.build()
        data = Path(first['path']).read_bytes()
        self.assertEqual(first['sha256'], base64.b64encode(hashlib.sha256(data).digest()).decode())
        self.assertEqual(len(first['sha256']), 44)
        self.assertEqual(self.build()['sha256'], first['sha256'])

    def test_forbidden_files_in_application_code_stop_the_build(self):
        for relative in ['config/.env', 'services/.env.production', 'utils/key.pem',
                         'models/client_secret_123.json', 'config/KEY.PEM', 'config/.ENV',
                         'utils/id_rsa', 'config/gcp-service-account.json',
                         'services/verified-question-ownership-2026.json']:
            with self.subTest(relative=relative):
                with self.assertRaisesRegex(ValueError, 'Forbidden file'):
                    self.build(prepare=lambda backend: (backend / relative).write_text('fixture'))

    def test_symlinks_in_application_code_stop_the_build(self):
        def symlinked_file(backend):
            (backend / 'routes' / 'link.js').symlink_to('/etc/hosts')

        def symlinked_entry(backend):
            (backend / 'app.js').unlink()
            (backend / 'app.js').symlink_to(backend / 'lambda.js')

        def symlinked_directory(backend):
            shutil.rmtree(backend / 'config')
            (backend / 'config').symlink_to(backend / 'utils', target_is_directory=True)

        for prepare in [symlinked_file, symlinked_entry, symlinked_directory]:
            with self.subTest(prepare=prepare.__name__):
                with self.assertRaisesRegex(ValueError, 'Symlink'):
                    self.build(prepare=prepare)

    def test_files_outside_the_source_list_are_not_packaged(self):
        def add_untracked(backend):
            (backend / 'services' / 'local-notes.json').write_text('{"fixture": "untracked"}')

        result = self.build(prepare=add_untracked,
                            sources=fixture_sources(untracked={'services/local-notes.json'}))
        with zipfile.ZipFile(result['path']) as archive:
            self.assertNotIn('services/local-notes.json', archive.namelist())

    def test_source_list_comes_from_git_without_ignored_or_deleted_files(self):
        with tempfile.TemporaryDirectory() as directory:
            backend = Path(directory)
            backend_fixture(backend)
            git = ['git', '-C', str(backend), '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid']
            subprocess.run([*git, 'init', '-q'], check=True)
            (backend / '.gitignore').write_text('.env\nservices/ignored.json\n')
            (backend / 'services' / 'deleted.js').write_text('// committed then deleted\n')
            subprocess.run([*git, 'add', '.'], check=True)
            subprocess.run([*git, 'commit', '-q', '-m', 'fixture'], check=True)
            (backend / 'services' / 'deleted.js').unlink()
            (backend / 'services' / 'new.js').write_text('// new, not yet committed\n')
            (backend / 'services' / 'ignored.json').write_text('{"fixture": "ignored"}')
            files = package_backend.tracked_files(backend)
        self.assertIn('lambda.js', files)
        self.assertIn('services/index.js', files)
        self.assertIn('services/new.js', files)
        for excluded in ['services/deleted.js', 'services/ignored.json', '.env', 'index.js',
                         'test/x.js', '.gitignore']:
            self.assertNotIn(excluded, files)

    def test_paths_outside_the_allowlist_are_refused(self):
        for listed in ['index.js', 'test/x.js', '../secrets.json', 'config/../../outside.js']:
            with self.subTest(listed=listed):
                with self.assertRaisesRegex(ValueError, 'allowlist'):
                    self.build(sources=lambda backend, extra=listed: fixture_sources()(backend) + [extra])

    def test_oversized_package_is_rejected_and_removed(self):
        with patch.object(package_backend, 'MAX_UNZIPPED', 10):
            with self.assertRaisesRegex(ValueError, 'too large'):
                self.build()

    def test_dependencies_install_without_lifecycle_scripts_or_dev_packages(self):
        with patch.object(package_backend.subprocess, 'run') as run:
            package_backend.install_dependencies(Path('/tmp/staging'))
        command = run.call_args.args[0]
        self.assertEqual(command[:2], ['npm', 'ci'])
        self.assertIn('--omit=dev', command)
        self.assertIn('--ignore-scripts', command)


if __name__ == '__main__':
    unittest.main()
