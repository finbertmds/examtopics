"""Helpers for the GitHub Actions staging deploy (.github/workflows/deploy-staging.yml).

Reuses deploy/codebuild/deploy_support.py. Nothing runs on import, and the
`changes` and `check-urls` commands make no AWS calls.

Usage:
  staging.py changes <base-sha> <head-sha>     prints backend=/frontend= lines;
                                                base is the last successfully deployed commit
  staging.py check-urls                         validates REACT_APP_* origins
  staging.py identity                           checks the AWS account and region
  staging.py frontend <build-dir>               publishes the frontend to S3
"""
import os
from pathlib import Path
import re
import subprocess
import sys
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'codebuild'))
from deploy_support import aws, components  # noqa: E402

REGION = 'ap-southeast-2'
# Changes here affect how both applications are built or released.
SHARED = ('deploy/', '.github/workflows/deploy-staging.yml', '.nvmrc')
BOTH = {'frontend': True, 'backend': True}


def changed_paths(base, head):
    """Every path touched in base..head, including edits that were later
    reverted (same rule as deploy_support.changed_components)."""
    output = subprocess.check_output(
        ['git', 'log', '--format=', '--name-only', '--no-renames', '-z',
         '--diff-merges=first-parent', f'{base}..{head}'])
    return [path for path in output.decode().split('\0') if path.strip()]


def select(base, head, event):
    """Choose what to deploy, comparing against the last successful deploy.

    Comparing with the last success (not the push's `before`) means changes
    from failed, cancelled or skipped runs are still deployed later. Anything
    uncertain deploys both applications.
    """
    if event != 'push' or not re.fullmatch(r'[0-9a-f]{40}', base or '') or set(base) == {'0'}:
        return dict(BOTH)
    if subprocess.run(['git', 'merge-base', '--is-ancestor', base, head],
                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode:
        return dict(BOTH)  # Force push or a missing commit: no trustworthy history.
    paths = [path.strip() for path in changed_paths(base, head)]
    if any(path == shared or (shared.endswith('/') and path.startswith(shared))
           for path in paths for shared in SHARED):
        return dict(BOTH)
    return components(paths)


def check_urls():
    for key in ['REACT_APP_BACKEND_URL', 'REACT_APP_FRONTEND_URL']:
        url = urlsplit(os.environ.get(key, ''))
        if (url.scheme != 'https' or not url.hostname or url.path or url.query or url.fragment
                or url.username or url.port):
            raise ValueError(f'{key} must be an explicit HTTPS origin')


def check_identity():
    account = os.environ.get('AWS_ACCOUNT_ID', '')
    if not re.fullmatch(r'\d{12}', account):
        raise ValueError('Invalid AWS_ACCOUNT_ID')
    if os.environ.get('AWS_REGION') != REGION:
        raise ValueError(f'AWS_REGION must be {REGION}')
    if aws('sts', 'get-caller-identity')['Account'] != account:
        raise ValueError('The access key belongs to a different AWS account')


def latest_index(bucket, account):
    versions = aws('s3api', 'list-object-versions', '--bucket', bucket, '--prefix', 'index.html',
                   '--expected-bucket-owner', account)
    return next((v['VersionId'] for v in versions.get('Versions', [])
                 if v['Key'] == 'index.html' and v['IsLatest']), None)


def publish_frontend(build):
    """Upload assets first and index.html last, so the new page never references
    missing files. Returns the previous and new index.html versions."""
    bucket, account = os.environ['FRONTEND_BUCKET'], os.environ['AWS_ACCOUNT_ID']
    if not re.fullmatch(r'[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]', bucket):
        raise ValueError('Invalid FRONTEND_BUCKET')
    build = Path(build)
    if not (build / 'index.html').is_file():
        raise ValueError('Frontend build has no index.html')
    if aws('s3api', 'get-bucket-versioning', '--bucket', bucket,
           '--expected-bucket-owner', account).get('Status') != 'Enabled':
        raise ValueError('Frontend bucket versioning must be enabled')
    previous = latest_index(bucket, account)
    subprocess.run(['aws', 's3', 'sync', f'{build}/', f's3://{bucket}/', '--exclude', 'index.html',
                    '--no-follow-symlinks', '--only-show-errors', '--no-cli-pager'], check=True)
    subprocess.run(['aws', 's3', 'cp', str(build / 'index.html'), f's3://{bucket}/index.html',
                    '--content-type', 'text/html; charset=utf-8', '--cache-control', 'no-cache',
                    '--only-show-errors', '--no-cli-pager'], check=True)
    current = aws('s3api', 'head-object', '--bucket', bucket, '--key', 'index.html',
                  '--expected-bucket-owner', account)['VersionId']
    return {'previous_index_version': previous, 'index_version': current}


def main(argv):
    command = argv[1] if len(argv) > 1 else ''
    if command == 'changes' and len(argv) == 4:
        selected = select(argv[2], argv[3], os.environ.get('GITHUB_EVENT_NAME', ''))
        print('\n'.join(f'{key}={str(value).lower()}' for key, value in sorted(selected.items())))
    elif command == 'check-urls':
        check_urls()
    elif command == 'identity':
        check_identity()
    elif command == 'frontend' and len(argv) == 3:
        for key, value in publish_frontend(argv[2]).items():
            print(f'{key}={value}')
    else:
        raise SystemExit(__doc__)


if __name__ == '__main__':
    main(sys.argv)
