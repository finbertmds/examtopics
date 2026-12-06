import contextlib
import copy
import io
import importlib.util
from pathlib import Path
import unittest
import subprocess
import tempfile
import traceback
from datetime import datetime, timezone
import unittest.mock
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('deploy_support', Path(__file__).with_name('deploy_support.py'))
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


class DeploymentTests(unittest.TestCase):
    def test_aws_failure_reports_code_without_raw_payload_and_keeps_exception(self):
        for code in ['AccessDenied', 'NoSuchBucket', 'PreconditionFailed']:
            error = subprocess.CalledProcessError(254, ['aws', 's3api', 'list-objects-v2'],
                stderr=f'An error occurred ({code}) when calling the ListObjectsV2 operation: sensitive-fixture')
            with self.subTest(code=code), patch.object(deploy.subprocess, 'check_output', side_effect=error):
                with self.assertRaises(subprocess.CalledProcessError) as caught:
                    deploy.aws('s3api', 'list-objects-v2')
                self.assertIs(caught.exception, error)
                self.assertIn('sensitive-fixture', caught.exception.stderr)
                displayed = ''.join(traceback.format_exception(caught.exception))
                self.assertIn(f'code={code}', displayed)
                self.assertNotIn('sensitive-fixture', displayed)

    def test_unstructured_aws_stderr_is_not_printed(self):
        error = subprocess.CalledProcessError(253, ['aws', 'sts', 'assume-role'], stderr='sensitive-fixture')
        with patch.object(deploy.subprocess, 'check_output', side_effect=error):
            with self.assertRaises(subprocess.CalledProcessError) as caught:
                deploy.aws('sts', 'assume-role')
            displayed = ''.join(traceback.format_exception(caught.exception))
            self.assertIn('code=Unclassified', displayed)
            self.assertNotIn('sensitive-fixture', displayed)

    def test_reverted_backend_after_partial_deploy_is_still_selected(self):
        # A successful -> B API published/frontend failed -> C restores API to A.
        touched = b'examtopics-backend/index.js\0examtopics-practice/src/App.tsx\0examtopics-backend/index.js\0'
        with patch.object(deploy.subprocess, 'check_output', return_value=touched) as git:
            self.assertEqual(deploy.changed_components('A', 'C'), {'frontend': True, 'backend': True})
            command = git.call_args.args[0]
            self.assertEqual(command[1], 'log')
            self.assertIn('A..C', command)
            self.assertIn('--diff-merges=first-parent', command)

    def test_current_head_rejects_old_workflow_reruns(self):
        env = {'CODEBUILD_RESOLVED_SOURCE_VERSION': 'new'}
        with patch.dict(deploy.os.environ, env):
            with patch.object(deploy.subprocess, 'check_output', return_value='old\trefs/heads/develop\n'):
                with self.assertRaisesRegex(RuntimeError, 'Stale develop'):
                    deploy.require_current_head()
            with patch.object(deploy.subprocess, 'check_output', return_value='new\trefs/heads/develop\n'):
                deploy.require_current_head()

    def test_path_selection(self):
        for paths, expected in [
            (['examtopics-practice/public/exams/a.json'], (True, False)),
            (['examtopics-backend/package-lock.json'], (False, True)),
            (['examtopics-backend/index.js', 'examtopics-practice/src/App.tsx'], (True, True)),
            (['.nvmrc'], (True, True)),
            (['deploy/codebuild/package_backend.py'], (True, True)),
            (['deploy/codebuild/buildspec.yml'], (True, True)),
            (['docs/x.md', 'infra/terraform/staging/api.tf', 'batch/exam.json'], (False, False)),
        ]:
            with self.subTest(paths=paths):
                self.assertEqual(tuple(deploy.components(paths).values()), expected)

    def test_plan_blocks_unsafe_accounts(self):
        now = datetime(2026, 11, 22, tzinfo=timezone.utc)
        plan = dict(accountId='123456789012', accountPlanType='FREE',
                    accountPlanStatus='ACTIVE', accountPlanExpirationDate='2026-12-01T00:00:00Z',
                    accountPlanRemainingCredits={'amount': 20, 'unit': 'USD'})
        self.assertTrue(deploy.valid_plan(plan, '123456789012', now))
        for key, value in [('accountId', '000000000000'), ('accountPlanType', 'PAID'),
                           ('accountPlanStatus', 'EXPIRED'),
                           ('accountPlanExpirationDate', '2026-11-01T00:00:00Z'),
                           ('accountPlanRemainingCredits', {'amount': 19.99, 'unit': 'USD'}),
                           ('accountPlanRemainingCredits', {'amount': 200, 'unit': 'JPY'})]:
            bad = copy.deepcopy(plan)
            bad[key] = value
            with self.subTest(key=key, value=value):
                self.assertFalse(deploy.valid_plan(bad, '123456789012', now))

    def test_guard_rejects_paid_plan_before_cost_query(self):
        with patch.dict(deploy.os.environ, {'AWS_ACCOUNT_ID': '123456789012'}), \
                patch.object(deploy, 'aws', side_effect=[{'Account': '123456789012'}, {
                    'accountId': '123456789012', 'accountPlanType': 'PAID',
                    'accountPlanStatus': 'ACTIVE', 'accountPlanExpirationDate': '2099-01-01T00:00:00Z',
                    'accountPlanRemainingCredits': {'amount': 200, 'unit': 'USD'}}]) as aws:
            with self.assertRaises(AssertionError):
                deploy.guard()
            self.assertEqual(aws.call_count, 2)

    def lambda_env(self, **overrides):
        return dict(AWS_REGION='ap-southeast-2', API_FUNCTION_NAME='examtopics-staging-api',
                    WORKER_FUNCTION_NAME='examtopics-staging-bulk-worker',
                    API_READINESS_URL='https://staging.api.example.com/health/readiness',
                    REACT_APP_BACKEND_URL='https://staging.api.example.com', **overrides)

    def fake_lambda(self, calls, published=('8', '5')):
        versions = iter(published)

        def aws(*args, env=None):
            calls.append(args)
            if args[1] == 'get-alias':
                return {'FunctionVersion': '7' if 'api' in args[3].rsplit('-', 1)[-1] else '4'}
            if args[1] == 'update-function-code':
                return {'Version': next(versions)}
            return {}
        return aws

    def package(self, directory):
        path = Path(directory) / 'package.zip'
        path.write_bytes(b'zip')
        return str(path)

    def test_lambda_release_publishes_then_moves_aliases_and_checks_readiness(self):
        calls = []
        with tempfile.TemporaryDirectory() as directory, \
                patch.dict(deploy.os.environ, self.lambda_env()), \
                patch.object(deploy, 'aws', side_effect=self.fake_lambda(calls)), \
                patch.object(deploy.subprocess, 'run') as wait, \
                patch.object(deploy, 'check_readiness') as ready:
            package = self.package(directory)
            self.assertEqual(deploy.deploy_lambda(package), {'api': '8', 'worker': '5'})
        self.assertEqual([call[1] for call in calls],
                         ['get-alias', 'update-function-code', 'update-alias'] * 2)
        self.assertIn('--publish', calls[1])
        self.assertIn(f'fileb://{package}', calls[1])
        self.assertEqual(calls[2][-2:], ('--function-version', '8'))
        self.assertIn('live', calls[2])
        waiters = [call.args[0][3] for call in wait.call_args_list]
        self.assertEqual(waiters, ['function-updated-v2', 'published-version-active'] * 2)
        ready.assert_called_once_with('https://staging.api.example.com/health/readiness')

    def test_failed_readiness_moves_both_aliases_back(self):
        calls = []
        with tempfile.TemporaryDirectory() as directory, \
                patch.dict(deploy.os.environ, self.lambda_env()), \
                patch.object(deploy, 'aws', side_effect=self.fake_lambda(calls)), \
                patch.object(deploy.subprocess, 'run'), \
                patch.object(deploy, 'check_readiness', side_effect=RuntimeError('API readiness check failed')):
            with self.assertRaisesRegex(RuntimeError, 'readiness'):
                deploy.deploy_lambda(self.package(directory))
        rollbacks = [call for call in calls[6:] if call[1] == 'update-alias']
        self.assertEqual([(call[3], call[-1]) for call in rollbacks],
                         [('examtopics-staging-api', '7'), ('examtopics-staging-bulk-worker', '4')])

    def test_failed_worker_update_rolls_back_only_the_api(self):
        calls = []
        fake = self.fake_lambda(calls)

        def aws(*args, env=None):
            if args[1] == 'update-function-code' and 'worker' in args[3]:
                calls.append(args)
                raise subprocess.CalledProcessError(254, ['aws'])
            return fake(*args, env=env)

        with tempfile.TemporaryDirectory() as directory, \
                patch.dict(deploy.os.environ, self.lambda_env()), \
                patch.object(deploy, 'aws', side_effect=aws), patch.object(deploy.subprocess, 'run'), \
                patch.object(deploy, 'check_readiness') as ready:
            with self.assertRaises(subprocess.CalledProcessError):
                deploy.deploy_lambda(self.package(directory))
        ready.assert_not_called()
        self.assertEqual(calls[-1][1:4], ('update-alias', '--function-name', 'examtopics-staging-api'))
        self.assertEqual(calls[-1][-1], '7')

    def test_lambda_release_rejects_unsafe_configuration_before_aws(self):
        for overrides in [{'API_FUNCTION_NAME': 'bad name; rm'},
                          {'WORKER_FUNCTION_NAME': 'arn:aws:lambda:x'},
                          {'AWS_REGION': 'nowhere'},
                          {'API_READINESS_URL': 'http://staging.api.example.com/health/readiness'},
                          {'API_READINESS_URL': 'https://staging.api.example.com/health'},
                          {'API_READINESS_URL': 'https://user@staging.api.example.com/health/readiness'},
                          {'API_READINESS_URL': 'https://api.example.com/health/readiness',
                           'REACT_APP_BACKEND_URL': 'https://api.example.com'},
                          {'API_READINESS_URL': 'https://staging.other.example.com/health/readiness'}]:
            with self.subTest(overrides=overrides), tempfile.TemporaryDirectory() as directory, \
                    patch.dict(deploy.os.environ, self.lambda_env(**{})), \
                    patch.dict(deploy.os.environ, overrides), patch.object(deploy, 'aws') as aws:
                with self.assertRaises(AssertionError):
                    deploy.deploy_lambda(self.package(directory))
                aws.assert_not_called()

    def test_readiness_retries_until_ok_and_fails_after_attempts(self):
        class Response:
            def __init__(self, status):
                self.status = status

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        from urllib.error import HTTPError
        unavailable = HTTPError('https://x', 503, 'Service Unavailable', {}, None)
        self.addCleanup(unavailable.close)
        opener = unittest.mock.Mock()
        opener.open.side_effect = [unavailable, OSError('reset'), Response(200)]
        with patch('urllib.request.build_opener', return_value=opener), patch.object(deploy.time, 'sleep'):
            deploy.check_readiness('https://staging.api.example.com/health/readiness')
        self.assertEqual(opener.open.call_count, 3)
        opener.open.side_effect = unavailable
        with patch('urllib.request.build_opener', return_value=opener), patch.object(deploy.time, 'sleep'):
            with self.assertRaisesRegex(RuntimeError, 'readiness'):
                deploy.check_readiness('https://staging.api.example.com/health/readiness', attempts=3)

    def test_readiness_does_not_follow_redirects(self):
        from urllib.request import HTTPRedirectHandler
        with patch('urllib.request.build_opener') as build, patch.object(deploy.time, 'sleep'):
            build.return_value.open.side_effect = OSError('stop')
            with self.assertRaises(RuntimeError):
                deploy.check_readiness('https://staging.api.example.com/health/readiness', attempts=1)
        handler = build.call_args.args[0]
        self.assertTrue(issubclass(handler, HTTPRedirectHandler))
        self.assertIsNone(handler().redirect_request(None, None, 302, 'Found', {}, 'https://elsewhere'))

    def test_readiness_diagnostics_report_status_without_sensitive_details(self):
        from urllib.error import HTTPError, URLError
        for error, expected in [
                (HTTPError('https://sensitive-fixture', 503, 'sensitive-fixture', {}, None), 'HTTP 503'),
                (HTTPError('https://sensitive-fixture', 302, 'sensitive-fixture', {}, None), 'HTTP 302'),
                (URLError('sensitive-fixture'), 'connection error'),
                (OSError('sensitive-fixture'), 'connection error')]:
            with self.subTest(expected=expected), \
                    patch('urllib.request.build_opener') as build, \
                    patch.object(deploy.time, 'sleep'), contextlib.redirect_stdout(io.StringIO()) as out:
                build.return_value.open.side_effect = error
                with self.assertRaisesRegex(RuntimeError, expected) as caught:
                    deploy.check_readiness('https://staging.api.example.com/health/readiness', attempts=2)
                displayed = out.getvalue() + ''.join(traceback.format_exception(caught.exception))
                self.assertIn(f'API readiness attempt 2/2: {expected}', displayed)
                self.assertNotIn('sensitive-fixture', displayed)

    def test_a_failed_rollback_still_rolls_back_the_rest_and_keeps_the_cause(self):
        calls = []
        fake = self.fake_lambda(calls)

        def aws(*args, env=None):
            # Forward moves succeed; the first rollback (API) fails.
            if args[1] == 'update-alias' and args[-1] == '7':
                calls.append(args)
                raise subprocess.CalledProcessError(254, ['aws'])
            return fake(*args, env=env)

        with tempfile.TemporaryDirectory() as directory, \
                patch.dict(deploy.os.environ, self.lambda_env()), \
                patch.object(deploy, 'aws', side_effect=aws), patch.object(deploy.subprocess, 'run'), \
                patch.object(deploy, 'check_readiness', side_effect=RuntimeError('API readiness check failed')):
            with self.assertRaisesRegex(RuntimeError, 'readiness') as caught:
                deploy.deploy_lambda(self.package(directory))
        self.assertTrue(any('examtopics-staging-api:live' in note for note in caught.exception.__notes__))
        self.assertEqual(calls[-1][3], 'examtopics-staging-bulk-worker')
        self.assertEqual(calls[-1][-1], '4')

    def test_an_alias_move_that_errors_is_still_rolled_back(self):
        calls = []
        fake = self.fake_lambda(calls)

        def aws(*args, env=None):
            if args[1] == 'update-alias' and args[-1] == '8':
                calls.append(args)
                raise subprocess.CalledProcessError(255, ['aws'])  # e.g. read timeout after AWS applied it
            return fake(*args, env=env)

        with tempfile.TemporaryDirectory() as directory, \
                patch.dict(deploy.os.environ, self.lambda_env()), \
                patch.object(deploy, 'aws', side_effect=aws), patch.object(deploy.subprocess, 'run'):
            with self.assertRaises(subprocess.CalledProcessError):
                deploy.deploy_lambda(self.package(directory))
        self.assertEqual((calls[-1][1], calls[-1][3], calls[-1][-1]),
                         ('update-alias', 'examtopics-staging-api', '7'))


if __name__ == '__main__':
    unittest.main()
