-- Drop the port of each project's pinned repository, except on an IPv6 host.
UPDATE projects
SET repository_url = regexp_replace(repository_url, '^([a-z]+://[^/:]+):[0-9]*/', '\1/')
WHERE repository_url ~ '^[a-z]+://[^/:]+:[0-9]*/';
