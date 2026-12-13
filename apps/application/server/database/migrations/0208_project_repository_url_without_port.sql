-- Drop the port of each project's pinned repository, except on an IPv6 host.
UPDATE projects
SET repository_url = substr(repository_url, 1, instr(repository_url, '://') + 2)
	|| substr(substr(repository_url, instr(repository_url, '://') + 3), 1,
		instr(substr(repository_url, instr(repository_url, '://') + 3), ':') - 1)
	|| substr(substr(repository_url, instr(repository_url, '://') + 3),
		instr(substr(repository_url, instr(repository_url, '://') + 3), '/'))
WHERE instr(repository_url, '://') > 0
	AND substr(repository_url, instr(repository_url, '://') + 3, 1) <> '['
	AND instr(substr(repository_url, instr(repository_url, '://') + 3), ':') > 0
	AND instr(substr(repository_url, instr(repository_url, '://') + 3), '/')
		> instr(substr(repository_url, instr(repository_url, '://') + 3), ':');
