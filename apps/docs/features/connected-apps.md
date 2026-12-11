---
title: Connected apps
description: "The apps you connected to your Piwi instance from their own window: Piwi Picker, an editor, the desktop app and Piwi Runner. How each stands, why one cannot be reached, and how to revoke it."
lang: en-US
---

# Connected apps

**Settings → Account → Connected apps** lists the apps you connected from their own window:
[Piwi Picker](./extension-connection), an [editor](./editor-connection), the [desktop app](./run-on-my-machine) and
[Piwi Runner](./piwi-runner). Each was allowed on the instance's page with the code it showed, and holds a key for your
account, with your roles.

## How each stands

Each shows when it connected and, for an app that runs tests, a dot of how it stands, with why when it is not green:

- **Online now** (green): its connection is open and it called the instance within the last two minutes; a request
  reaches it at once.
- **Online, without its live connection** (amber): it called the instance within the last two minutes, but its
  connection is closed: it is reconnecting, or a proxy cuts long connections and it asks for its requests every 15
  seconds, so a request can wait that long.
- **Unreachable** (red): it has not called the instance for more than two minutes, with when it was last seen: it is
  not running on that machine, the machine sleeps, or it cannot reach the instance. Piwi Runner's **Start on login**
  keeps it running from the moment you sign in.
- **Never connected** (red): it was allowed, and never called the instance since.

The instance sends a connected app each request as it is made, with the time it stops waiting, and the requests still
waiting each time the app connects again. When a waiting request is stopped, or another of your apps takes it, the
instance tells the others to drop it. An app can also ask for its requests instead, where a proxy cuts long connections.

## Revoke one

**Revoke** disconnects one: the instance closes the connection of an app that runs tests at once, and refuses its next
call. An administrator sees the same list for any user in **Settings → Users → API keys**. The keys these apps hold
are not listed under [API keys](/operate/api-keys).

## Related

- [Run on my machine](./run-on-my-machine): what the desktop app and Piwi Runner do with a request
- [Extension connection](./extension-connection): connecting Piwi Picker
- [Editor connection](./editor-connection): connecting an editor
