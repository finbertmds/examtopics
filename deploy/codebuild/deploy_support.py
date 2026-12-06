"""Develop release helpers. Tests mock AWS; CLI commands require deployment access."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import tempfile
from datetime import datetime, timedelta, timezone
from decimal import Decimal


def aws(*args, env=None):
    try:
        return json.loads(subprocess.check_output(
            ['aws', *args, '--output', 'json', '--no-cli-pager'], text=True, env=env,
            stderr=subprocess.PIPE))
    except subprocess.CalledProcessError as error:
        # Preserve the original exception/stderr for conditional-lock handling,
        # but expose only the service error code, never raw AWS messages/payloads.
        match = re.search(r'An error occurred \(([A-Za-z0-9_.-]{1,80})\) when calling ',
                          error.stderr or '')
        code = match.group(1) if match else 'Unclassified'
        error.add_note(f'AWS {args[0]}/{args[1]} failed: code={code}, CLI exit={error.returncode}; '
                       'raw stderr suppressed')
        raise


def components(paths):
    shared = any(p == '.nvmrc' or p.startswith('deploy/codebuild/') for p in paths)
    return {part: shared or any(p.startswith(folder + '/') for p in paths)
            for part, folder in [('frontend', 'examtopics-practice'),
                                 ('backend', 'examtopics-backend')]}


def changed_components(baseline, head):
    # Include reverted edits: an earlier failed run may have deployed one part.
    paths = subprocess.check_output(
        ['git', 'log', '--format=', '--name-only', '--no-renames', '-z',
         '--diff-merges=first-parent', f'{baseline}..{head}']).decode().split('\0')
    return components(paths)


def require_current_head():
    ref = subprocess.check_output(
        ['git', 'ls-remote', '--exit-code', 'origin', 'refs/heads/develop'], text=True)
    if ref.split()[0] != os.environ['CODEBUILD_RESOLVED_SOURCE_VERSION']:
        raise RuntimeError('Stale develop commit; use the run for the current branch head')


def valid_plan(plan, account, now):
    expiry = datetime.fromisoformat(plan['accountPlanExpirationDate'].replace('Z', '+00:00'))
    credits = plan['accountPlanRemainingCredits']
    return (plan['accountId'] == account and plan['accountPlanType'] == 'FREE'
            and plan['accountPlanStatus'] == 'ACTIVE' and expiry > now
            and credits['unit'] == 'USD' and Decimal(str(credits['amount'])) >= 20)


def guard(env=None):
    account = os.environ['AWS_ACCOUNT_ID']
    assert re.fullmatch(r'\d{12}', account), 'Invalid account ID'
    assert aws('sts', 'get-caller-identity', env=env)['Account'] == account, 'Wrong AWS account'
    now = datetime.now(timezone.utc)
    plan = aws('freetier', 'get-account-plan-state', '--region', 'us-east-1', env=env)
    assert valid_plan(plan, account, now), 'Free plan/credits cannot authorize deployment'
    expected = Decimal(os.environ['AWS_EXPECTED_MONTHLY_USD'])
    assert expected.is_finite() and 0 < expected <= 20, 'Review monthly cost estimate'
    costs = aws('ce', 'get-cost-and-usage', '--region', 'us-east-1',
                '--time-period', f'Start={now:%Y-%m-01},End={(now + timedelta(days=1)):%Y-%m-%d}',
                '--granularity', 'MONTHLY', '--metrics', 'UnblendedCost',
                '--filter', json.dumps({'Not': {'Dimensions': {
                    'Key': 'RECORD_TYPE', 'Values': ['Credit', 'Refund']}}}), env=env)
    rows = costs['ResultsByTime']
    assert rows and all(r['Total']['UnblendedCost']['Unit'] == 'USD' for r in rows)
    gross = sum(Decimal(r['Total']['UnblendedCost']['Amount']) for r in rows)
    assert gross.is_finite() and 0 <= gross <= 20, 'Monthly gross cost exceeds budget'
    print(f'Checked {now.isoformat()}: Free ACTIVE, credits >= USD 20; '
          f'reported gross MTD USD {gross}, reviewed monthly estimate USD {expected}. '
          'Billing data may be delayed; credits/refunds excluded.')


RELEASE_ALIAS = 'live'


def check_readiness(url, attempts=12, delay=5):
    """GET /health/readiness through the public API host until it answers 200.

    Redirects are not followed: only a direct 200 from the staging host counts.
    """
    from urllib.error import HTTPError, URLError
    from urllib.request import HTTPRedirectHandler, build_opener

    class NoRedirect(HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None

    opener = build_opener(NoRedirect)
    outcome = 'no attempts'
    for attempt in range(1, attempts + 1):
        try:
            with opener.open(url, timeout=10) as response:
                if response.status == 200:
                    return
                outcome = f'HTTP {response.status}'
        except HTTPError as error:
            outcome = f'HTTP {error.code}'
            error.close()
        except (URLError, OSError):
            outcome = 'connection error (DNS, TLS, timeout or transport)'
        # Never include response bodies, headers, URLs or raw exception details.
        print(f'API readiness attempt {attempt}/{attempts}: {outcome}', flush=True)
        time.sleep(delay)
    raise RuntimeError(f'API readiness check failed: {outcome}')


def deploy_lambda(package, env=None):
    """Publish the package to both functions and move their live aliases.

    The API is released first, then the worker. If any step or the readiness
    check fails, every alias already moved goes back to its previous version.
    Returns the published versions.
    """
    from urllib.parse import urlsplit
    region = os.environ['AWS_REGION']
    names = {'api': os.environ['API_FUNCTION_NAME'], 'worker': os.environ['WORKER_FUNCTION_NAME']}
    readiness = os.environ['API_READINESS_URL']
    assert re.fullmatch(r'[a-z]{2}-[a-z]+-\d', region), 'Invalid region'
    assert all(re.fullmatch(r'[A-Za-z0-9_-]{1,64}', name) for name in names.values()), \
        'Invalid function name'
    url = urlsplit(readiness)
    # The readiness host must be the staging API the frontend is built for, so
    # a misconfigured URL (another environment) cannot pass for staging.
    backend = urlsplit(os.environ['REACT_APP_BACKEND_URL'])
    assert (url.scheme == 'https' and url.hostname and url.path == '/health/readiness'
            and not (url.query or url.fragment or url.username or url.port)
            and url.hostname == backend.hostname and url.hostname.startswith('staging.')), \
        'Invalid readiness URL'
    assert Path(package).is_file() and str(package).endswith('.zip'), 'Missing package'

    previous, released = {}, {}
    try:
        for part, name in names.items():
            previous[part] = aws('lambda', 'get-alias', '--function-name', name,
                                 '--name', RELEASE_ALIAS, env=env)['FunctionVersion']
            version = aws('lambda', 'update-function-code', '--function-name', name,
                          '--zip-file', f'fileb://{package}', '--publish', env=env)['Version']
            assert re.fullmatch(r'[1-9]\d*', version), 'Unexpected published version'
            # Update finished (GetFunction) and the published version is Active
            # (GetFunctionConfiguration) before the alias moves to it.
            for waiter in ('function-updated-v2', 'published-version-active'):
                subprocess.run(['aws', 'lambda', 'wait', waiter, '--function-name', name,
                                '--qualifier', version, '--no-cli-pager'],
                               check=True, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            # Recorded before the call: if the CLI fails after AWS applied the
            # move, the rollback below still restores the previous version.
            released[part] = version
            aws('lambda', 'update-alias', '--function-name', name, '--name', RELEASE_ALIAS,
                '--function-version', version, env=env)
            print(f'{part}: {name}:{RELEASE_ALIAS} -> version {version}', flush=True)
        check_readiness(readiness)
        return released
    except BaseException as failure:
        # Try every rollback even if one fails, then raise the original error.
        for part in released:
            try:
                aws('lambda', 'update-alias', '--function-name', names[part], '--name', RELEASE_ALIAS,
                    '--function-version', previous[part], env=env)
                print(f'{part}: rolled back to version {previous[part]}', flush=True)
            except Exception:
                failure.add_note(f'Rollback of {names[part]}:{RELEASE_ALIAS} to version '
                                 f'{previous[part]} failed; operator recovery required')
        raise


def assume_role(variable):
    account = os.environ['AWS_ACCOUNT_ID']
    role = os.environ[variable]
    if not re.fullmatch(re.escape(f'arn:aws:iam::{account}:role/') + r'[A-Za-z0-9+=,.@_/-]+', role):
        raise ValueError('Role must belong to the staging account')
    credentials = aws('sts', 'assume-role', '--role-arn', role,
                      '--role-session-name', 'codebuild-staging', '--duration-seconds', '3600')['Credentials']
    return dict(os.environ, AWS_ACCESS_KEY_ID=credentials['AccessKeyId'],
                AWS_SECRET_ACCESS_KEY=credentials['SecretAccessKey'],
                AWS_SESSION_TOKEN=credentials['SessionToken'])


def read_record(bucket, env=None):
    objects = aws('s3api', 'list-objects-v2', '--bucket', bucket, '--prefix', 'state.json',
                  '--expected-bucket-owner', os.environ['AWS_ACCOUNT_ID'], env=env)
    if not any(item['Key'] == 'state.json' for item in objects.get('Contents', [])):
        return {}
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / 'state.json'
        aws('s3api', 'get-object', '--bucket', bucket, '--key', 'state.json',
            '--expected-bucket-owner', os.environ['AWS_ACCOUNT_ID'], str(path), env=env)
        record = json.loads(path.read_text())
    if not re.fullmatch(r'[0-9a-f]{40}', record.get('commit', '')):
        raise ValueError('Invalid release state; review before deployment')
    return record


def put_record(bucket, key, record, env, *conditions):
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / 'record.json'
        path.write_text(json.dumps(record))
        return aws('s3api', 'put-object', '--bucket', bucket, '--key', key,
                   '--body', str(path), '--content-type', 'application/json',
                   '--expected-bucket-owner', os.environ['AWS_ACCOUNT_ID'], *conditions, env=env)


if __name__ == '__main__':
    if sys.argv[1] == 'changes':
        selected = changed_components(sys.argv[2], os.environ['CODEBUILD_RESOLVED_SOURCE_VERSION'])
        print('\n'.join(f'{key}={str(value).lower()}' for key, value in selected.items()))
    elif sys.argv[1] == 'guard':
        guard()
    elif sys.argv[1] == 'lambda':
        print(json.dumps(deploy_lambda(sys.argv[2])))
    elif sys.argv[1] == 'current-head':
        require_current_head()
    else:
        raise SystemExit('Unknown command')
