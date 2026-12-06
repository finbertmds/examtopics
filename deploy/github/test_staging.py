import contextlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
import staging

BEFORE, HEAD = 'a' * 40, 'b' * 40
ROOT = Path(__file__).resolve().parents[2]


class SelectTests(unittest.TestCase):
    def select(self, paths, event='push', before=BEFORE, ancestor=True):
        result = subprocess.CompletedProcess([], 0 if ancestor else 1)
        with patch.object(staging.subprocess, 'run', return_value=result), \
                patch.object(staging.subprocess, 'check_output', return_value='\0'.join(paths).encode()):
            return staging.select(before, HEAD, event)

    def test_dispatch_and_unknown_baselines_deploy_both(self):
        both = {'frontend': True, 'backend': True}
        self.assertEqual(self.select([], event='workflow_dispatch'), both)
        self.assertEqual(self.select([], before='0' * 40), both)
        self.assertEqual(self.select([], before=''), both)
        self.assertEqual(self.select([], before='not-a-sha'), both)
        self.assertEqual(self.select(['examtopics-backend/app.js'], ancestor=False), both)

    def test_only_changed_applications_are_deployed(self):
        self.assertEqual(self.select(['examtopics-backend/app.js', 'docs/x.md']),
                         {'frontend': False, 'backend': True})
        self.assertEqual(self.select(['examtopics-practice/src/App.tsx']),
                         {'frontend': True, 'backend': False})
        self.assertEqual(self.select(['docs/x.md']), {'frontend': False, 'backend': False})

    def test_history_since_the_last_successful_deploy_is_used(self):
        with patch.object(staging.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0)), \
                patch.object(staging.subprocess, 'check_output',
                             return_value=b'\nexamtopics-backend/a.js\0examtopics-practice/b.ts\0') as log:
            self.assertEqual(staging.select(BEFORE, HEAD, 'push'), {'frontend': True, 'backend': True})
        command = log.call_args.args[0]
        self.assertEqual(command[:2], ['git', 'log'])
        self.assertEqual(command[-1], f'{BEFORE}..{HEAD}')

    def test_lookalike_paths_are_not_shared(self):
        for path in ['deploy-notes.md', 'docs/deploy/x.md', '.nvmrc.bak',
                     '.github/workflows/deploy-staging.yml.bak']:
            with self.subTest(path=path):
                self.assertEqual(self.select([path]), {'frontend': False, 'backend': False})

    def test_changes_command_prints_github_outputs(self):
        out = io.StringIO()
        with patch.dict(os.environ, {'GITHUB_EVENT_NAME': 'workflow_dispatch'}), \
                contextlib.redirect_stdout(out):
            staging.main(['staging.py', 'changes', '', HEAD])
        self.assertEqual(out.getvalue(), 'backend=true\nfrontend=true\n')

    def test_shared_build_files_deploy_both(self):
        for path in ['deploy/github/staging.py', 'deploy/codebuild/package_backend.py', '.nvmrc',
                     '.github/workflows/deploy-staging.yml']:
            with self.subTest(path=path):
                self.assertEqual(self.select([path]), {'frontend': True, 'backend': True})


class SettingsTests(unittest.TestCase):
    def test_frontend_origins_must_be_plain_https(self):
        good = dict(REACT_APP_BACKEND_URL='https://staging.api.example.com',
                    REACT_APP_FRONTEND_URL='https://staging.example.com')
        with patch.dict(os.environ, good, clear=True):
            staging.check_urls()
        for value in ['', 'http://staging.example.com', 'https://staging.example.com/',
                      'https://staging.example.com/app', 'https://staging.example.com?x=1',
                      'https://user@staging.example.com', 'https://staging.example.com:8443']:
            with self.subTest(value=value), \
                    patch.dict(os.environ, dict(good, REACT_APP_FRONTEND_URL=value), clear=True):
                with self.assertRaises(ValueError):
                    staging.check_urls()

    def test_identity_requires_the_configured_account_and_sydney(self):
        env = dict(AWS_ACCOUNT_ID='123456789012', AWS_REGION='ap-southeast-2')
        with patch.dict(os.environ, env, clear=True), \
                patch.object(staging, 'aws', return_value={'Account': '123456789012'}):
            staging.check_identity()
        with patch.dict(os.environ, env, clear=True), \
                patch.object(staging, 'aws', return_value={'Account': '999999999999'}):
            with self.assertRaisesRegex(ValueError, 'different AWS account'):
                staging.check_identity()
        for key, value in [('AWS_REGION', 'ap-northeast-1'), ('AWS_ACCOUNT_ID', 'abc')]:
            with self.subTest(key=key), patch.dict(os.environ, dict(env, **{key: value}), clear=True), \
                    patch.object(staging, 'aws') as aws:
                with self.assertRaises(ValueError):
                    staging.check_identity()
                aws.assert_not_called()


class FrontendTests(unittest.TestCase):
    env = dict(FRONTEND_BUCKET='examtopics-staging-frontend', AWS_ACCOUNT_ID='123456789012')

    def build_dir(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        (Path(directory.name) / 'index.html').write_text('<html></html>')
        return directory.name

    def responses(self, versioning='Enabled'):
        def aws(*args):
            if args[1] == 'get-bucket-versioning':
                return {'Status': versioning}
            if args[1] == 'list-object-versions':
                return {'Versions': [{'Key': 'index.html', 'IsLatest': False, 'VersionId': 'old'},
                                     {'Key': 'index.html', 'IsLatest': True, 'VersionId': 'prev'}]}
            if args[1] == 'head-object':
                return {'VersionId': 'new'}
            raise AssertionError(args)
        return aws

    def test_assets_upload_before_index_and_versions_are_returned(self):
        build = self.build_dir()
        with patch.dict(os.environ, self.env, clear=True), \
                patch.object(staging, 'aws', side_effect=self.responses()) as aws, \
                patch.object(staging.subprocess, 'run') as run:
            result = staging.publish_frontend(build)
        self.assertEqual(result, {'previous_index_version': 'prev', 'index_version': 'new'})
        sync, copy = [call.args[0] for call in run.call_args_list]
        self.assertEqual(sync[:3], ['aws', 's3', 'sync'])
        self.assertIn('--no-follow-symlinks', sync)
        self.assertEqual(sync[sync.index('--exclude') + 1], 'index.html')
        self.assertEqual(copy[:3], ['aws', 's3', 'cp'])
        self.assertEqual(copy[copy.index('--cache-control') + 1], 'no-cache')
        for call in aws.call_args_list:
            self.assertIn('--expected-bucket-owner', call.args)

    def test_first_deploy_has_no_previous_index(self):
        with patch.object(staging, 'aws', return_value={'Versions': [
                {'Key': 'index.html.bak', 'IsLatest': True, 'VersionId': 'x'}]}):
            self.assertIsNone(staging.latest_index('bucket', '123456789012'))
        with patch.object(staging, 'aws', return_value={}):
            self.assertIsNone(staging.latest_index('bucket', '123456789012'))

    def test_unversioned_bucket_or_bad_input_publishes_nothing(self):
        build = self.build_dir()
        cases = [(self.env, build, 'Suspended'),
                 (dict(self.env, FRONTEND_BUCKET='Bad_Bucket'), build, 'Enabled'),
                 (self.env, str(Path(build) / 'missing'), 'Enabled')]
        for env, directory, versioning in cases:
            with self.subTest(env=env, directory=directory, versioning=versioning), \
                    patch.dict(os.environ, env, clear=True), \
                    patch.object(staging, 'aws', side_effect=self.responses(versioning)), \
                    patch.object(staging.subprocess, 'run') as run:
                with self.assertRaises(ValueError):
                    staging.publish_frontend(directory)
                run.assert_not_called()


class ConfigurationTests(unittest.TestCase):
    def test_alias_permissions_match_only_the_two_unqualified_function_arns(self):
        policy = json.loads((ROOT / 'deploy/github/iam/deploy-user-policy.json').read_text())
        expected = {
            f'arn:aws:lambda:ap-southeast-2:<ACCOUNT_ID>:function:<{part}_FUNCTION_NAME>'
            for part in ('API', 'WORKER')}
        for action in ('lambda:GetAlias', 'lambda:UpdateAlias'):
            resources = {resource for statement in policy['Statement']
                         if statement['Effect'] == 'Allow' and action in statement['Action']
                         for resource in statement['Resource']}
            self.assertEqual(resources, expected, action)

    def test_build_and_readiness_use_staging_repository_urls(self):
        text = (ROOT / '.github/workflows/deploy-staging.yml').read_text()
        build, deploy = text.split('\n  build:\n', 1)[1].split('\n  deploy:\n', 1)
        backend = 'REACT_APP_BACKEND_URL: ${{ vars.STAGING_REACT_APP_BACKEND_URL }}'
        frontend = 'REACT_APP_FRONTEND_URL: ${{ vars.STAGING_REACT_APP_FRONTEND_URL }}'
        self.assertIn(backend, build)
        self.assertIn(frontend, build)
        self.assertIn(backend, deploy)
        self.assertNotIn('${{ vars.REACT_APP_', text)
        self.assertNotIn('${{ vars.PRODUCTION_', text)

    def test_deploy_policy_is_scoped_and_denies_account_changes(self):
        policy = json.loads((ROOT / 'deploy/github/iam/deploy-user-policy.json').read_text())
        allowed = {action for statement in policy['Statement'] if statement['Effect'] == 'Allow'
                   for action in statement['Action'] if isinstance(statement['Action'], list)}
        self.assertEqual(allowed, {
            'lambda:UpdateFunctionCode', 'lambda:PublishVersion', 'lambda:GetFunction',
            'lambda:GetFunctionConfiguration', 'lambda:GetAlias', 'lambda:UpdateAlias',
            's3:ListBucket', 's3:ListBucketVersions', 's3:GetBucketVersioning', 's3:GetObject',
            's3:PutObject', 'freetier:GetAccountPlanState', 'ce:GetCostAndUsage'})
        denied = [statement for statement in policy['Statement'] if statement['Effect'] == 'Deny']
        self.assertEqual(len(denied), 1)
        for action in ['iam:*', 'organizations:*', 'account:*', 'freetier:UpgradeAccountPlan']:
            self.assertIn(action, denied[0]['Action'])

    def test_keys_reach_only_the_deploy_job_which_runs_no_node_code(self):
        text = (ROOT / '.github/workflows/deploy-staging.yml').read_text()
        jobs = text.split('\njobs:\n', 1)[1]
        parts = re.split(r'^  ([a-z_-]+):\n', jobs, flags=re.MULTILINE)
        sections = dict(zip(parts[1::2], parts[2::2]))
        self.assertEqual(set(sections), {'changes', 'ci', 'build', 'deploy'})
        for name, body in sections.items():
            if name != 'deploy':
                self.assertNotIn('${{ secrets.', body, name)
                self.assertNotIn('environment:', body, name)
        deploy = sections['deploy']
        self.assertIn('environment: staging', deploy)
        for forbidden in ['npm ', 'npx ', 'node ', 'setup-node']:
            self.assertNotIn(forbidden, deploy)
        # Keys only appear after the artifacts are verified and the head is current.
        self.assertLess(deploy.index('Refuse stale commits'), deploy.index('${{ secrets.'))
        self.assertLess(deploy.index('sha256sum -c'), deploy.index('${{ secrets.'))


if __name__ == '__main__':
    unittest.main()
