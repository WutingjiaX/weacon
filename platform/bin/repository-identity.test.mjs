import assert from 'node:assert/strict';
import test from 'node:test';
import {
	repositoryDefaultTargetPath,
	repositoryPathIdentity,
} from '../module/repository-templates/repository-identity.ts';

test('repository identity matches the repository path across Git transports', () => {
	const expected = 'example-org/web-project';
	assert.equal(repositoryPathIdentity('git@github.com:example-org/web-project.git'), expected);
	assert.equal(repositoryPathIdentity('ssh://git@github.com/example-org/web-project.git'), expected);
	assert.equal(repositoryPathIdentity('https://github.com/example-org/web-project'), expected);
	assert.equal(repositoryPathIdentity('https://mirror.example.com/example-org/web-project.git/'), expected);
});

test('repository identity keeps the complete namespace path', () => {
	assert.notEqual(
		repositoryPathIdentity('git@github.com:example-org/web-project.git'),
		repositoryPathIdentity('git@github.com:another/web-project.git'),
	);
});

test('repository identity rejects local paths and malformed remotes', () => {
	assert.equal(repositoryPathIdentity('/home/dev/projects/web-project'), null);
	assert.equal(repositoryPathIdentity('web-project'), null);
	assert.equal(repositoryPathIdentity(''), null);
});

test('repository default target path uses the remote repository name', () => {
	assert.equal(
		repositoryDefaultTargetPath('git@github.com:example-org/sample-app.git'),
		'./sample-app',
	);
	assert.equal(
		repositoryDefaultTargetPath('https://github.com/example-org/sample-app.git/'),
		'./sample-app',
	);
	assert.equal(repositoryDefaultTargetPath('/home/dev/projects/sample-app'), null);
});
