---
title: GitHub App
description: "Install a GitHub App so Piwi publishes check runs with annotations, posts its pull-request feedback as the App, and reaches GitHub Enterprise."
lang: en-US
---

# GitHub App

[Pull-request feedback](/features/pr-feedback) posts with an [SCM credential](./source-control) by default: a personal
or project token, and the comment shows under that token's owner. A GitHub App replaces it for that feedback:

- **Check runs.** Only a GitHub App can publish one: the run's verdict on the pull request's **Checks** tab, with the
  comment's summary and an annotation on each failing test's line ([what it shows](#check-runs)).
- **A bot identity.** The comment and the commit statuses post as `your-app[bot]`, with no personal token.
- **GitHub Enterprise.** The App is how Piwi posts to a GitHub Enterprise host ([below](#github-enterprise)).

Everything else that reads the repository (AI diagnosis, **What changed**, uncovered changes) keeps using the SCM
credential.

## Create and install the App

1. Create a GitHub App in your organization's **Settings → Developer settings → GitHub Apps**. It needs no webhook and
   no callback URL. Give it these repository permissions:

   | Permission | Access |
   |---|---|
   | Checks | read and write |
   | Commit statuses | read and write |
   | Pull requests | read and write |
   | Issues | read and write (pull-request comments are issue comments) |
   | Metadata | read |

2. Generate a private key for it (**Private keys → Generate a private key**), which downloads a `.pem` file.
3. Set two variables on the dashboard and restart it:
   - `PIWI_GITHUB_APP_ID`: the App's ID, shown at the top of its settings page.
   - `PIWI_GITHUB_APP_PRIVATE_KEY`: the content of the `.pem` file. A single line with `\n` for its line breaks works
     too, for a platform whose variables hold one line.
4. Install the App on the repositories Piwi reports on (**Install App** in its settings).

**Settings → Pull requests** then shows the **Check run** group without its **No GitHub App is configured** notice. Turn on **Publish a check run**.

## How Piwi uses it

For each run, Piwi signs a short-lived token as the App, asks GitHub for the App's installation on the run's
repository, and gets an installation token narrowed to that one repository and to the permissions above, whatever else
the App was granted. It keeps the token until five minutes before it expires, so a busy pull request does not ask for
one on every run. The repository is the project's [pinned repository](./source-control#which-repository) only, as for
an SCM credential: a run whose remote names another one gets nothing.

A repository the App is not installed on keeps posting with the project's SCM credential, without a check run, and the
server logs it once. A refused installation is asked again after five minutes.

## Check runs

With the App installed on the repository, a run also gets a check run on the pull request's **Checks** tab: the
[pull-request comment](/features/pr-feedback#what-gets-posted)'s summary, and an annotation on each failing test's
line, flaky tests as warnings, at most the number set before **annotations at most, failures first** (50 by default).
Its conclusion follows the run:
`success`, `failure`, `timed_out` for a run its global timeout ended, `cancelled` for an interrupted one; **Report a
failing run as neutral** concludes `neutral` instead, so the check never blocks a merge. A check run whose final verdict
cannot be posted completes `cancelled`, `timed_out` or `failure`, and `neutral` only for a passed run. With both on, the
pull request lists the status and the check run: turn **Set a commit status** off when no branch rule requires the
status.

## GitHub Enterprise

For a GitHub Enterprise Server, or a GitHub Enterprise Cloud host with data residency (`*.ghe.com`):

1. List its host in `PIWI_SCM_GITHUB_HOSTS` (comma-separated, like `github.example.com`).
2. Create and install the App on that host, as above.
3. Name the host in `PIWI_GITHUB_APP_HOST`.

Piwi then calls that host's API (`https://<host>/api/v3` for a server, `https://api.<host>` for `*.ghe.com`) for the
runs whose remote is on it. An SCM credential cannot be bound to a GitHub Enterprise API: on such a host, the App posts
the feedback, and the features that read the repository read it without a token. One instance has one App, so it posts to one host. The dashboard draws
commit and file links to any host whose name contains `github`.

## Verify

Push a commit to a pull request in an installed repository. The pull request's checks list shows the **Piwi** check
(or the name you set) in progress while the run runs, then its verdict. The comment's author is the App.

## Troubleshooting

- **The settings page says no GitHub App is configured.** Both variables must be set. With `PIWI_GITHUB_APP_HOST`
  set, the host must be in `PIWI_SCM_GITHUB_HOSTS`: the server log says so when it is not.
- **The comment still posts as a person.** The server logs why once per repository, then posts with the SCM
  credential: `the GitHub App is not installed on <repository>`, GitHub's answer to the App's request, or a private key
  that is not a PEM key.
- **No annotations.** An annotation needs the test's file inside the repository. The reporter finds the repository's
  root from the Playwright config's folder; a run that does not report it, or tests outside it, gets the check run
  without annotations.

## Related

- [Pull-request feedback](/features/pr-feedback): what gets posted, and when
- [Source control](./source-control): the SCM credential and what reads the repository
- [Configuration reference](/reference/configuration#integrations): the variables
