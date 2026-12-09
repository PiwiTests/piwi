---
title: Live view availability
description: "What a running CI or shared run's Tests tab says of its live view, and what to do: the view off, a run without a key, no worker connected yet, a run not shared, or a proxy that buffers the streams."
lang: en-US
---

# Live view availability

<Needs reporter fixtures />

A running run's **Tests** tab says whether its [live view](./live-view) can be watched: **Live view available**, or
what is missing, its help giving the step:

| It says | Why, and what to do |
|---|---|
| **Live view off** | A Project admin turns it on for the next runs, from its help. |
| **Live view unavailable** | The run has no key: it started before the setting was on, without `wrapConfig`'s global setup, while the instance did not answer that setup, or with `streaming` off. Start a new run. |
| **Live view waiting** | No worker is connected yet: they are starting. |
| **No worker connected** | Tests run without one: the specs import `test` from `@playwright/test`, not the [capture fixtures](/guide/capture-fixtures). |
| **Not shared live** | The run is on a developer's machine: they [share it](./share-live). |
| **Watch** says nothing has come for 35 seconds | A reverse proxy buffers the live view's streams: turn its buffering off ([Reverse proxy](/operate/deployment#reverse-proxy-https)). |

## Related

- [Live view of a run](./live-view): turn it on, watch a worker, and what is sent
- [Share a local run live](./share-live): let a teammate watch a run on your machine
- [Capture fixtures](/guide/capture-fixtures): the worker side of the view
